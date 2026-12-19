// 구조를 나눈 조각(답변 중 잠금, 메시지 명령 표)의 규칙
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TurnLock } from '../src/core/turnLock';
import { MessageRouter } from '../src/core/messageRouter';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { panelToHostTypes } from './protocolDoc';

test('TurnLock: 하나만 시작하고, 끝나면 다시 시작할 수 있다', () => {
  const lock = new TurnLock();
  assert.equal(lock.busy, false);
  const a = lock.tryBegin();
  assert.ok(a);
  assert.equal(lock.busy, true);
  assert.equal(lock.tryBegin(), undefined, '진행 중이면 시작하지 않음');
  a.end();
  a.end(); // 두 번 불러도 괜찮다
  assert.equal(lock.busy, false);
  const b = lock.tryBegin();
  assert.ok(b);
  a.end(); // 끝난 핸들은 새 일에 영향을 주지 않는다
  assert.equal(lock.busy, true);
  b.end();
});

test('TurnLock: abort는 신호만, stop은 멈추고 끝나기를 기다린다', async () => {
  const lock = new TurnLock();
  const h = lock.tryBegin()!;
  lock.abort();
  assert.equal(h.signal.aborted, true);
  assert.equal(lock.busy, true, 'abort만으로는 끝나지 않음');
  let stopped = false;
  const waiting = lock.stop().then(() => (stopped = true));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(stopped, false, '끝날 때까지 기다린다');
  h.end();
  await waiting;
  assert.equal(stopped, true);
  await lock.stop(); // 진행 중인 일이 없으면 바로 끝난다
});

test('MessageRouter: 이름별로 보내고, 모르는 메시지·잘못된 모양은 버린다', async () => {
  const seen: string[] = [];
  const router = new MessageRouter()
    .on('a', (m) => void seen.push(`a:${String(m.x)}`))
    .on('b', async () => {
      await new Promise((r) => setTimeout(r, 1));
      seen.push('b');
    });
  await router.dispatch({ type: 'a', x: 1 });
  await router.dispatch({ type: 'b' });
  await router.dispatch({ type: 'zzz' });
  await router.dispatch(null);
  await router.dispatch({ type: 3 });
  await router.dispatch('a');
  assert.deepEqual(seen, ['a:1', 'b']);
  assert.deepEqual(router.types(), ['a', 'b']);
  assert.throws(() => router.on('a', () => undefined), /겹칩니다: a/);
});

