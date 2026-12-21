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

import { PANEL_SCRIPTS } from '../src/host/chat/panelPort';

test('패널 스크립트는 웹뷰·미리보기·규격 문서가 같은 순서로 싣는다', () => {
  const root = path.join(__dirname, '../..');
  assert.equal(PANEL_SCRIPTS.at(-1), 'chat.js');
  for (const f of PANEL_SCRIPTS) assert.ok(fs.existsSync(path.join(root, 'media', f)), f);
  const order = (text: string) => [...text.matchAll(/<script[^>]*src="(?:\.\.\/media\/)?([\w-]+\.js)"/g)].map((m) => m[1]);
  assert.deepEqual(order(fs.readFileSync(path.join(root, 'scripts/webview-panel.html'), 'utf8')), PANEL_SCRIPTS);
  assert.deepEqual(order(fs.readFileSync(path.join(root, 'docs/webview-protocol.md'), 'utf8')), PANEL_SCRIPTS);
});

import { execFileSync } from 'node:child_process';
import * as os from 'node:os';
import { SETTING_DEFAULTS, SETTING_KEYS, type SettingKey } from '../src/core/settings';

test('이클립스 플러그인: 화면 복사 스크립트가 같은 파일·같은 순서의 껍데기를 만들고, 플러그인 파일끼리 이름이 맞다', () => {
  const root = path.join(__dirname, '../..');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-media-'));
  try {
    execFileSync(process.execPath, [path.join(root, 'scripts/eclipse-media.mjs'), tmp], { stdio: 'pipe' });
    const html = fs.readFileSync(path.join(tmp, 'eclipse.html'), 'utf8');
    const order = [...html.matchAll(/<script[^>]*src="([\w-]+\.js)"/g)].map((m) => m[1]);
    assert.deepEqual(order, PANEL_SCRIPTS, 'VS Code 웹뷰와 같은 순서');
    assert.match(html, /script-src file:/);
    assert.doesNotMatch(html, /<script>|<script [^>]*>[^<]|style="/, '인라인 스크립트·style 속성 없음(unsafe-inline 불필요)');
    for (const f of [...PANEL_SCRIPTS, 'chat.css']) {
      assert.ok(fs.readFileSync(path.join(tmp, f)).equals(fs.readFileSync(path.join(root, 'media', f))), `${f}는 media/와 같아야 함`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const plugin = path.join(root, 'eclipse/io.github.doongchoong.codeagent');
  const read = (f: string) => fs.readFileSync(path.join(plugin, f), 'utf8');
  const manifest = read('META-INF/MANIFEST.MF');
  assert.match(manifest, /^Bundle-SymbolicName: io\.github\.doongchoong\.codeagent;singleton:=true$/m, '번들 이름 = 폴더 이름');
  assert.ok(manifest.split('\n').every((l) => Buffer.byteLength(l.replace(/\r$/, '')) <= 72), 'MANIFEST 한 줄은 72바이트까지');
  const xml = read('plugin.xml');
  const javaOf = (cls: string) => `src/${cls.replace(/\./g, '/')}.java`;
  // plugin.xml이 가리키는 클래스(뷰·설정 화면·명령 처리기)는 모두 있어야 한다.
  const classes = [...xml.matchAll(/(?:class|defaultHandler)="([\w.]+)"/g)].map((m) => m[1]);
  assert.ok(classes.length >= 4, classes.join(','));
  for (const c of classes) assert.ok(fs.existsSync(path.join(plugin, javaOf(c))), `${javaOf(c)}가 있어야 함`);
  const viewClass = xml.match(/<view\s[^>]*?class="([\w.]+)"/)?.[1] ?? '';
  const viewId = xml.match(/<view\s[^>]*?id="([\w.]+)"/)?.[1];
  assert.equal(read(javaOf(viewClass)).match(/ID = "([\w.]+)"/)?.[1], viewId, 'ChatView.ID = plugin.xml의 뷰 id');
  for (const ext of xml.matchAll(/<view id="([\w.]+)"/g)) assert.equal(ext[1], viewId, '퍼스펙티브에 넣는 뷰 id');
  assert.ok(xml.includes(`locationURI="toolbar:${viewId}"`), '새 대화 버튼은 채팅 뷰 도구 막대에');
  const pageId = xml.match(/<page\s[^>]*?id="([\w.]+)"/)?.[1];
  assert.equal(read('src/io/github/doongchoong/codeagent/SettingsPage.java').match(/ID = "([\w.]+)"/)?.[1], pageId, 'SettingsPage.ID = 설정 화면 id');
  const build = read('build.properties');
  assert.match(build, /bin\.includes[\s\S]*media\//, '빌드에 media/를 넣음');
  assert.match(build, /bin\.includes[\s\S]*node\//, '빌드에 node/(사이드카)를 넣음');
});

test('이클립스 플러그인: 사이드카 복사 스크립트가 core·host·sidecar만 넣고, 설정 목록이 core와 같다', () => {
  const root = path.join(__dirname, '../..');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-node-'));
  try {
    execFileSync(process.execPath, [path.join(root, 'scripts/eclipse-node.mjs'), tmp], { stdio: 'pipe' });
    assert.deepEqual(fs.readdirSync(tmp).sort(), ['core', 'host', 'package.json', 'settings.json', 'sidecar']);
    assert.ok(fs.existsSync(path.join(tmp, 'sidecar/main.js')));
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, 'package.json'), 'utf8')).type, 'commonjs');
    const settings = JSON.parse(fs.readFileSync(path.join(tmp, 'settings.json'), 'utf8')).settings as Array<{ key: string; type: string; default: string }>;
    assert.deepEqual(settings.map((s) => s.key).sort(), [...SETTING_KEYS].sort(), 'VS Code 설정 정의 = core 설정 키');
    for (const s of settings) {
      const d = SETTING_DEFAULTS[s.key as SettingKey];
      assert.equal(s.default, Array.isArray(d) ? d.join('\n') : String(d), `${s.key} 기본값`);
      assert.equal(s.type, Array.isArray(d) ? 'array' : typeof d, `${s.key} 종류`);
    }
    // 복사본에는 VS Code 쪽 코드가 없다(사이드카는 vscode 모듈 없이 돈다).
    const js = (fs.readdirSync(tmp, { recursive: true }) as string[]).filter((f) => f.endsWith('.js'));
    assert.ok(js.length > 30, String(js.length));
    for (const f of js) assert.doesNotMatch(fs.readFileSync(path.join(tmp, f), 'utf8'), /require\("vscode"\)/, f);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('사이드카 규격: 사이드카가 보내는 요청·알림과 이클립스가 받는 것이 서로 맞다', () => {
  const root = path.join(__dirname, '../..');
  const ts = ['src/sidecar/remoteIde.ts', 'src/sidecar/main.ts'].map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
  const java = fs.readFileSync(path.join(root, 'eclipse/io.github.doongchoong.codeagent/src/io/github/doongchoong/codeagent/Sidecar.java'), 'utf8');
  const javaAll = fs
    .readdirSync(path.join(root, 'eclipse/io.github.doongchoong.codeagent/src/io/github/doongchoong/codeagent'))
    .map((f) => fs.readFileSync(path.join(root, 'eclipse/io.github.doongchoong.codeagent/src/io/github/doongchoong/codeagent', f), 'utf8'))
    .join('\n');
  const names = (src: string, re: RegExp) => [...new Set([...src.matchAll(re)].map((m) => m[1]))].sort();
  // 사이드카 → 이클립스
  // ok('doc/save', …)는 {ok}로 답하는 요청을 보내는 도우미다.
  const tsRequests = names(ts, /(?:peer\.request(?:<[^>]*>)?|\bok)\('([\w/]+)'/g);
  const tsNotifies = names(ts, /peer\.notify\('([\w/]+)'/g);
  assert.deepEqual(names(java, /\.onRequest\("([\w/]+)"/g), tsRequests, '사이드카가 묻는 요청 = 이클립스 처리기');
  assert.deepEqual(names(java, /\.onNotification\("([\w/]+)"/g), tsNotifies, '사이드카 알림 = 이클립스가 듣는 알림');
  // 이클립스 → 사이드카
  const tsHandles = names(ts, /\.on(?:Request|Notification)\('([\w/]+)'/g);
  const javaSends = names(javaAll, /\b(?:rpc|r)\.(?:notify|request)\("([\w/]+)"/g);
  assert.deepEqual(javaSends, tsHandles.filter((m) => javaSends.includes(m)), '이클립스가 보내는 것은 모두 사이드카가 받음');
  for (const m of ['initialize', 'panel/message', 'editor/changed', 'settings/changed', 'doc/state', 'shutdown']) assert.ok(javaSends.includes(m), m);
  // 규격 문서에 모두 적혀 있다.
  const doc = fs.readFileSync(path.join(root, 'docs/sidecar-protocol.md'), 'utf8');
  for (const m of new Set([...tsRequests, ...tsNotifies, ...tsHandles])) assert.ok(doc.includes(`\`${m}\``), `docs/sidecar-protocol.md에 ${m}`);
});

test('이클립스 플러그인: 4.19에서도 돌도록, 그 뒤에 생긴 API는 감싼 클래스 안에서만 쓴다', () => {
  const dir = path.join(__dirname, '../../eclipse/io.github.doongchoong.codeagent/src/io/github/doongchoong/codeagent');
  const files = new Map(fs.readdirSync(dir).map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
  // 이름 → 그 이름을 써도 되는 파일(LinkageError를 잡는 곳)
  const newer: Record<string, string> = {
    IMultiTextSelection: 'MultiSelection.java', // 4.22
    NotificationPopup: 'Notifications.java', // 4.22 무렵
  };
  for (const [api, home] of Object.entries(newer)) {
    for (const [f, src] of files) if (f !== home) assert.ok(!src.includes(api), `${f}에서 ${api}를 직접 쓰지 않는다(${home}를 거친다)`);
  }
  // IPartListener2의 기본 메서드는 최근 버전에만 있다. 구현하는 클래스는 메서드 8개를 모두 둔다.
  const partMethods = ['partActivated', 'partBroughtToTop', 'partClosed', 'partDeactivated', 'partOpened', 'partHidden', 'partVisible', 'partInputChanged'];
  for (const [f, src] of files) {
    if (!/implements[^{]*\bIPartListener2\b/.test(src)) continue;
    for (const m of partMethods) assert.ok(new RegExp(`public void ${m}\\(`).test(src), `${f}: ${m}`);
  }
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

import {
  afterCheckout,
  applyFileOpNow,
  checkoutOutcome,
  checkoutWatch,
  decideCreate,
  decideEdit,
  EDIT_MODES,
  saveAfterApply,
  stacksAsSuggestion,
} from '../src/core/policy/edit';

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
  assert.deepEqual(EDIT_MODES.map(applyFileOpNow), [false, false, true], '삭제·이름 바꾸기는 자동 모드만 바로 적용');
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

test('구조 규칙: 채팅 호스트(host)는 IDE를 모른다(IDE 기능은 host/ide.ts의 인터페이스로만 쓴다)', () => {
  for (const f of tsFiles('src/host')) {
    assert.ok(!importsOf(f).some((i) => i === 'vscode' || i.includes('/vsc/') || i.includes('/sidecar/')), f);
  }
});

test('구조 규칙: 패널 기능(host/chat)은 조립하는 곳(chatHost)을 모르고, 기능끼리는 타입으로만 안다', () => {
  for (const f of tsFiles('src/host/chat')) {
    const src = nodeFs.readFileSync(f, 'utf8');
    assert.doesNotMatch(src, /from '\.\.\/chatHost'/, f);
    // 다른 기능의 클래스를 직접 만들지 않는다(만들고 잇는 것은 chatView만). state·panelPort·modelRequest 같은 공용 조각은 예외.
    for (const m of src.matchAll(/^import \{([^}]+)\} from '\.\/(\w+)'/gm)) {
      if (['state', 'panelPort', 'modelRequest', 'panelSettings'].includes(m[2])) continue;
      assert.ok(m[1].split(',').every((n) => n.trim().startsWith('type ')), `${nodePath.basename(f)}가 ${m[2]}를 값으로 가져옴`);
    }
  }
});
