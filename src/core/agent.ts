import {
  isAbortError,
  type ChatMessage,
  type CompletionResult,
  type StreamCallbacks,
  type ToolCall,
  type ToolSpec,
  type Usage,
} from './types';
import type { FileDiff } from './diff';
import { compactTurn, fallbackSummary, findSummary, OUTPUT_LABEL, splitSummary, SummaryFilter, type TurnSummary } from './compress';
import { LlmError } from './llm';
import { trimOldToolResults, type TrimResult } from './trim';

/** 툴 결과 중 화면에만 보여 줄 것. 모델에게는 보내지 않는다. */
export interface ToolDisplay {
  /** 파일 수정 내용 */
  diff?: FileDiff;
}

export interface ToolOutput {
  /** 모델에게 돌려줄 글 */
  text: string;
  display?: ToolDisplay;
}

/** 모델 응답을 기록에 넣을 assistant 메시지로 만든다(실행 기록도 같은 함수로 다시 만든다). */
export function assistantMessage(content: string, toolCalls: ToolCall[]): ChatMessage {
  const hasCalls = toolCalls.length > 0;
  return { role: 'assistant', content: content || (hasCalls ? null : ''), ...(hasCalls ? { tool_calls: toolCalls } : {}) };
}

export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** 읽기만 하는 툴(파일·IDE 상태를 바꾸지 않음). 하위 에이전트는 이런 툴만 쓴다. */
  readOnly?: boolean;
  run(args: Record<string, unknown>, signal: AbortSignal): Promise<string | ToolOutput>;
}

/** 모델에게 줄 툴을 고르는 기준. allowed: 원격 설정의 "할 수 있는 일" 목록(없으면 전부), disabled: 끈 툴 */
export interface ToolPolicy {
  allowed?: readonly string[];
  disabled: readonly string[];
}

/** 이 툴을 모델에게 주는지 */
export function toolAllowed(name: string, policy: ToolPolicy): boolean {
  return (!policy.allowed || policy.allowed.includes(name)) && !policy.disabled.includes(name);
}

/**
 * 허용 목록에 없거나 끈 툴을 뺀다. 모델은 요청의 툴 목록과 시스템 프롬프트에 적힌 것만 알기 때문에,
 * 목록에서 빼면 그런 기능이 있는 줄 모른다. 툴 사용법은 툴 설명에 두고 하네스에는 쓰지 않는다(같이 빠지도록).
 */
export function pickTools<T extends { name: string }>(tools: readonly T[], policy: ToolPolicy): { tools: T[]; dropped: string[] } {
  return {
    tools: tools.filter((t) => toolAllowed(t.name, policy)),
    dropped: tools.filter((t) => !toolAllowed(t.name, policy)).map((t) => t.name),
  };
}

export type ChatFn = (
  messages: ChatMessage[],
  tools: ToolSpec[],
  cb: StreamCallbacks,
  signal: AbortSignal,
) => Promise<CompletionResult>;

export interface AgentEvents extends StreamCallbacks {
  onTurnStart?(): void;
  onTurnEnd?(content: string, usage?: Usage): void;
  onToolStart?(call: ToolCall): void;
  onToolEnd?(call: ToolCall, result: string, isError: boolean, display?: ToolDisplay): void;
  /** 대화 압축: 턴이 끝나 기록을 요약으로 바꿨을 때(다음 턴에 모델이 보게 될 내용) */
  onSummary?(summary: TurnSummary): void;
}

export interface RunOptions {
  chat: ChatFn;
  tools: Tool[];
  maxIterations: number;
  maxToolResultChars: number;
  signal: AbortSignal;
  events?: AgentEvents;
  /** 대화 압축 때 기록에 남길 질문(질문에 붙인 현재 파일 정보 등을 뺀 것). 없으면 userText */
  historyText?: string;
}

export interface AgentOptions {
  /** 대화 압축. 시스템 프롬프트에 COMPRESSION_RULES가 들어 있어야 한다. */
  compress?: boolean;
  /** 저장해 둔 대화를 다시 열 때: 시스템 프롬프트 뒤에 이어 붙일 기록 */
  history?: ChatMessage[];
  /** history에 대화 압축으로 요약한 턴이 있는지 */
  summarized?: boolean;
}

export type RunOutcome = 'done' | 'max_iterations' | 'aborted';