test('패널이 보내는 메시지는 모두 규격 문서의 "화면 → 호스트" 표에 있다', () => {
  const root = path.join(__dirname, '../..');
  const documented = new Set(panelToHostTypes(root));
  const js = fs.readFileSync(path.join(root, 'media/chat.js'), 'utf8');
  const sent = [...js.matchAll(/host\.post\(\{ type: '([a-zA-Z]+)'/g)].map((m) => m[1]);
  // 오류 카드 버튼은 호스트가 정한 action(newChat·openSettings·setToken)을 그대로 보낸다.
  sent.push('newChat', 'openSettings', 'setToken');
  for (const t of sent) assert.ok(documented.has(t), `문서에 없는 메시지: ${t}`);
  assert.ok(documented.size >= 26, [...documented].join(','));
});

import { limitGate, sizesOf } from '../src/core/policy/limit';
import { UsageMeter } from '../src/core/usageMeter';

test('세션 한도 판단: 막기·크기 계산은 순수 함수', () => {
  assert.equal(limitGate(299, { size: 300, source: 'setting', modelSize: 0 }), undefined);
  assert.match(limitGate(300, { size: 300, source: 'policy', modelSize: 0 })?.message ?? '', /정책이 정한 세션 한도\(300토큰\)/);
  assert.equal(limitGate(10 ** 9, undefined), undefined, '한도를 모르면 막지 않음');
  assert.deepEqual(sizesOf({ prompt_tokens: 150, completion_tokens: 50, total_tokens: 200 }), { prompt: 150, conversation: 200 });
  assert.deepEqual(sizesOf({ total_tokens: 90 }), { prompt: 90, conversation: 90 });
  assert.deepEqual(sizesOf(undefined), { prompt: 0, conversation: 0 });
});

test('UsageMeter: 다시 연 대화는 저장해 둔 한도로 보이고, 시작하면 지금 한도로 바뀐다', async () => {
  const m = UsageMeter.fromSaved({ contextTokens: 320, contextWindow: 300, contextSource: 'setting' });
  assert.deepEqual(m.view(), { type: 'contextUsage', tokens: 320, window: 300, source: 'setting' });
  assert.equal(m.overSavedLimit, true);
  assert.ok(m.gate());
  // 모양이 틀린 값은 버린다
  assert.deepEqual(UsageMeter.fromSaved({ contextTokens: -1, contextWindow: 300, contextSource: 'x' }).toSaved(), {});

  let found = 0;
  m.start(async () => ({ size: 5000, source: 'setting', modelSize: 0 }), (l) => (found = l.size));
  assert.equal(m.started, true);
  assert.equal(m.overSavedLimit, false, '시작한 뒤에는 저장해 둔 한도로 보지 않음');
  assert.equal(m.limit?.size, 0, '찾는 동안은 모름');
  await m.beforeRequest(); // 크기를 아는 대화는 한도를 찾을 때까지 기다린다
  assert.equal(found, 5000);
  assert.deepEqual(m.view(), { type: 'contextUsage', tokens: 320, window: 5000, source: 'setting' });
  assert.deepEqual(m.toSaved(), { contextTokens: 320, contextWindow: 5000, contextSource: 'setting' });
});

test('UsageMeter: 지금 한도를 못 찾으면 막지 않고, 저장에는 저장해 둔 한도를 남긴다', async () => {
  const m = UsageMeter.fromSaved({ contextTokens: 320, contextWindow: 300, contextSource: 'policy' });
  m.start(async () => {
    throw new Error('연결 안 됨');
  }, () => assert.fail('부르면 안 됨'));
  await m.beforeRequest();
  assert.deepEqual(m.toSaved(), { contextTokens: 320, contextWindow: 300, contextSource: 'policy' });
});

test('UsageMeter: 사용량 반영·정리·새 대화 권유·한도에 닿으면 요청 전에 막음', async () => {
  const m = new UsageMeter();
  m.start(async () => ({ size: 1000, source: 'policy', modelSize: 2000 }), () => undefined);
  await m.beforeRequest();
  assert.equal(m.record({ prompt_tokens: 500, completion_tokens: 100 }), true);
  assert.equal(m.tokens, 600);
  assert.equal(m.record(undefined), false);
  // 기준 40000·60000은 한도(1000) 안으로 600·800이 된다
  assert.equal(m.trimAt(40000, 60000), 0, '입력 500 < 600');
  m.record({ prompt_tokens: 850, completion_tokens: 100 });
  assert.equal(m.trimAt(40000, 60000), 600);
  assert.equal(m.takeNewChatSuggestion(40000, 60000), 800);
  assert.equal(m.takeNewChatSuggestion(40000, 60000), 0, '한 번만');
  m.record({ prompt_tokens: 990, completion_tokens: 20 });
  await assert.rejects(m.beforeRequest(), /세션 한도\(1,000토큰\)/);
  m.rewound();
  assert.equal(m.view(), undefined, '되돌리면 다음 응답 전까지 보이지 않음');
  await m.beforeRequest();
});

import { afterCheckout, checkoutOutcome, checkoutWatch, decideCreate, decideEdit, EDIT_MODES, saveAfterApply, stacksAsSuggestion } from '../src/core/policy/edit';

test('작업 모드 결정 표: 있는 파일을 고치기 전', () => {
  // [모드, 쓰기 가능, 제안으로만 받기] → 할 일
  const table: Array<[(typeof EDIT_MODES)[number], boolean, boolean, string]> = [
    ['suggest', true, false, 'suggest'],
    ['suggest', false, false, 'suggest'],
    ['suggest', false, true, 'suggest'],
    ['review', true, false, 'apply'],
    ['review', true, true, 'apply'],
    ['review', false, false, 'checkout'],
    ['review', false, true, 'pending'],
    ['auto', true, false, 'apply'],
    ['auto', false, false, 'checkout'],
    ['auto', false, true, 'pending'],
  ];
  for (const [mode, writable, suggestOnly, want] of table) {
    assert.equal(decideEdit({ mode, writable, suggestOnly }), want, `${mode}/${writable}/${suggestOnly}`);
  }
});

test('작업 모드 결정 표: 체크아웃을 기다린 뒤·새 파일·저장', () => {
  assert.equal(afterCheckout('suggest', true), 'suggest', "기다리는 동안 '제안만'으로 바꾸면 체크아웃했어도 제안");
  assert.equal(afterCheckout('review', true), 'apply');
  assert.equal(afterCheckout('review', false), 'pending');
  assert.equal(afterCheckout('auto', false), 'pending');
  assert.deepEqual(EDIT_MODES.map(decideCreate), ['suggest', 'create', 'create']);
  assert.deepEqual(EDIT_MODES.map(saveAfterApply), [false, false, true]);
  assert.equal(stacksAsSuggestion(true, 'review'), true, "'제안만'으로 쌓은 제안에 이으면 그대로 제안");
  assert.equal(stacksAsSuggestion(undefined, 'suggest'), true);
  assert.equal(stacksAsSuggestion(false, 'auto'), false);
});

test('작업 모드 결정 표: 체크아웃 기다리기', () => {
  // [시작 모드, 지금 모드, 모두 쓰기 가능] → 끝낼지
  assert.equal(checkoutWatch('auto', 'auto', true), 'detected');
  assert.equal(checkoutWatch('auto', 'auto', false), undefined);
  assert.equal(checkoutWatch('auto', 'review', true), 'detected', '자동으로 시작했으면 검토로 바꿔도 계속 알아챔');
  assert.equal(checkoutWatch('review', 'review', true), undefined, '검토 모드는 버튼을 기다림');
  assert.equal(checkoutWatch('review', 'auto', true), 'detected', '기다리는 중에 자동으로 바꾸면 알아채기 시작');
  assert.equal(checkoutWatch('review', 'suggest', false), 'suggest');
  assert.equal(checkoutWatch('auto', 'suggest', true), 'suggest');
  assert.equal(checkoutOutcome('continue', 'review'), 'retry');
  assert.equal(checkoutOutcome('detected', 'auto'), 'retry');
  assert.equal(checkoutOutcome('timeout', 'review'), 'suggestOnly');
  assert.equal(checkoutOutcome('suggest', 'review'), 'suggestOnly');
  assert.equal(checkoutOutcome('suggest', 'suggest'), 'stop', "'제안만'으로 바꿔서 끝나면 제안으로만 받기로 남기지 않음");
  assert.equal(checkoutOutcome('continue', 'suggest'), 'stop');
});
