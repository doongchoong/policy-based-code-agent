import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Agent, MAX_BLOCKED_REPLIES, type ChatFn, type Tool } from '../src/core/agent';
import { LlmError } from '../src/core/llm';
import { abortError, type CompletionResult, type ToolCall } from '../src/core/types';

const call = (id: string, name: string, args: unknown): ToolCall => ({
  id,
  type: 'function',
  function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
});

function scripted(...results: CompletionResult[]): ChatFn {
  return async () => {
    const r = results.shift();
    if (!r) throw new Error('스크립트가 끝났습니다');
    return r;
  };
}

const echo: Tool = {
  name: 'echo',
  description: 'echo',
  parameters: { type: 'object' },
  run: async (args) => `echo:${String(args.text)}`,
};

describe('Agent', () => {
  it('툴을 실행하고 결과를 붙인 뒤 최종 답변에서 멈춘다', async () => {
    const agent = new Agent('sys');
    const events: string[] = [];
    const outcome = await agent.run('hi', {
      chat: scripted(
        { content: '', toolCalls: [call('c1', 'echo', { text: 'a' })], finishReason: 'tool_calls' },
        { content: '끝', toolCalls: [], finishReason: 'stop' },
      ),
      tools: [echo],
      maxIterations: 5,
      maxToolResultChars: 1000,
      signal: new AbortController().signal,
      events: {
        onToolStart: (c) => events.push(`start:${c.function.name}`),
        onToolEnd: (_c, r, err) => events.push(`end:${r}:${err}`),
      },
    });
    assert.equal(outcome, 'done');
    assert.deepEqual(events, ['start:echo', 'end:echo:a:false']);
    assert.deepEqual(
      agent.messages.map((m) => m.role),
      ['system', 'user', 'assistant', 'tool', 'assistant'],
    );
    const assistant = agent.messages[2];
    assert.equal(assistant.role === 'assistant' && assistant.content, null);
  });

  it('툴의 화면용 결과(diff)는 화면으로만 보내고 모델에는 글만 준다', async () => {
    const diff = { path: 'a.txt', added: 1, removed: 0, hunks: [], truncated: false };
    const editLike: Tool = { ...echo, name: 'edit', run: async () => ({ text: '편집했습니다', display: { diff } }) };
    const agent = new Agent('sys');
    const shown: unknown[] = [];
    await agent.run('hi', {
      chat: scripted(
        { content: '', toolCalls: [call('c1', 'edit', {})], finishReason: 'tool_calls' },
        { content: '끝', toolCalls: [], finishReason: 'stop' },
      ),
      tools: [editLike],
      maxIterations: 5,
      maxToolResultChars: 1000,
      signal: new AbortController().signal,
      events: { onToolEnd: (_c, r, _e, display) => shown.push([r, display]) },
    });
    assert.deepEqual(shown, [['편집했습니다', { diff }]]);
    const tool = agent.messages.find((m) => m.role === 'tool');
    assert.equal(tool?.role === 'tool' && tool.content, '편집했습니다');
  });

  it('없는 툴, 깨진 인자, 툴 오류는 오류 결과로 모델에 돌려준다', async () => {
    const failing: Tool = { ...echo, name: 'fail', run: async () => { throw new Error('터짐'); } };
    const agent = new Agent('sys');
    await agent.run('hi', {
      chat: scripted(
        {
          content: '',
          toolCalls: [call('a', 'nope', {}), call('b', 'echo', '{bad json'), call('c', 'fail', {})],
          finishReason: 'tool_calls',
        },
        { content: 'ok', toolCalls: [], finishReason: 'stop' },
      ),
      tools: [echo, failing],
      maxIterations: 5,
      maxToolResultChars: 1000,
      signal: new AbortController().signal,
    });
    const tools = agent.messages.filter((m) => m.role === 'tool').map((m) => m.content);
    assert.equal(tools.length, 2, '없는 툴의 호출에는 툴 결과를 만들지 않는다');
    assert.match(tools[0], /JSON/);
    assert.match(tools[1], /오류: 터짐/);
    assert.match(tools[1], /없는 툴입니다: nope\. 실행하지 않았습니다\. 쓸 수 있는 툴: echo, fail/, '같은 응답의 없는 툴은 마지막 툴 결과 뒤에 알린다');
    const called = agent.messages.flatMap((m) => (m.role === 'assistant' ? (m.tool_calls ?? []) : [])).map((c) => c.function.name);
    assert.deepEqual(called, ['echo', 'fail'], '없는 툴의 호출은 기록에 남기지 않는다(다음 요청에 실리면 서버가 막음)');
  });

  it('없는 툴만 부르면 그 응답은 기록에 남기지 않고, 다음 요청 한 번에만 안내를 붙여 다시 부른다', async () => {
    const sent: Array<Array<{ role: string; content?: unknown; tool_calls?: unknown }>> = [];
    const results: CompletionResult[] = [
      { content: '테스트를 돌려 볼게요', toolCalls: [call('a', 'run_shell', { cmd: 'npm test' })], finishReason: 'tool_calls' },
      { content: '', toolCalls: [call('b', 'echo', { text: 'x' })], finishReason: 'tool_calls' },
      { content: '끝', toolCalls: [], finishReason: 'stop' },
    ];
    const shown: Array<[string, string, boolean]> = [];
    const agent = new Agent('sys');
    const outcome = await agent.run('테스트 돌려줘', {
      chat: async (messages) => {
        sent.push(messages.map((m) => ({ ...m })));
        return results.shift()!;
      },
      tools: [echo],
      maxIterations: 5,
      maxToolResultChars: 1000,
      signal: new AbortController().signal,
      events: { onToolEnd: (c, r, isError) => shown.push([c.function.name, r, isError]) },
    });
    assert.equal(outcome, 'done');
    // 두 번째 요청에만 안내가 붙는다: 그 응답(글만) + 확장 알림.
    assert.deepEqual(sent[1].slice(-2).map((m) => m.role), ['assistant', 'user']);
    assert.equal(sent[1].at(-2)?.content, '테스트를 돌려 볼게요');
    assert.equal(sent[1].at(-2)?.tool_calls, undefined);
    assert.match(String(sent[1].at(-1)?.content), /^\[확장 알림\] 없는 툴입니다: run_shell\. 실행하지 않았습니다\. 쓸 수 있는 툴: echo/);
    // 세 번째 요청과 남은 기록에는 안내도, 없는 툴 이름도 없다. 질문(user)은 하나뿐이다.
    for (const msgs of [sent[2], agent.messages]) {
      assert.doesNotMatch(JSON.stringify(msgs), /run_shell|확장 알림/);
      assert.equal(msgs.filter((m) => m.role === 'user').length, 1);
    }
    assert.equal(agent.turns, 1);
    // 화면에는 실패한 단계로 보인다.
    assert.equal(shown[0][0], 'run_shell');
    assert.equal(shown[0][2], true);
    assert.match(shown[0][1], /^오류: 없는 툴입니다: run_shell/);
  });

  it('프록시가 정책 밖 툴 호출이 든 답을 막으면, 없는 툴을 부른 것처럼 모델에게 알리고 다시 묻는다', async () => {
    const blocked = (partial: string) =>
      new LlmError('서버가 정책에 따라 모델의 답을 막았습니다: …', undefined, { error: { type: 'policy', code: 'tool_call_blocked' } }, { calls: ['run_shell'], partial });
    const sent: Array<Array<{ role: string; content?: unknown; tool_calls?: unknown }>> = [];
    const replies: Array<CompletionResult | LlmError> = [
      blocked('먼저 확인할게요'),
      { content: '', toolCalls: [call('b', 'echo', { text: 'x' })], finishReason: 'tool_calls' },
      { content: '끝', toolCalls: [], finishReason: 'stop' },
    ];
    const shown: Array<[string, string, boolean]> = [];
    const ends: string[] = [];
    const agent = new Agent('sys');
    const outcome = await agent.run('정리해줘', {
      chat: async (messages) => {
        sent.push(messages.map((m) => ({ ...m })));
        const r = replies.shift()!;
        if (r instanceof Error) throw r;
        return r;
      },
      tools: [echo],
      maxIterations: 5,
      maxToolResultChars: 1000,
      signal: new AbortController().signal,
      events: { onToolEnd: (c, r, isError) => shown.push([c.function.name, r, isError]), onTurnEnd: (c) => ends.push(c) },
    });
    assert.equal(outcome, 'done');
    assert.equal(ends[0], '먼저 확인할게요', '막히기 전까지 받은 글로 그 답을 닫는다');
    assert.equal(sent[1].at(-2)?.content, '먼저 확인할게요');
    assert.match(String(sent[1].at(-1)?.content), /^\[확장 알림\] 없는 툴입니다: run_shell\. 실행하지 않았습니다\. 쓸 수 있는 툴: echo/);
    for (const msgs of [sent[2], agent.messages]) assert.doesNotMatch(JSON.stringify(msgs), /run_shell|확장 알림/, '기록에는 남기지 않는다');
    assert.deepEqual(shown[0].slice(0, 1).concat(String(shown[0][2])), ['run_shell', 'true'], '화면에는 실패한 단계로');
  });

  it('한 질문에서 답이 거듭 막히면 다시 묻지 않고 그 오류로 끝낸다', async () => {
    let calls = 0;
    const agent = new Agent('sys');
    await assert.rejects(
      agent.run('해줘', {
        chat: async () => {
          calls++;
          throw new LlmError('서버가 정책에 따라 모델의 답을 막았습니다: …', undefined, undefined, { calls: ['run_shell'], partial: '' });
        },
        tools: [echo],
        maxIterations: 10,
        maxToolResultChars: 1000,
        signal: new AbortController().signal,
      }),
      /모델의 답을 막았습니다/,
    );
    assert.equal(calls, MAX_BLOCKED_REPLIES + 1);
    // 요청 자체가 막힌 403(blockedCalls 없음)은 다시 묻지 않는다.
    let once = 0;
    await assert.rejects(
      new Agent('sys').run('해줘', {
        chat: async () => {
          once++;
          throw new LlmError('LLM 서버 오류 403', 403, { error: { type: 'policy', code: 'tool_not_allowed' } });
        },
        tools: [echo],
        maxIterations: 10,
        maxToolResultChars: 1000,
        signal: new AbortController().signal,
      }),
    );
    assert.equal(once, 1);
  });

  it('없는 툴만 계속 부르면 반복 상한에서 멈추고, 툴이 하나도 없으면 글로만 답하라고 안내한다', async () => {
    const sent: string[] = [];
    const agent = new Agent('sys');
    const outcome = await agent.run('hi', {
      chat: async (messages) => {
        sent.push(String(messages.at(-1)?.content));
        return { content: '', toolCalls: [call('a', 'ghost', {})], finishReason: 'tool_calls' };
      },
      tools: [],
      maxIterations: 3,
      maxToolResultChars: 1000,
      signal: new AbortController().signal,
    });
    assert.equal(outcome, 'max_iterations');
    assert.equal(sent.length, 3);
    assert.match(sent[1], /없는 툴입니다: ghost\. 실행하지 않았습니다\. 이 대화에서는 툴을 쓸 수 없습니다/);
    assert.doesNotMatch(JSON.stringify(agent.messages), /ghost/);
    assert.deepEqual(agent.messages.map((m) => m.role), ['system', 'user']);
  });

  it('긴 툴 결과는 상한에서 자른다', async () => {
    const big: Tool = { ...echo, run: async () => 'x'.repeat(50) };
    const agent = new Agent('sys');
    await agent.run('hi', {
      chat: scripted(
        { content: '', toolCalls: [call('a', 'echo', {})], finishReason: 'tool_calls' },
        { content: 'ok', toolCalls: [], finishReason: 'stop' },
      ),
      tools: [big],
      maxIterations: 5,
      maxToolResultChars: 10,
      signal: new AbortController().signal,
    });
    const tool = agent.messages.find((m) => m.role === 'tool')!;
    assert.match(tool.content!, /^x{10}\n…\(결과가 길어 10자에서/);
  });

  it('반복 횟수 상한에서 멈춘다', async () => {
    const agent = new Agent('sys');
    const forever: ChatFn = async () => ({ content: '', toolCalls: [call(`c${Math.random()}`, 'echo', {})], finishReason: 'tool_calls' });
    const outcome = await agent.run('hi', {
      chat: forever,
      tools: [echo],
      maxIterations: 3,
      maxToolResultChars: 100,
      signal: new AbortController().signal,
    });
    assert.equal(outcome, 'max_iterations');
    assert.equal(agent.messages.filter((m) => m.role === 'assistant').length, 3);
  });

  it('툴 실행 중 중단하면 남은 툴 호출에 결과를 채워 다음 요청이 깨지지 않게 한다', async () => {
    const ctl = new AbortController();
    const slow: Tool = {
      ...echo,
      name: 'slow',
      run: (_a, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(abortError()));
          setTimeout(() => ctl.abort(), 10);
        }),
    };
    const agent = new Agent('sys');
    const outcome = await agent.run('hi', {
      chat: scripted({ content: '', toolCalls: [call('a', 'slow', {}), call('b', 'echo', {})], finishReason: 'tool_calls' }),
      tools: [slow, echo],
      maxIterations: 5,
      maxToolResultChars: 100,
      signal: ctl.signal,
    });
    assert.equal(outcome, 'aborted');
    const toolIds = agent.messages.flatMap((m) => (m.role === 'tool' ? [m.tool_call_id] : []));
    assert.deepEqual(toolIds.sort(), ['a', 'b']);
  });
});