/**
 * 기록에서 turn번째(0부터) 질문이 시작하는 자리. 질문 하나는 user 메시지 하나로 시작한다
 * (툴 결과는 tool, 대화 압축한 턴도 user + assistant 한 쌍). 없으면 -1
 */
export function turnStartIndex(messages: readonly ChatMessage[], turn: number): number {
  let seen = 0;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role !== 'user') continue;
    if (seen === turn) return i;
    seen++;
  }
  return -1;
}

/** 기록의 질문 수 */
export function countTurns(messages: readonly ChatMessage[]): number {
  return messages.filter((m) => m.role === 'user').length;
}

/** turn번째 질문부터 뒤를 지운 기록(턴 단위 되돌리기) */
export function cutAtTurn(messages: readonly ChatMessage[], turn: number): ChatMessage[] {
  const i = turnStartIndex(messages, turn);
  return i < 0 ? [...messages] : messages.slice(0, i);
}

/** 모델이 툴 목록에 없는 이름을 불렀을 때의 안내. 쓸 수 있는 툴은 이 대화에서 허용한 것만 적는다. */
export function unknownToolsNote(calls: readonly ToolCall[], byName: ReadonlyMap<string, unknown>): string {
  const names = [...new Set(calls.map((c) => c.function.name))].join(', ');
  const usable = [...byName.keys()];
  return `없는 툴입니다: ${names}. 실행하지 않았습니다. ${usable.length ? `쓸 수 있는 툴: ${usable.join(', ')}` : '이 대화에서는 툴을 쓸 수 없습니다. 글로만 답하세요.'}`;
}

/** 한 질문에서 프록시가 모델의 답을 막아도 다시 물어보는 횟수. 넘으면 그 질문을 오류로 끝낸다. */
export const MAX_BLOCKED_REPLIES = 2;

/**
 * 모델이 없는 툴만 불렀을 때, 다음 요청 한 번에만 덧붙일 두 메시지(그 응답 + 안내).
 * 프록시가 정책 밖 툴 호출이 든 답을 막았을 때도 같은 안내를 쓴다(모델에게는 그런 툴이 없는 것과 같다).
 * 그 응답은 tool_calls 없이 글로만 남기고, 안내는 user 메시지로 준다. 기록에는 넣지 않으므로
 * 질문 경계(user 메시지)가 그대로이고, 요청 앞부분이 같아 서버 캐시도 맞는다.
 */
