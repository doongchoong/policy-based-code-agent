import type { CompletionResult, ToolCall, Usage } from './types';

/** SSE 스트림에서 data: 값을 이벤트 단위로 꺼낸다. 청크 경계가 줄 중간에 걸려도 된다. */
export async function* sseData(body: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buf = '';
  let data: string[] = [];

  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      if (line === '') {
        if (data.length) {
          yield data.join('\n');
          data = [];
        }
      } else if (line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''));
      }
      // ":" 주석, event:, id:, retry: 는 쓰지 않는다.
    }
  }
  buf += decoder.decode();
  const last = buf.replace(/\r$/, '');
  if (last.startsWith('data:')) data.push(last.slice(5).replace(/^ /, ''));
  if (data.length) yield data.join('\n');
}

interface ToolCallDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

/** 스트리밍 청크(delta)를 모아 최종 응답을 만든다. 스트리밍이 아닌 응답(message)도 받는다. */
export class CompletionAccumulator {
  content = '';
  finishReason: string | null = null;
  usage?: Usage;
  private readonly calls: Array<{ id: string; name: string; args: string }> = [];

  /** 청크 하나를 반영하고, 이번 청크에서 새로 받은 본문 텍스트를 돌려준다. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  push(chunk: any): string {
    if (chunk?.usage) this.usage = chunk.usage;
    const choice = chunk?.choices?.[0];
    if (!choice) return '';
    if (choice.finish_reason) this.finishReason = choice.finish_reason;

    const delta = choice.delta ?? choice.message ?? {};
    let text = '';
    if (typeof delta.content === 'string' && delta.content) {
      text = delta.content;
      this.content += text;
    }

    const toolCalls: ToolCallDelta[] = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
    for (const tc of toolCalls) {
      let i = typeof tc.index === 'number' ? tc.index : -1;
      if (i < 0) {
        // index가 없는 서버: id로 찾고, id도 없으면 직전 호출의 이어지는 조각으로 본다.
        i = tc.id ? this.calls.findIndex((c) => c.id === tc.id) : this.calls.length - 1;
        if (i < 0) i = this.calls.length;
      }
      const slot = (this.calls[i] ??= { id: '', name: '', args: '' });
      if (tc.id) slot.id = tc.id;
      const name = tc.function?.name;
      if (name && name !== slot.name) slot.name += name;
      if (tc.function?.arguments) slot.args += tc.function.arguments;
    }
    return text;
  }

  result(): CompletionResult {
    const stamp = Date.now().toString(36);
    const toolCalls: ToolCall[] = this.calls
      .filter((c) => c && c.name)
      .map((c, i) => ({
        id: c.id || `call_${stamp}_${i}`,
        type: 'function',
        function: { name: c.name, arguments: c.args || '{}' },
      }));
    return { content: this.content, toolCalls, finishReason: this.finishReason, usage: this.usage };
  }
}
