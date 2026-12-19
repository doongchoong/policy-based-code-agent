// 코드 탐색, 하위 에이전트, 턴 단위 되돌리기, 인증 갈아끼우기(코어 부분)
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Agent, countTurns, cutAtTurn, turnStartIndex, type ChatFn, type Tool } from '../src/core/agent';
import { NO_TOKEN, resolveToken } from '../src/core/auth';
import { TurnCheckpoints } from '../src/core/checkpoints';
import {
  createCodeNavTools,
  formatOutline,
  formatReferences,
  formatSymbols,
  symbolColumn,
  type CodeLocation,
  type CodeNavigator,
  type SymbolAt,
} from '../src/core/codeNav';
import { tokenGetterFor } from '../src/core/llm';
import { createOpenFileTool, type EditorOpener } from '../src/core/openFile';
import { Transcript } from '../src/core/sessions';
import { buildSubagentPrompt, createSubagentTool, SUBAGENT_TOOL, subagentTools } from '../src/core/subagent';
import type { ChatMessage, CompletionResult, ToolCall } from '../src/core/types';

const signal = new AbortController().signal;
const call = (id: string, name: string, args: unknown): ToolCall => ({
  id,
  type: 'function',
  function: { name, arguments: JSON.stringify(args) },
});
function scripted(...results: CompletionResult[]): ChatFn & { seen: ChatMessage[][] } {
  const seen: ChatMessage[][] = [];
  const fn = async (messages: ChatMessage[]) => {
    seen.push(structuredClone(messages));
    const r = results.shift();
    if (!r) throw new Error('스크립트가 끝났습니다');
    return r;
  };
  return Object.assign(fn, { seen });
}

describe('코드 탐색', () => {
  const FILE = 'src/OrderService.java';
  const LINES: Record<number, string> = {
    10: '  public void cancelOrder(String id) {',
    20: '    orderRepo.cancel(id); // cancelled',
  };
  const asked: Array<{ kind: string; at: SymbolAt }> = [];
  const nav: CodeNavigator = {
    async lineAt(path, line) {
      if (path !== FILE) throw new Error(`워크스페이스 밖이거나 막힌 경로입니다: ${path}`);
      return LINES[line] === undefined ? undefined : { path, text: LINES[line] };
    },
    async symbols(query) {
      return query === 'cancel'
        ? [{ name: 'cancelOrder', kind: 'method', container: 'OrderService', detail: '(String)', path: FILE, line: 10 }]
        : [];
    },
    async outline(path) {
      return {
        path,
        symbols: [
          { name: 'OrderService', kind: 'class', path, line: 3, endLine: 40, depth: 0 },
          { name: 'cancelOrder', kind: 'method', path, line: 10, endLine: 22, depth: 1 },
        ],
      };
    },
    async definition(at) {
      asked.push({ kind: 'def', at });
      return [{ path: 'src/OrderRepo.java', line: 5, column: 8, text: '  void cancel(String id);' }];
    },
    async references(at) {
      asked.push({ kind: 'ref', at });
      return [
        { path: 'src/b.java', line: 9, column: 1, text: 'b()' },
        { path: 'src/a.java', line: 7, column: 1, text: 'a2()' },
        { path: 'src/a.java', line: 3, column: 1, text: 'a1()' },
      ];
    },
  };
  const tools = createCodeNavTools(nav);
  const tool = (name: string) => tools.find((t) => t.name === name)!;

  it('이름의 칸: 식별자 경계를 지키고, "클래스.메서드"·"메서드()"도 마지막 이름으로 찾는다', () => {
    assert.equal(symbolColumn(LINES[20], 'cancel'), 15); // cancelled(주석)이 아니라 .cancel(
    assert.equal(symbolColumn(LINES[20], 'OrderRepo.cancel()'), 15);
    assert.equal(symbolColumn('  int 주문수 = 주문수2;', '주문수'), 7);
    assert.equal(symbolColumn('abc', 'zz'), undefined);
  });

  it('툴 네 개는 모두 읽기 전용이고, 줄에 없는 이름은 그 줄 내용을 보여 주며 거절한다', async () => {
    assert.deepEqual(tools.map((t) => [t.name, t.readOnly]), [
      ['find_symbol', true],
      ['file_outline', true],
      ['go_to_definition', true],
      ['find_references', true],
    ]);
    await assert.rejects(tool('go_to_definition').run({ path: FILE, line: 10, symbol: 'nope' }, signal), /cancelOrder\(String id\)/);
    await assert.rejects(tool('go_to_definition').run({ path: FILE, line: 99, symbol: 'x' }, signal), /99번째 줄이 없습니다/);
    await assert.rejects(tool('find_references').run({ path: '../secret.txt', line: 1, symbol: 'x' }, signal), /밖이거나 막힌/);
    await assert.rejects(tool('go_to_definition').run({ path: FILE, line: 0, symbol: 'x' }, signal), /line 인자/);
  });

  it('정의·참조는 그 줄에서 찾은 칸으로 IDE에 묻고, 참조는 파일별로 묶어 정렬한다', async () => {
    const def = await tool('go_to_definition').run({ path: FILE, line: 20, symbol: 'cancel' }, signal);
    assert.match(String(def), /src\/OrderRepo\.java:5: void cancel/);
    const refs = String(await tool('find_references').run({ path: FILE, line: 20, symbol: 'cancel' }, signal));
    assert.deepEqual(asked.map((a) => a.at), [
      { path: FILE, line: 20, column: 15 },
      { path: FILE, line: 20, column: 15 },
    ]);
    assert.equal(refs, ['cancel 참조 3곳(파일 2개, 선언 포함)', 'src/a.java', '  3: a1()', '  7: a2()', 'src/b.java', '  9: b()'].join('\n'));
  });

  it('심볼·개요 결과 형식과, 못 찾았을 때 grep을 권하는지(grep을 끄면 권하지 않음)', async () => {
    assert.equal(
      await tool('find_symbol').run({ query: 'cancel' }, signal),
      `"cancel" 심볼 1개\n${FILE}:10 method OrderService.cancelOrder (String)`,
    );
    assert.equal(
      await tool('file_outline').run({ path: FILE }, signal),
      `${FILE} 선언 2개 (줄 범위 · 종류 · 이름)\n3-40 class OrderService\n  10-22 method cancelOrder`,
    );
    assert.match(formatSymbols('x', [], true), /grep으로 찾아보세요/);
    assert.doesNotMatch(formatSymbols('x', [], false), /grep/);
    const noGrep = createCodeNavTools(nav, (n) => n !== 'grep');
    assert.doesNotMatch(String(await noGrep[0].run({ query: 'zzz' }, signal)), /grep/);
  });

  it('많으면 상한까지만 보여 주고 남은 수를 알린다', () => {
    const locs: CodeLocation[] = Array.from({ length: 5 }, (_, i) => ({ path: 'a.ts', line: i + 1, column: 1, text: `x${i}` }));
    assert.match(formatReferences('x', locs, true, 2), /…외 3곳/);
    const syms = locs.map((l) => ({ name: 'x', kind: 'v', path: l.path, line: l.line }));
    assert.match(formatOutline('a.ts', syms, true, 4), /…외 1개\.$/);
  });
});

