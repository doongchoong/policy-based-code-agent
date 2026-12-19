import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';
import { Agent, type Tool } from '../src/core/agent';
import { parseRunEvent, rebuildRequest, RunLog, toListEvent, type RunEvent } from '../src/core/runlog';
import { SessionStore } from '../src/core/sessions';
import type { ChatMessage, CompletionResult, ToolSpec } from '../src/core/types';

const echo: Tool = {
  name: 'echo',
  description: '받은 인자를 돌려준다',
  parameters: { type: 'object', properties: {} },
  async run(args) {
    return `echo ${JSON.stringify(args)} ${'x'.repeat(400)}`;
  },
};

/** Agent를 가짜 모델로 돌리며 실행 기록을 남긴다. 질문마다 툴 한 번 → 답. sent[n]은 n번 요청에 실제로 보낸 것. */
function rig(agent: Agent, log: RunLog, turnsSoFar = 0) {
  const sent: { messages: ChatMessage[]; tools: ToolSpec[] }[] = [];
  let turn = turnsSoFar;
  const ask = async (text: string, sentText = text) => {
    turn++;
    log.startTurn(turn, text, sentText, { model: 'm' });
    const outcome = await agent.run(sentText, {
      chat: async (messages, tools) => {
        const n = log.request(messages, tools);
        sent[n] = structuredClone({ messages, tools });
        const res: CompletionResult =
          messages.at(-1)?.role === 'user'
            ? {
                content: n % 2 ? '' : '먼저 확인합니다.',
                toolCalls: [{ id: `c${n}`, type: 'function', function: { name: 'echo', arguments: JSON.stringify({ n }) } }],
                finishReason: 'tool_calls',
                usage: { prompt_tokens: 100 * n, completion_tokens: 5 },
              }
            : { content: `답 ${n}`, toolCalls: [], finishReason: 'stop', usage: { prompt_tokens: 100 * n, completion_tokens: 9 } };
        log.response(n, 3, res);
        return res;
      },
      tools: [echo],
      maxIterations: 5,
      maxToolResultChars: 20000,
      signal: new AbortController().signal,
      events: { onToolEnd: (c, result, isError) => log.tool(c.id, c.function.name, 1, isError, result) },
      historyText: text,
    });
    log.end(outcome, 10);
  };
  return { sent, ask };
}

function assertRebuilds(events: RunEvent[], sent: { messages: ChatMessage[]; tools: ToolSpec[] }[]) {
  for (let n = 1; n < sent.length; n++) {
    const r = rebuildRequest(events, n);
    assert.ok(r, `요청 #${n}`);
    assert.deepEqual(r.messages, sent[n].messages, `요청 #${n}의 messages`);
    assert.deepEqual(r.tools, sent[n].tools, `요청 #${n}의 tools`);
  }
}

const roundTrip = (events: RunEvent[]): RunEvent[] =>
  events
    .map((e) => JSON.stringify(e))
    .map(parseRunEvent)
    .filter((e): e is RunEvent => !!e);

