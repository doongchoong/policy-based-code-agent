import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Agent, type ChatFn, type Tool } from '../src/core/agent';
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
    assert.match(tools[0], /없는 툴/);
    assert.match(tools[1], /JSON/);
    assert.match(tools[2], /오류: 터짐/);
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