describe('편집기에 열기(open_file)', () => {
  const opened: Array<[string, number | undefined]> = [];
  const opener: EditorOpener = {
    async open(path, line) {
      if (path.startsWith('..')) throw new Error(`워크스페이스 밖 경로입니다: ${path}`);
      opened.push([path, line]);
      const lineCount = 3;
      const ln = line === undefined ? undefined : Math.min(line, lineCount);
      return { path, lineCount, ...(ln !== undefined ? { line: ln, text: `  내용${ln}  ` } : {}) };
    },
  };
  const tool = createOpenFileTool(opener);

  it('줄로 옮기고 그 줄 내용을 돌려준다. 줄이 없으면 파일 처음, 넘치면 마지막 줄이라고 알린다', async () => {
    assert.equal(tool.readOnly, undefined, '화면을 바꾸므로 하위 에이전트에게 주지 않는다');
    assert.equal(await tool.run({ path: 'a.java', line: 2 }, signal), '편집기에 열었습니다: a.java:2\n2: 내용2');
    assert.equal(await tool.run({ path: 'a.java' }, signal), '편집기에 열었습니다: a.java (3줄)');
    assert.equal(await tool.run({ path: 'a.java', line: 9 }, signal), '편집기에 열었습니다: a.java:3 (9번째 줄이 없어 마지막 줄로 옮김)\n3: 내용3');
    assert.deepEqual(opened, [['a.java', 2], ['a.java', undefined], ['a.java', 9]]);
  });

  it('잘못된 인자와 IDE의 거절은 오류로 돌려준다', async () => {
    await assert.rejects(tool.run({ path: ' ' }, signal), /path 인자/);
    await assert.rejects(tool.run({ path: 'a.java', line: 0 }, signal), /line 인자/);
    await assert.rejects(tool.run({ path: 'a.java', line: '3' }, signal), /line 인자/);
    await assert.rejects(tool.run({ path: '../x' }, signal), /워크스페이스 밖/);
  });
});