describe('실행 기록', () => {
  it('요청마다 보낸 프롬프트를 그대로 다시 만든다', async () => {
    const agent = new Agent('시스템 프롬프트');
    const log = new RunLog();
    const { sent, ask } = rig(agent, log);
    await ask('첫 질문', '[현재 파일: a.ts:3]\n\n첫 질문');
    await ask('둘째 질문');
    await ask('셋째 질문');
    assert.equal(sent.length - 1, 6);
    assertRebuilds(log.events, sent);
    assertRebuilds(roundTrip(log.events), sent);
  });

  it('같은 내용은 한 번만 남긴다(요청은 참조로)', async () => {
    const agent = new Agent('시스템 프롬프트 '.repeat(200));
    const log = new RunLog();
    const { sent, ask } = rig(agent, log);
    for (let i = 1; i <= 5; i++) await ask(`질문 ${i}`);
    const stored = JSON.stringify(log.events).length;
    const full = sent.slice(1).reduce((s, x) => s + JSON.stringify(x).length, 0);
    assert.ok(stored * 4 < full, `저장 ${stored}자, 요청 전체 ${full}자`);

    const requests = log.events.filter((e) => e.k === 'request');
    // 첫 요청만 시스템 프롬프트와 툴 정의를 싣는다.
    assert.ok(requests[0].tools);
    assert.ok(requests.slice(1).every((e) => !e.tools));
    for (const e of requests.slice(1)) {
      assert.ok(e.parts.every((p) => !('role' in p)), `요청 #${e.n}은 모두 참조`);
    }
    // 질문·응답·툴 결과는 참조
    assert.deepEqual(requests[0].parts.slice(1), [{ user: 1 }]);
    assert.deepEqual(requests[1].parts, [{ same: 2 }, { response: 1 }, { tool: 'c1' }]);
    const list = requests.map(toListEvent);
    assert.deepEqual(
      list.map((e) => (e.k === 'request' ? [e.total, e.added] : [])),
      // 턴의 첫 요청: 지난 답 + 새 질문, 다음 요청: 툴 호출 + 결과. 늘 2개씩만 새로 남는다.
      [2, 4, 6, 8, 10, 12, 14, 16, 18, 20].map((total) => [total, 2]),
    );
  });

  it('시스템 프롬프트가 바뀌면 그것만 새로 남는다', async () => {
    const agent = new Agent('처음 시스템');
    const log = new RunLog();
    const { sent, ask } = rig(agent, log);
    await ask('하나');
    agent.setCompression(false, '바뀐 시스템');
    await ask('둘');
    assertRebuilds(log.events, sent);
    const third = log.events.filter((e) => e.k === 'request')[2];
    // 바뀐 시스템 프롬프트만 내용으로 남고, 나머지는 참조(지난 턴의 마지막 답은 이 요청에서 처음 실림)
    assert.equal(third.k, 'request');
    if (third.k === 'request') {
      assert.deepEqual(third.parts, [{ role: 'system', content: '바뀐 시스템' }, { same: 3 }, { response: 2 }, { user: 2 }]);
    }
  });

  it('대화 압축으로 기록이 요약으로 바뀌어도 맞게 다시 만든다', async () => {
    const agent = new Agent('압축 시스템', { compress: true });
    const log = new RunLog();
    const { sent, ask } = rig(agent, log);
    await ask('하나');
    await ask('둘');
    await ask('셋');
    assertRebuilds(log.events, sent);
  });

  it('다시 연 대화는 저장해 둔 기록에 이어 쌓고, 지난 메시지를 다시 남기지 않는다', async () => {
    const agent = new Agent('시스템');
    const log = new RunLog();
    const first = rig(agent, log);
    await first.ask('하나');
    await first.ask('둘');

    // 파일에서 읽은 것처럼: 새 객체들
    const events = roundTrip(log.events);
    const reopened = new Agent('시스템', { history: structuredClone(agent.history()) });
    const log2 = new RunLog(events);
    // 턴 번호는 저장해 둔 대화에서 이어진다(호스트가 convo.turns로 넘겨줌).
    const second = rig(reopened, log2, 2);
    await second.ask('셋');
    const firstAfter = log2.events.find((e) => e.k === 'request' && e.turn === 3);
    assert.ok(firstAfter && firstAfter.k === 'request');
    assert.equal(firstAfter.n, 5);
    assert.deepEqual(firstAfter.parts, [{ same: 8 }, { response: 4 }, { user: 3 }]);
    assert.equal(firstAfter.tools, undefined);
    const all = [...first.sent];
    for (let i = 1; i < second.sent.length; i++) if (second.sent[i]) all[i] = second.sent[i];
    assertRebuilds(log2.events, all);
  });

  it('응답 오류도 남고, 다음 요청에 영향이 없다', () => {
    const log = new RunLog();
    log.startTurn(1, 'q', 'q');
    const msgs: ChatMessage[] = [
      { role: 'system', content: 's' },
      { role: 'user', content: 'q' },
    ];
    const n = log.request(msgs, []);
    log.response(n, 10, { error: '서버가 500을 돌려줬습니다' });
    const n2 = log.request(msgs, []);
    assert.equal(n2, 2);
    assert.deepEqual(rebuildRequest(log.events, 2)?.messages, msgs);
    assert.deepEqual(rebuildRequest(log.events, 2)?.fresh, [false, false]);
    assert.equal(rebuildRequest(log.events, 3), undefined);
  });

  it('깨진 줄은 버린다', () => {
    assert.equal(parseRunEvent('{'), undefined);
    assert.equal(parseRunEvent('null'), undefined);
    assert.equal(parseRunEvent('{"k":"turn"}'), undefined);
    assert.ok(parseRunEvent('{"k":"end","turn":1,"t":0,"outcome":"done","ms":1}'));
  });
});

describe('실행 기록 파일', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-runlog-'));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('덧붙여 쓰고 읽고, 대화를 지우면 같이 지운다', () => {
    const store = new SessionStore(dir);
    const id = 'code-agent-1';
    const e1: RunEvent = { k: 'turn', t: 1, turn: 1, text: 'q', sent: 'q' };
    const e2: RunEvent = { k: 'end', t: 2, turn: 1, outcome: 'done', ms: 1 };
    store.appendLog(id, [e1]);
    store.appendLog(id, [e2]);
    fs.appendFileSync(path.join(dir, `${id}.log.jsonl`), '{깨진 줄\n');
    assert.deepEqual(store.readLog(id), [e1, e2]);
    assert.deepEqual(store.readLog('code-agent-없음'), []);
    store.save({ version: 1, id, title: 't', createdAt: 1, updatedAt: 1, turns: 1, history: [], summarized: false, transcript: [] });
    store.delete(id);
    assert.equal(fs.existsSync(path.join(dir, `${id}.log.jsonl`)), false);
    assert.throws(() => store.appendLog('../x', [e1]));
  });
});
