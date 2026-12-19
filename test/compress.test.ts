import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Agent, type ChatFn } from '../src/core/agent';
import {
  COMPRESSED_HISTORY_NOTE,
  COMPRESSION_RULES,
  compactTurn,
  fallbackSummary,
  splitSummary,
  SummaryFilter,
  type TurnSummary,
} from '../src/core/compress';
import { buildSystemPrompt } from '../src/core/harness';
import { abortError, type ChatMessage, type CompletionResult, type ToolCall } from '../src/core/types';

const call = (id: string, name: string, args: unknown): ToolCall => ({
  id,
  type: 'function',
  function: { name, arguments: JSON.stringify(args) },
});

const SUMMARY = '<turn-summary>\n[입력 요약] A.java 14줄 확인\n[응답 요약] null 검사 추가를 제안함\n</turn-summary>';

/** 응답 글을 여러 조각으로 흘려보낸 뒤 돌려주는 가짜 모델. 받은 메시지를 기록한다. */
function streaming(seen: ChatMessage[][], ...results: Array<CompletionResult & { chunks?: string[] }>): ChatFn {
  return async (messages, _tools, cb) => {
    seen.push(structuredClone(messages));
    const r = results.shift();
    if (!r) throw new Error('스크립트가 끝났습니다');
    for (const c of r.chunks ?? (r.content ? [r.content] : [])) cb.onDelta?.(c);
    return r;
  };
}

const base = { tools: [], maxIterations: 5, maxToolResultChars: 1000 };

describe('대화 압축: 요약 떼어 내기', () => {
  it('스트리밍 중 요약 표시가 조각으로 쪼개져 와도 그 뒤는 화면에 내보내지 않는다', () => {
    const f = new SummaryFilter();
    const out = ['답변입니다.\n\n<tur', 'n-summ', 'ary>\n[입력 요약] x', ' y</turn-summary>'].map((c) => f.feed(c)).join('');
    assert.equal(out + f.end(), '답변입니다.\n\n');
  });

  it('표시가 아닌 < 는 붙잡았다가 그대로 내보낸다', () => {
    const f = new SummaryFilter();
    assert.equal(f.feed('a <'), 'a ');
    assert.equal(f.feed(' b <t'), '< b ');
    assert.equal(f.end(), '<t');
  });

  it('답변과 요약을 나누고, 닫는 표시가 없거나 이름표가 없어도 읽는다', () => {
    assert.deepEqual(splitSummary(`본문\n\n${SUMMARY}`), {
      visible: '본문',
      summary: { input: 'A.java 14줄 확인', output: 'null 검사 추가를 제안함' },
    });
    assert.deepEqual(splitSummary('본문\n<turn-summary>\n[응답 요약] 끝'), { visible: '본문', summary: { input: '', output: '끝' } });
    assert.deepEqual(splitSummary('본문 <turn-summary> 그냥 요약 </turn-summary>'), {
      visible: '본문',
      summary: { input: '', output: '그냥 요약' },
    });
    assert.deepEqual(splitSummary('요약 없음'), { visible: '요약 없음' });
    assert.deepEqual(splitSummary('본문<turn-summary></turn-summary>'), { visible: '본문' });
  });

  it('요약이 너무 길면 자른다', () => {
    const s = splitSummary(`x<turn-summary>[응답 요약] ${'가'.repeat(5000)}</turn-summary>`).summary;
    assert.equal(s?.output.length, 1501);
  });

  it('모델이 요약을 빼먹으면 부른 툴과 답변 앞부분으로 대신 만든다', () => {
    const turn: ChatMessage[] = [
      { role: 'assistant', content: null, tool_calls: [call('1', 'read_file', { path: 'src/A.java' }), call('2', 'grep', { pattern: 'cancel' })] },
      { role: 'tool', tool_call_id: '1', content: '아주 긴 파일 내용' },
      { role: 'assistant', content: `${'답'.repeat(700)}` },
    ];
    const s = fallbackSummary(turn);
    assert.equal(s.generated, true);
    assert.equal(s.input, '(자동 요약) 부른 툴: read_file src/A.java; grep cancel');
    assert.ok(s.output.startsWith('(자동 요약) 답변 앞부분: 답답'));
    assert.ok(s.output.length < 650);
    assert.doesNotMatch(JSON.stringify(s), /아주 긴 파일 내용/);
    assert.deepEqual(fallbackSummary([], '사용자가 중단함'), { input: '', output: '(사용자가 중단함)', generated: true });
  });

  it('기록에는 질문 원문과 입력 요약, 응답 요약 한 쌍을 남긴다. 긴 질문은 앞부분만', () => {
    const s: TurnSummary = { input: '확인한 것', output: '결론', generated: false };
    assert.deepEqual(compactTurn('질문', s), [
      { role: 'user', content: '질문\n\n[입력 요약] 확인한 것' },
      { role: 'assistant', content: '[응답 요약] 결론' },
    ]);
    const long = compactTurn('가'.repeat(3000), { ...s, input: '' })[0].content as string;
    assert.match(long, /^가{1000}\n…\(이하 2000자 생략, 입력 요약 참고\)$/);
  });

  it('규칙은 원격 설정의 하네스를 써도 맨 뒤에 붙는다', () => {
    const sys = buildSystemPrompt({ workspaceName: 'w', harness: '서버 하네스', agentsMd: '지침', compression: true });
    assert.ok(sys.startsWith('서버 하네스'));
    assert.ok(sys.endsWith(COMPRESSION_RULES));
    assert.ok(!buildSystemPrompt({ workspaceName: 'w' }).includes('<turn-summary>'));
  });

  it('압축을 껐어도 기록에 요약 턴이 남아 있으면 줄인 기록이라는 안내만 붙인다', () => {
    const off = buildSystemPrompt({ workspaceName: 'w', compressedHistory: true });
    assert.ok(off.endsWith(COMPRESSED_HISTORY_NOTE));
    assert.ok(!off.includes('<turn-summary>'), '요약을 쓰라는 지시는 없어야 함');
    const on = buildSystemPrompt({ workspaceName: 'w', compression: true, compressedHistory: true });
    assert.ok(on.endsWith(COMPRESSION_RULES) && !on.includes(COMPRESSED_HISTORY_NOTE));
  });
});