describe('하위 에이전트', () => {
  const readTool: Tool = { name: 'read_file', readOnly: true, description: '', parameters: {}, run: async (a) => `내용:${String(a.path)}` };
  const editTool: Tool = { name: 'edit_file', description: '', parameters: {}, run: async () => 'edited' };
  const mcpRead: Tool = { name: 'io_find', readOnly: true, description: '', parameters: {}, run: async () => 'io' };

  it('읽기 전용 툴만 고르고, 하위 에이전트 툴 자신은 빼며, 프롬프트에 작업 폴더와 AGENTS.md를 넣는다', () => {
    const self: Tool = { name: SUBAGENT_TOOL, readOnly: true, description: '', parameters: {}, run: async () => '' };
    assert.deepEqual(subagentTools([readTool, editTool, mcpRead, self]).map((t) => t.name), ['read_file', 'io_find']);
    const p = buildSubagentPrompt('shop', '빌드는 make');
    assert.match(p, /파일을 고칠 수 없다/);
    assert.match(p, /작업 폴더: shop/);
    assert.match(p, /빌드는 make/);
  });

  it('새 대화로 조사하고 보고만 돌려준다. 하위 대화에는 읽기 툴만, 본 대화에는 보고만 남는다', async () => {
    const chat = scripted(
      // 본 대화: explore 호출
      { content: '', toolCalls: [call('m1', SUBAGENT_TOOL, { task: 'cancel이 어디서 쓰이는지' })], finishReason: 'tool_calls' },
      // 하위 대화: read_file 후 보고
      { content: '', toolCalls: [call('s1', 'read_file', { path: 'a.java' })], finishReason: 'tool_calls' },
      { content: 'a.java:3에서 씀', toolCalls: [], finishReason: 'stop' },
      // 본 대화: 마무리
      { content: '찾았습니다', toolCalls: [], finishReason: 'stop' },
    );
    const sub: string[] = [];
    const explore = createSubagentTool({
      chat: () => chat,
      tools: subagentTools([readTool, editTool]),
      systemPrompt: buildSubagentPrompt('shop'),
      maxIterations: 50,
      maxToolResultChars: 1000,
      onToolStart: (c) => sub.push(`start:${c.function.name}`),
      onToolEnd: (c, r) => sub.push(`end:${c.function.name}:${r}`),
    });
    const main = new Agent('main-sys');
    const outcome = await main.run('질문', { chat, tools: [readTool, editTool, explore], maxIterations: 5, maxToolResultChars: 5000, signal });
    assert.equal(outcome, 'done');
    assert.deepEqual(sub, ['start:read_file', 'end:read_file:내용:a.java']);
    // 하위 대화의 첫 요청: 하위 시스템 프롬프트 + 맡긴 일만(본 대화 내용 없음)
    const first = chat.seen[1];
    assert.deepEqual(first.map((m) => m.role), ['system', 'user']);
    assert.match(String(first[0].content), /하위 에이전트/);
    assert.equal(first[1].content, 'cancel이 어디서 쓰이는지');
    // 본 대화에는 보고만 툴 결과로 들어간다(읽은 파일 내용은 없음).
    const result = main.messages.find((m) => m.role === 'tool');
    assert.equal(result?.content, '[하위 에이전트 보고 · 툴 1번 사용]\na.java:3에서 씀');
    assert.ok(!main.messages.some((m) => String(m.content ?? '').includes('내용:a.java')));
  });

  it('반복 상한(최대 20)에 닿으면 불완전하다고 알리고, task가 없으면 오류', async () => {
    const loop = async (): Promise<CompletionResult> => ({
      content: '',
      toolCalls: [call(`c${Math.random()}`, 'read_file', { path: 'x' })],
      finishReason: 'tool_calls',
    });
    let calls = 0;
    const explore = createSubagentTool({
      chat: () => async () => {
        calls++;
        return loop();
      },
      tools: [readTool],
      systemPrompt: 's',
      maxIterations: 99,
      maxToolResultChars: 100,
    });
    const r = String(await explore.run({ task: '끝없이' }, signal));
    assert.equal(calls, 20);
    assert.match(r, /반복 상한 20회/);
    await assert.rejects(explore.run({ task: '  ' }, signal), /task 인자/);
  });
});