export function unknownCallsNudge(content: string, calls: readonly ToolCall[], note: string): ChatMessage[] {
  const said = content.trim() || `(툴 호출: ${calls.map((c) => c.function.name).join(', ')})`;
  return [
    { role: 'assistant', content: said },
    { role: 'user', content: `[확장 알림] ${note} 다시 시도하거나, 툴 없이 할 수 있는 만큼 답하세요.` },
  ];
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…(결과가 길어 ${max}자에서 잘랐습니다. 범위를 좁혀 다시 요청하세요.)`;
}

/**
 * 에이전트 루프. LLM을 부르고, 응답의 tool_calls를 하나씩 실행해 결과를 붙이고, 다시 부른다.
 * 최종 답변이 오거나 반복 횟수 상한에 닿으면 멈춘다. 대화 내용(messages)은 인스턴스에 남는다.
 */
export class Agent {
  readonly messages: ChatMessage[];
  private compressOn: boolean;
  private summarized = false;

  constructor(systemPrompt: string, opts: AgentOptions = {}) {
    this.messages = [{ role: 'system', content: systemPrompt }, ...(opts.history ?? []).filter((m) => m.role !== 'system')];
    this.compressOn = opts.compress === true;
    this.summarized = opts.summarized === true;
  }

  /** 저장용: 시스템 프롬프트를 뺀 기록 */
  history(): ChatMessage[] {
    return this.messages.slice(1).map((m) => ({ ...m }));
  }

  get compress(): boolean {
    return this.compressOn;
  }

  /** 지금까지의 질문 수(다음 질문이 몇 번째인지) */
  get turns(): number {
    return countTurns(this.messages);
  }

  /** turn번째 질문(0부터)과 그 뒤를 기록에서 지운다. 그런 질문이 없으면 false */
  rewindTo(turn: number): boolean {
    const i = turnStartIndex(this.messages, turn);
    if (i < 0) return false;
    this.messages.splice(i);
    // 남은 기록에 요약한 턴이 없으면 "줄인 기록" 안내도 필요 없다.
    this.summarized =
      this.summarized && this.messages.some((m) => m.role === 'assistant' && typeof m.content === 'string' && m.content.startsWith(OUTPUT_LABEL));
    return true;
  }

  /** 기록에 요약으로 바꾼 턴이 있는지(압축을 꺼도 그 턴은 요약으로 남는다) */
  get hasSummaries(): boolean {
    return this.summarized;
  }

  /**
   * 긴 대화 자동 정리: 최근 keepTurns개 턴을 뺀 지난 턴의 툴 결과를 짧은 안내로 바꾼다(다음 요청부터).
   * 줄인 지점부터 서버 캐시가 한 번 깨지므로, 호스트는 기준을 넘었을 때만 부른다.
   */
  trimOldToolResults(keepTurns = 1): TrimResult {
    return trimOldToolResults(this.messages, keepTurns);
  }

  /**
   * 대화 중에 압축을 켜고 끈다(다음 run부터). 압축 규칙이 든 시스템 프롬프트로 바꾸므로
   * 다음 요청에서 서버 캐시가 한 번 깨진다. 이미 지난 턴은 그대로 둔다(원문은 원문, 요약은 요약).
   */
  setCompression(on: boolean, systemPrompt: string): void {
    this.compressOn = on;
    this.messages[0] = { role: 'system', content: systemPrompt };
  }

  async run(userText: string, o: RunOptions): Promise<RunOutcome> {
    const ev = o.events ?? {};
    const byName = new Map(o.tools.map((t) => [t.name, t]));
    const specs: ToolSpec[] = o.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
    const turnStart = this.messages.length;
    this.messages.push({ role: 'user', content: userText });
    let outcome: RunOutcome | 'error' = 'error';
    const end = (r: RunOutcome): RunOutcome => (outcome = r);
    // 모델이 없는 툴만 불렀을 때 다음 요청 한 번에만 붙이는 안내. 기록에는 남기지 않는다(unknownCallsNudge).
    let nudge: ChatMessage[] = [];
    let blockedReplies = 0;

    try {
      for (let i = 0; i < o.maxIterations; i++) {
        if (o.signal.aborted) return end('aborted');
        ev.onTurnStart?.();
        // 대화 압축이면 답변 끝의 요약 블록은 화면으로 흘려보내지 않는다.
        const filter = this.compress ? new SummaryFilter() : null;
        const cb = filter
          ? {
              ...ev,
              onDelta: (t: string) => {
                const v = filter.feed(t);
                if (v) ev.onDelta?.(v);
              },
            }
          : ev;
        let res: CompletionResult;
        try {
          res = await o.chat(nudge.length ? [...this.messages, ...nudge] : this.messages, specs, cb, o.signal);
        } catch (e) {
          // 프록시가 모델의 답을 막았다(정책 밖 툴 호출). 모델에게는 없는 툴을 부른 것과 똑같이 알리고 다시 묻는다.
          // 같은 질문에서 거듭 막히면(주입된 지시를 따르는 중일 수 있음) 멈추고 오류로 알린다.
          if (!(e instanceof LlmError) || !e.blockedCalls || ++blockedReplies > MAX_BLOCKED_REPLIES) throw e;
          if (filter) {
            const rest = filter.end();
            if (rest) ev.onDelta?.(rest);
          }
          ev.onTurnEnd?.(e.partial ?? '', undefined);
          const stamp = Date.now().toString(36);
          const names = e.blockedCalls.length ? e.blockedCalls : ['(이름을 알 수 없는 툴)'];
          const calls: ToolCall[] = names.map((name, k) => ({ id: `blocked_${stamp}_${k}`, type: 'function', function: { name, arguments: '{}' } }));
          const note = unknownToolsNote(calls, byName);
          for (const call of calls) {
            ev.onToolStart?.(call);
            ev.onToolEnd?.(call, `오류: ${note}`, true);
          }
          nudge = unknownCallsNudge(e.partial ?? '', calls, note);
          continue;
        }
        nudge = [];
        if (filter) {
          const rest = filter.end();
          if (rest) ev.onDelta?.(rest);
        }
        ev.onTurnEnd?.(this.compress ? splitSummary(res.content).visible : res.content, res.usage);

        // 툴 목록에 없는 이름의 호출은 실행하지 않고, 기록의 tool_calls에도 넣지 않는다.
        // 기록에 남으면 다음 요청마다 그 이름이 실려, 지난 툴 호출까지 검사하는 서버(LLM 프록시)가 대화를 막는다.
        const known = res.toolCalls.filter((c) => byName.has(c.function.name));
        const unknown = res.toolCalls.filter((c) => !byName.has(c.function.name));
        const note = unknown.length ? unknownToolsNote(unknown, byName) : '';
        for (const call of unknown) {
          ev.onToolStart?.(call);
          ev.onToolEnd?.(call, `오류: ${note}`, true);
        }
        if (unknown.length && !known.length) {
          nudge = unknownCallsNudge(res.content, unknown, note);
          continue;
        }

        this.messages.push(assistantMessage(res.content, known));
        if (!known.length) return end('done');

        for (const [k, call] of known.entries()) {
          if (o.signal.aborted) return end('aborted');
          ev.onToolStart?.(call);
          const { text, isError, display } = await this.execute(call, byName, o.signal);
          const content = truncate(text, o.maxToolResultChars);
          // 같은 응답의 없는 툴 호출은 마지막 툴 결과 뒤에 알린다(따로 메시지를 넣으면 질문 경계가 흐트러짐).
          const sent = note && k === known.length - 1 ? `${content}\n\n(${note})` : content;
          this.messages.push({ role: 'tool', tool_call_id: call.id, content: sent });
          ev.onToolEnd?.(call, content, isError, display);
        }
      }
      return end('max_iterations');
    } catch (e) {
      if (isAbortError(e) || o.signal.aborted) return end('aborted');
      throw e;
    } finally {
      this.closeDanglingToolCalls();
      if (this.compress) this.compactTurn(turnStart, o.historyText ?? userText, outcome, ev);
    }
  }

  /** 대화 압축: 이번 턴(질문부터 끝까지)을 질문 + 입력 요약, 응답 요약 한 쌍으로 바꾼다. */
  private compactTurn(start: number, question: string, outcome: RunOutcome | 'error', ev: AgentEvents): void {
    const turn = this.messages.slice(start + 1);
    const ending =
      outcome === 'aborted'
        ? '사용자가 중단함'
        : outcome === 'max_iterations'
          ? '반복 횟수 상한에서 멈춤'
          : outcome === 'error'
            ? '오류로 끝남'
            : undefined;
    const summary = findSummary(turn) ?? fallbackSummary(turn, ending);
    this.messages.splice(start, this.messages.length - start, ...compactTurn(question, summary));
    this.summarized = true;
    try {
      ev.onSummary?.(summary);
    } catch {
      // 화면 알림 실패가 대화를 깨지 않게 한다.
    }
  }

  private async execute(
    call: ToolCall,
    byName: Map<string, Tool>,
    signal: AbortSignal,
  ): Promise<{ text: string; isError: boolean; display?: ToolDisplay }> {
    const tool = byName.get(call.function.name);
    if (!tool) return { text: `오류: ${unknownToolsNote([call], byName)}`, isError: true };
    let args: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(call.function.arguments || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      args = parsed as Record<string, unknown>;
    } catch {
      return {
        text: `오류: 툴 인자가 올바른 JSON 객체가 아닙니다: ${call.function.arguments.slice(0, 200)}`,
        isError: true,
      };
    }
    try {
      const out = await tool.run(args, signal);
      return typeof out === 'string' ? { text: out, isError: false } : { text: out.text, isError: false, display: out.display };
    } catch (e) {
      if (isAbortError(e) || signal.aborted) throw e;
      return { text: `오류: ${e instanceof Error ? e.message : String(e)}`, isError: true };
    }
  }

  /** 중단·오류로 결과가 빠진 툴 호출에 결과를 채워, 다음 요청이 규격 오류로 실패하지 않게 한다. */
  private closeDanglingToolCalls(): void {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.role !== 'assistant') continue;
      if (m.tool_calls?.length) {
        const answered = new Set(
          this.messages.slice(i + 1).flatMap((x) => (x.role === 'tool' ? [x.tool_call_id] : [])),
        );
        for (const c of m.tool_calls) {
          if (!answered.has(c.id)) {
            this.messages.push({ role: 'tool', tool_call_id: c.id, content: '사용자가 중단해 실행하지 않았습니다.' });
          }
        }
      }
      return;
    }
  }
}