describe('대화 압축: 에이전트', () => {
  it('턴이 끝나면 그 턴을 요약 한 쌍으로 바꾸고, 다음 요청은 앞부분이 그대로라 캐시가 맞는다', async () => {
    const agent = new Agent('sys', { compress: true });
    const seen: ChatMessage[][] = [];
    const deltas: string[] = [];
    const ends: string[] = [];
    const summaries: TurnSummary[] = [];
    const echo = { name: 'read_file', description: '', parameters: {}, run: async () => '파일 내용 '.repeat(50) };
    await agent.run('[IDE 현재 정보] …\n\n[질문]\n이거 고쳐줘', {
      ...base,
      tools: [echo],
      historyText: '이거 고쳐줘\n(질문할 때 보고 있던 파일: src/A.java 14줄)',
      signal: new AbortController().signal,
      chat: streaming(
        seen,
        { content: '', toolCalls: [call('c1', 'read_file', { path: 'src/A.java' })], finishReason: 'tool_calls' },
        { content: `고쳤습니다.\n\n${SUMMARY}`, chunks: ['고쳤습니다.\n\n<turn-', `summary>${SUMMARY.slice(14)}`], toolCalls: [], finishReason: 'stop' },
      ),
      events: {
        onDelta: (t) => deltas.push(t),
        onTurnEnd: (c) => ends.push(c),
        onSummary: (s) => summaries.push(s),
      },
    });
    assert.equal(deltas.join(''), '고쳤습니다.\n\n');
    assert.deepEqual(ends, ['', '고쳤습니다.']);
    assert.deepEqual(summaries, [{ input: 'A.java 14줄 확인', output: 'null 검사 추가를 제안함', generated: false }]);
    // 턴 안에서는 원문(툴 결과)을 그대로 보낸다.
    assert.equal(seen[1].length, 4);
    const afterFirst = structuredClone(agent.messages);
    assert.deepEqual(afterFirst, [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '이거 고쳐줘\n(질문할 때 보고 있던 파일: src/A.java 14줄)\n\n[입력 요약] A.java 14줄 확인' },
      { role: 'assistant', content: '[응답 요약] null 검사 추가를 제안함' },
    ]);

    await agent.run('다음 질문', {
      ...base,
      signal: new AbortController().signal,
      chat: streaming(seen, { content: '네', toolCalls: [], finishReason: 'stop' }),
    });
    // 다음 턴 첫 요청 = 직전 기록 그대로 + 새 질문(앞부분 캐시가 맞는 모양)
    assert.deepEqual(seen[2], [...afterFirst, { role: 'user', content: '다음 질문' }]);
    // 요약을 빼먹은 턴은 자동 요약으로 남는다.
    assert.deepEqual(agent.messages.slice(3), [
      { role: 'user', content: '다음 질문' },
      { role: 'assistant', content: '[응답 요약] (자동 요약) 답변 앞부분: 네' },
    ]);
  });

  it('중단된 턴도 요약 한 쌍으로 남겨 기록이 깨지지 않는다', async () => {
    const agent = new Agent('sys', { compress: true });
    const ac = new AbortController();
    const summaries: TurnSummary[] = [];
    const outcome = await agent.run('q', {
      ...base,
      signal: ac.signal,
      chat: async () => {
        ac.abort();
        throw abortError();
      },
      events: { onSummary: (s) => summaries.push(s) },
    });
    assert.equal(outcome, 'aborted');
    assert.deepEqual(agent.messages.slice(1), [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: '[응답 요약] (사용자가 중단함)' },
    ]);
    assert.equal(summaries[0].generated, true);
  });

  it('대화 중에 켜면 시스템 프롬프트를 바꾸고 다음 턴부터 압축한다. 지난 턴은 그대로 둔다', async () => {
    const agent = new Agent('sys');
    const opts = { ...base, signal: new AbortController().signal };
    await agent.run('첫 질문', { ...opts, chat: streaming([], { content: '첫 답변 원문', toolCalls: [], finishReason: 'stop' }) });
    agent.setCompression(true, `sys\n\n${COMPRESSION_RULES}`);
    assert.equal(agent.compress, true);
    await agent.run('둘째', { ...opts, chat: streaming([], { content: `둘째 답변${SUMMARY}`, toolCalls: [], finishReason: 'stop' }) });
    assert.deepEqual(agent.messages, [
      { role: 'system', content: `sys\n\n${COMPRESSION_RULES}` },
      { role: 'user', content: '첫 질문' },
      { role: 'assistant', content: '첫 답변 원문' },
      { role: 'user', content: '둘째\n\n[입력 요약] A.java 14줄 확인' },
      { role: 'assistant', content: '[응답 요약] null 검사 추가를 제안함' },
    ]);
    // 다시 끄면 그다음 턴은 원문으로 남는다.
    agent.setCompression(false, 'sys');
    await agent.run('셋째', { ...opts, chat: streaming([], { content: '셋째 답변', toolCalls: [], finishReason: 'stop' }) });
    assert.deepEqual(agent.messages.slice(-2).map((m) => m.content), ['셋째', '셋째 답변']);
    assert.equal(agent.messages[0].content, 'sys');
  });

  it('켬 → 끔 → 다시 켬: 턴마다 끝날 때의 모양(원문/요약) 그대로 섞여서 매 요청에 간다', async () => {
    const agent = new Agent('sys');
    const seen: ChatMessage[][] = [];
    const turn = async (q: string, content: string) =>
      agent.run(q, {
        ...base,
        signal: new AbortController().signal,
        chat: streaming(seen, { content, toolCalls: [], finishReason: 'stop' }),
      });
    const summary = (n: number) => `<turn-summary>[입력 요약] 입력${n}[응답 요약] 응답${n}</turn-summary>`;

    await turn('q1', '원문1'); // 끔
    assert.equal(agent.hasSummaries, false);
    agent.setCompression(true, 'sys+규칙');
    await turn('q2', `원문2${summary(2)}`); // 켬
    agent.setCompression(false, 'sys');
    await turn('q3', '원문3'); // 끔
    agent.setCompression(true, 'sys+규칙');
    await turn('q4', `원문4${summary(4)}`); // 다시 켬
    await turn('q5', `원문5${summary(5)}`);
    assert.equal(agent.hasSummaries, true);

    assert.deepEqual(
      seen[4].map((m) => m.content),
      [
        'sys+규칙',
        'q1',
        '원문1',
        'q2\n\n[입력 요약] 입력2',
        '[응답 요약] 응답2',
        'q3',
        '원문3',
        'q4\n\n[입력 요약] 입력4',
        '[응답 요약] 응답4',
        'q5',
      ],
    );
  });

  it('압축을 끄면 요약 표시도 그대로 화면에 보내고 기록도 바꾸지 않는다', async () => {
    const agent = new Agent('sys');
    const deltas: string[] = [];
    await agent.run('q', {
      ...base,
      signal: new AbortController().signal,
      chat: streaming([], { content: `a${SUMMARY}`, toolCalls: [], finishReason: 'stop' }),
      events: { onDelta: (t) => deltas.push(t) },
    });
    assert.equal(deltas.join(''), `a${SUMMARY}`);
    assert.deepEqual(agent.messages.map((m) => m.role), ['system', 'user', 'assistant']);
    assert.equal(agent.messages[2].content, `a${SUMMARY}`);
  });
});
