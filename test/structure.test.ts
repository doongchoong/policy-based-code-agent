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

/** 패널 스크립트 목록(src/vsc/chat/panelPort.ts의 PANEL_SCRIPTS). 그 파일은 vscode를 가져와 여기서 실행할 수 없어 글로 읽는다. */
const PANEL_SCRIPTS: string[] = JSON.parse(
  (fs.readFileSync(path.join(__dirname, '../..', 'src/vsc/chat/panelPort.ts'), 'utf8').match(/PANEL_SCRIPTS = (\[[^\]]+\])/)?.[1] ?? '[]').replace(/'/g, '"'),
);

test('패널 스크립트는 웹뷰·미리보기·규격 문서가 같은 순서로 싣는다', () => {
  const root = path.join(__dirname, '../..');
  assert.equal(PANEL_SCRIPTS.at(-1), 'chat.js');
  for (const f of PANEL_SCRIPTS) assert.ok(fs.existsSync(path.join(root, 'media', f)), f);
  const order = (text: string) => [...text.matchAll(/<script[^>]*src="(?:\.\.\/media\/)?([\w-]+\.js)"/g)].map((m) => m[1]);
  assert.deepEqual(order(fs.readFileSync(path.join(root, 'scripts/webview-panel.html'), 'utf8')), PANEL_SCRIPTS);
  assert.deepEqual(order(fs.readFileSync(path.join(root, 'docs/webview-protocol.md'), 'utf8')), PANEL_SCRIPTS);
});