describe('턴 단위 되돌리기', () => {
  const history: ChatMessage[] = [
    { role: 'system', content: 's' },
    { role: 'user', content: 'q0' },
    { role: 'assistant', content: 'a0' },
    { role: 'user', content: 'q1' },
    { role: 'assistant', content: null, tool_calls: [call('t', 'read_file', {})] },
    { role: 'tool', tool_call_id: 't', content: 'r' },
    { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'q2' },
    { role: 'assistant', content: 'a2' },
  ];

  it('질문 k는 k번째 user 메시지에서 시작한다(툴 결과는 질문이 아님)', () => {
    assert.equal(countTurns(history), 3);
    assert.equal(turnStartIndex(history, 1), 3);
    assert.equal(turnStartIndex(history, 3), -1);
    assert.deepEqual(cutAtTurn(history, 1).map((m) => m.content), ['s', 'q0', 'a0']);
    assert.equal(cutAtTurn(history, 7).length, history.length);
  });

  it('Agent.rewindTo는 그 질문부터 지우고, 다음 질문 번호가 그 자리로 돌아온다', async () => {
    const agent = new Agent('s');
    const chat = scripted(
      { content: 'a0', toolCalls: [], finishReason: 'stop' },
      { content: 'a1', toolCalls: [], finishReason: 'stop' },
      { content: 'a1-다시', toolCalls: [], finishReason: 'stop' },
    );
    const opts = { chat, tools: [], maxIterations: 3, maxToolResultChars: 100, signal };
    await agent.run('q0', opts);
    await agent.run('q1', opts);
    assert.equal(agent.turns, 2);
    assert.equal(agent.rewindTo(1), true);
    assert.deepEqual(agent.history().map((m) => m.content), ['q0', 'a0']);
    assert.equal(agent.turns, 1);
    assert.equal(agent.rewindTo(5), false);
    await agent.run('q1 고친 것', opts);
    assert.deepEqual(chat.seen[2].slice(1).map((m) => m.content), ['q0', 'a0', 'q1 고친 것']);
  });

  it('화면 기록은 그 질문 말풍선부터 지우고 그 말풍선을 돌려준다', () => {
    const t = new Transcript();
    for (const m of [
      { type: 'user', text: 'q0', turn: 0 },
      { type: 'delta', text: 'a0' },
      { type: 'user', text: 'q1', turn: 1 },
      { type: 'delta', text: 'a1' },
    ]) t.record(m);
    assert.equal(t.cutAtTurn(1)?.text, 'q1');
    assert.deepEqual(t.items.map((m) => m.text), ['q0', 'a0']);
    assert.equal(t.cutAtTurn(9), undefined);
  });

  it('체크포인트: 질문마다 처음 손댈 때만 남기고, 질문 밖은 남기지 않으며, 그 질문부터 시간 순서로 꺼낸다', () => {
    const cp = new TurnCheckpoints<string>();
    cp.touch('a', () => '밖');
    cp.begin('c1', 0);
    cp.touch('a', () => 'a@0');
    cp.touch('a', () => 'a@0-두번째');
    cp.begin('c1', 1);
    cp.touch('a', () => 'a@1');
    cp.touch('b', () => 'b@1');
    cp.begin('c2', 0);
    cp.touch('a', () => '다른 대화');
    cp.end();
    cp.touch('b', () => '끝난 뒤');
    assert.equal(cp.hasSince('c1', 2), false);
    const got = cp.takeSince('c1', 0);
    assert.deepEqual(Object.fromEntries([...got].map(([k, v]) => [k, v.map((c) => `${c.turn}:${c.state}`)])), {
      a: ['0:a@0', '1:a@1'],
      b: ['1:b@1'],
    });
    assert.equal(cp.hasSince('c1', 0), false);
    assert.equal(cp.hasSince('c2', 0), true);
    cp.drop('c2');
    assert.equal(cp.hasSince('c2', 0), false);
  });
});

describe('인증 갈아끼우기', () => {
  it('토큰은 문자열이나 요청마다 부르는 함수로 줄 수 있다', async () => {
    assert.equal(await resolveToken('t'), 't');
    assert.equal(await resolveToken(undefined), undefined);
    let n = 0;
    const fresh = async () => `t${++n}`;
    assert.equal(await resolveToken(fresh), 't1');
    assert.equal(await resolveToken(fresh), 't2');
    assert.equal(await NO_TOKEN.get(), undefined);
  });

  it('요청마다 받는 토큰도 LLM API와 같은 출처에만 붙인다', async () => {
    const get = async () => 'secret';
    assert.equal(tokenGetterFor('https://llm.example/v1', get, 'https://llm.example/mcp'), get);
    assert.equal(tokenGetterFor('https://llm.example/v1', get, 'https://other.example/mcp'), undefined);
    assert.equal(tokenGetterFor('https://llm.example/v1', get, ''), undefined);
  });
});
