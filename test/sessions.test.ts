import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';
import { Agent } from '../src/core/agent';
import { isSessionId, SessionStore, titleFrom, Transcript, type SessionRecord } from '../src/core/sessions';
import type { ChatMessage } from '../src/core/types';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-sessions-'));
after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
let n = 0;
const freshDir = () => path.join(tmpRoot, `s${++n}`);

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 19, 3, 0, 0);

function record(id: string, updatedAt: number, extra: Partial<SessionRecord> = {}): SessionRecord {
  return {
    version: 1,
    id,
    title: `제목 ${id}`,
    createdAt: updatedAt - 1000,
    updatedAt,
    turns: 1,
    history: [
      { role: 'user', content: `질문 ${id}` },
      { role: 'assistant', content: `답변 ${id}` },
    ],
    summarized: false,
    transcript: [{ type: 'user', text: `질문 ${id}` }],
    ...extra,
  };
}

describe('대화 목록: 제목과 ID', () => {
  it('첫 질문의 첫 줄로 제목을 만들고, 길면 40자에서 자른다', () => {
    assert.equal(titleFrom('\n\n  OrderService   취소 로직  \n두 번째 줄'), 'OrderService 취소 로직');
    const long = '가'.repeat(60);
    assert.equal(titleFrom(long), `${'가'.repeat(40)}…`);
    assert.equal(titleFrom('   \n  '), '제목 없는 대화');
  });

  it('화면에서 온 ID는 파일 이름으로 쓸 수 있는 글자만 받는다', () => {
    assert.ok(isSessionId('code-agent-3f2a9c1e-0b7d-4e2a-9f00-1234567890ab'));
    for (const bad of ['', '../x', 'a/b', 'a\\b', '.hidden', 'x'.repeat(101), 3, null]) {
      assert.equal(isSessionId(bad), false, String(bad));
    }
    const store = new SessionStore(freshDir());
    assert.throws(() => store.delete('../../etc'), /잘못된 대화 ID/);
    assert.equal(store.load('../../etc'), undefined);
  });
});

describe('대화 목록: 화면 기록', () => {
  it('그려야 할 메시지만 남기고, 이어지는 글 조각은 하나로 합친다', () => {
    const t = new Transcript();
    const sent = [
      { type: 'busy', busy: true },
      { type: 'user', text: '질문' },
      { type: 'phase', text: '모델 응답 기다리는 중…' },
      { type: 'status', model: 'm' },
      { type: 'delta', text: '안' },
      { type: 'delta', text: '녕' },
      { type: 'assistantEnd', usage: { total_tokens: 5 } },
      { type: 'toolStart', id: 't1', name: 'read_file', args: '{}' },
      { type: 'toolEnd', id: 't1', result: 'ok', isError: false },
      { type: 'delta', text: '끝' },
      { type: 'context', file: null },
      { type: 'turnEnd', ms: 1200 },
    ];
    for (const m of sent) t.record(m);
    assert.deepEqual(
      t.items.map((m) => `${m.type}${m.type === 'delta' ? `:${String(m.text)}` : ''}`),
      ['user', 'delta:안녕', 'assistantEnd', 'toolStart', 'toolEnd', 'delta:끝', 'turnEnd'],
    );
    // 원래 메시지를 바꾸지 않는다(호스트가 그대로 화면에 보낸 객체).
    assert.equal(sent[4].text, '안');
  });
});