test('패널이 보내는 메시지는 모두 규격 문서의 "화면 → 호스트" 표에 있다', () => {
  const root = path.join(__dirname, '../..');
  const documented = new Set(panelToHostTypes(root));
  const js = PANEL_SCRIPTS.map((f) => fs.readFileSync(path.join(root, 'media', f), 'utf8')).join('\n');
  const sent = [...js.matchAll(/host\.post\(\{ type: '([a-zA-Z]+)'/g)].map((m) => m[1]);
  assert.ok(sent.includes('runLogRequest') && sent.includes('copy'), '나눈 스크립트(run-log.js·panel-kit.js)도 읽어야 함');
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

import * as CM from '../src/core/policy/changeMachine';

test('변경 항목 상태 기계: 에이전트의 반영·제안·이어 쌓기', () => {
  const disk = () => Buffer.from('disk');
  const a = CM.agentApplied<string>(undefined, { rel: 'a', uri: 'u', before: 'one', isNew: false, dirtyBefore: true });
  assert.deepEqual([a.status, a.original, a.dirtyAtStart, a.savedSinceEdit], ['applied', 'one', true, false]);
  const saved = CM.savedEdit(a);
  assert.equal(saved.savedSinceEdit, true);
  assert.equal(CM.savedEdit(saved), saved, '이미 저장했으면 같은 값');
  const again = CM.agentApplied(saved, { rel: 'a', uri: 'u', before: 'two', isNew: false, dirtyBefore: false });
  assert.deepEqual([again.original, again.dirtyAtStart, again.savedSinceEdit], ['one', true, false], '다시 고치면 처음 원본·처음 상태 유지, 저장 전으로');
  assert.notEqual(again, saved, '항목은 바꾸지 않고 새 값');
  assert.equal(saved.savedSinceEdit, true);

  // 반영한 수정 위에 '제안만' 제안 → prev로 남김, 이어 쌓으면 원본·디스크 기준 유지, '제안만' 표시는 남는다
  const p1 = CM.agentProposed(again, { rel: 'a', uri: 'u', original: 'ONE', proposed: 'ONE!', isNew: false, suggested: true, disk });
  assert.deepEqual([p1.status, p1.reason, p1.prev, p1.diskSnapshot?.toString()], ['pending', 'mode', again, 'disk']);
  const p2 = CM.agentProposed(p1, { rel: 'a', uri: 'u', original: 'x', proposed: 'ONE!!', isNew: false, suggested: false, disk: () => assert.fail() });
  assert.deepEqual([p2.original, p2.proposed, p2.reason, p2.prev], ['ONE', 'ONE!!', 'mode', again]);
  assert.equal(CM.isModeSuggestion(p2), true);
  // 체크아웃 대기 제안에 '제안만'으로 이어 쌓으면 '제안만'이 된다
  const c1 = CM.agentProposed<string>(undefined, { rel: 'b', uri: 'u', original: 'o', proposed: 'p', isNew: false, suggested: false, disk });
  assert.equal(c1.reason, 'checkout');
  assert.equal(CM.agentProposed(c1, { rel: 'b', uri: 'u', original: 'o', proposed: 'q', isNew: false, suggested: true, disk }).reason, 'mode');
});

test('변경 항목 상태 기계: 적용·충돌·버리기·끝내기', () => {
  const disk = () => undefined;
  const applied = CM.agentApplied<string>(undefined, { rel: 'a', uri: 'u', before: 'one', isNew: true, dirtyBefore: false });
  const prop = CM.agentProposed(applied, { rel: 'a', uri: 'u', original: 'ONE', proposed: 'ONE!', isNew: false, suggested: true, disk });
  // 적용하면 앞서 반영한 기록과 합친다(처음 원본·새 파일 여부·처음 저장 상태)
  const merged = CM.developerApplied(prop, true);
  assert.deepEqual([merged.status, merged.original, merged.isNew, merged.dirtyAtStart, 'prev' in merged], ['applied', 'one', true, false, false]);
  // 합칠 것이 없으면 제안의 원본, 지금 저장 상태
  const lone = CM.agentProposed<string>(undefined, { rel: 'b', uri: 'u', original: 'o', proposed: 'p', isNew: false, suggested: false, disk });
  assert.deepEqual([CM.developerApplied(lone, true).original, CM.developerApplied(lone, true).dirtyAtStart], ['o', true]);
  // 버리면 덮어 둔 기록이 남고, 없으면 항목이 없어진다
  assert.equal(CM.discarded(prop), applied);
  assert.equal(CM.discarded(lone), undefined);
  // 충돌은 상태만 바뀐다
  const conflict = CM.conflicted(lone);
  assert.deepEqual([conflict.status, conflict.proposed, conflict.reason], ['conflict', 'p', 'checkout']);
  assert.equal(CM.isUnresolved(conflict), true);
  // 삭제 제안은 반영 기록을 prev로, 끝내면 prev·디스크 기준을 지운다
  const del = CM.agentProposedOp(applied, { rel: 'a', uri: 'u', kind: 'delete', current: 'one', disk: Buffer.from('x') });
  assert.deepEqual([del.status, del.proposed, del.prev], ['pending', '', applied]);
  const done = CM.settled(del);
  assert.deepEqual([done.status, 'prev' in done, 'diskSnapshot' in done], ['applied', false, false]);
  const ren = CM.agentProposedOp<string>(undefined, { rel: 'r', uri: 'u', kind: 'rename', current: 'txt', to: 'r2', toUri: 'u2', disk: undefined });
  assert.deepEqual([ren.proposed, ren.to, ren.toUri], ['txt', 'r2', 'u2']);
});

test('변경 항목 상태 기계: 저장 상태·자동 저장·화면 모양·되돌리기 건너뛰기', () => {
  const a = CM.agentApplied<string>(undefined, { rel: 'a', uri: 'u', before: 'one', isNew: false, dirtyBefore: false });
  assert.equal(CM.saveStateOf(a, true), 'dirty');
  assert.equal(CM.saveStateOf(a, false), 'discarded');
  assert.equal(CM.saveStateOf(CM.savedEdit(a), false), 'saved');
  assert.equal(CM.mayAutoSave(a, false, false), true, '저장 안 된 변경이 없으면 저장해도 됨');
  assert.equal(CM.mayAutoSave(a, true, true), true, '에이전트가 쓴 그대로면 됨');
  assert.equal(CM.mayAutoSave(a, true, false), false, '개발자가 고쳤으면 안 됨');
  assert.equal(CM.mayAutoSave({ ...a, dirtyAtStart: true }, true, true), false, '처음부터 개발자 변경이 있던 파일은 안 됨');
  assert.equal(CM.mayAutoSave(undefined, true, true), false);
  assert.deepEqual(CM.viewOf(a, 'discarded'), { rel: 'a', status: 'applied', isNew: false, kind: 'edit', saved: false, discarded: true });
  const s = CM.agentProposed<string>(undefined, { rel: 's', uri: 'u', original: 'o', proposed: 'p', isNew: true, suggested: true, disk: () => undefined });
  assert.deepEqual(CM.viewOf(s, undefined), { rel: 's', status: 'pending', isNew: true, kind: 'edit', suggested: true });
  const del = CM.settled(CM.agentProposedOp<string>(undefined, { rel: 'd', uri: 'u', kind: 'delete', current: 'x', disk: undefined }));
  assert.match(CM.rewindSkip(del, undefined, false) ?? '', /이미 적용한 삭제/);
  assert.match(CM.rewindSkip(a, s, false) ?? '', /이미 적용한 제안/, '제안이던 것을 개발자가 적용했으면 건너뜀');
  assert.equal(CM.rewindSkip(a, s, true), undefined, '에이전트가 바로 고친 기록이 있으면 되돌림');
  assert.equal(CM.rewindSkip(a, a, false), undefined);
  assert.equal(CM.rewindSkip(undefined, undefined, false), undefined);
});

import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';

/** 저장소 기준 폴더 아래 .ts 파일(하위 폴더 포함) */
function tsFiles(dir: string): string[] {
  const root = nodePath.join(__dirname, '..', '..', dir);
  return nodeFs.readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts')).map((f) => nodePath.join(root, f));
}
const importsOf = (file: string) => [...nodeFs.readFileSync(file, 'utf8').matchAll(/from '([^']+)'/g)].map((m) => m[1]);

test('구조 규칙: core는 IDE에 의존하지 않는다(이클립스 등 다른 IDE도 같은 core를 쓴다)', () => {
  for (const f of tsFiles('src/core')) {
    assert.ok(!importsOf(f).some((i) => i === 'vscode' || i.includes('/vsc/')), f);
  }
});

test('구조 규칙: 판단(core/policy)은 실행하지 않는다(파일·네트워크·프로세스를 쓰지 않는 순수 함수)', () => {
  for (const f of tsFiles('src/core/policy')) {
    assert.ok(!importsOf(f).some((i) => i.startsWith('node:') || i === 'fs' || i === 'child_process'), f);
  }
});

test('구조 규칙: 패널 기능(vsc/chat)은 조립하는 곳(chatView)을 모르고, 기능끼리는 타입으로만 안다', () => {
  for (const f of tsFiles('src/vsc/chat')) {
    const src = nodeFs.readFileSync(f, 'utf8');
    assert.doesNotMatch(src, /from '\.\.\/chatView'/, f);
    // 다른 기능의 클래스를 직접 만들지 않는다(만들고 잇는 것은 chatView만). state·panelPort·modelRequest 같은 공용 조각은 예외.
    for (const m of src.matchAll(/^import \{([^}]+)\} from '\.\/(\w+)'/gm)) {
      if (['state', 'panelPort', 'modelRequest', 'panelSettings'].includes(m[2])) continue;
      assert.ok(m[1].split(',').every((n) => n.trim().startsWith('type ')), `${nodePath.basename(f)}가 ${m[2]}를 값으로 가져옴`);
    }
  }
});
