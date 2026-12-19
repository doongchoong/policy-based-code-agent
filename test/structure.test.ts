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