describe('대화 목록: 저장소', () => {
  it('저장한 대화를 최근 순으로 나열하고, 그대로 다시 읽는다', () => {
    const store = new SessionStore(freshDir());
    assert.deepEqual(store.list(), [], '폴더가 없어도 빈 목록');
    store.save(record('a', NOW - 2 * DAY));
    store.save(record('b', NOW - DAY));
    store.save(record('a', NOW, { title: '다시 쓴 a', turns: 2 }));
    assert.deepEqual(
      store.list().map((x) => [x.id, x.title, x.turns]),
      [
        ['a', '다시 쓴 a', 2],
        ['b', '제목 b', 1],
      ],
    );
    const a = store.load('a');
    assert.equal(a?.title, '다시 쓴 a');
    assert.deepEqual(a?.history.map((m) => m.content), ['질문 a', '답변 a']);
    assert.equal(store.load('없음'), undefined);
  });

  it('지우면 파일과 목록에서 모두 빠진다', () => {
    const dir = freshDir();
    const store = new SessionStore(dir);
    store.save(record('a', NOW));
    store.save(record('b', NOW - 1));
    assert.equal(store.delete('a'), true);
    assert.equal(store.delete('a'), false);
    assert.equal(fs.existsSync(path.join(dir, 'a.json')), false);
    assert.deepEqual(store.list().map((x) => x.id), ['b']);
  });

  it('목록 파일이 없거나 깨지면 대화 파일을 읽어 다시 만든다', () => {
    const dir = freshDir();
    const store = new SessionStore(dir);
    store.save(record('a', NOW - 1));
    store.save(record('b', NOW));
    fs.writeFileSync(path.join(dir, 'index.json'), '{깨짐');
    fs.writeFileSync(path.join(dir, 'junk.json'), '"대화가 아님"');
    assert.deepEqual(store.list().map((x) => x.id), ['b', 'a']);
    fs.rmSync(path.join(dir, 'index.json'));
    assert.deepEqual(new SessionStore(dir).list().map((x) => x.id), ['b', 'a']);
  });

  it('보관 기준: 개수를 넘으면 오래된 것부터, 기간이 지나면 지운다. 지금 대화는 남긴다', () => {
    const store = new SessionStore(freshDir());
    for (let i = 0; i < 5; i++) store.save(record(`s${i}`, NOW - i * DAY));
    store.save(record('old', NOW - 40 * DAY));
    // s4가 지금 대화라면 개수를 넘어도 남긴다.
    const removed = store.prune({ maxCount: 3, maxDays: 30 }, NOW, 's4');
    assert.deepEqual(removed.sort(), ['old', 's3']);
    assert.deepEqual(store.list().map((x) => x.id), ['s0', 's1', 's2', 's4']);
    assert.deepEqual(store.prune({ maxCount: 50, maxDays: 0 }, NOW), [], '기간 0이면 날짜로 지우지 않음');
  });

  it('보관 개수 0(저장 안 함 정책)이면 지금 대화까지 모두 지운다', () => {
    const store = new SessionStore(freshDir());
    store.save(record('a', NOW));
    store.save(record('b', NOW - 1));
    assert.deepEqual(store.prune({ maxCount: 0, maxDays: 30 }, NOW, 'a').sort(), ['a', 'b']);
    assert.deepEqual(store.list(), []);
  });
});

describe('대화 목록: 다시 연 대화 잇기', () => {
  it('저장한 기록을 지금 시스템 프롬프트 뒤에 이어 붙이고, 저장할 때는 시스템 프롬프트를 뺀다', () => {
    const history: ChatMessage[] = [
      { role: 'system', content: '예전 프롬프트(무시해야 함)' },
      { role: 'user', content: 'q1\n\n[입력 요약] x' },
      { role: 'assistant', content: '[응답 요약] y' },
    ];
    const agent = new Agent('지금 프롬프트', { history, summarized: true });
    assert.deepEqual(
      agent.messages.map((m) => m.content),
      ['지금 프롬프트', 'q1\n\n[입력 요약] x', '[응답 요약] y'],
    );
    assert.equal(agent.hasSummaries, true);
    const saved = agent.history();
    assert.deepEqual(saved.map((m) => m.role), ['user', 'assistant']);
    saved[0].content = '바꿈';
    assert.equal(agent.messages[1].content, 'q1\n\n[입력 요약] x', '저장용 사본을 바꿔도 대화는 그대로');
  });
});
