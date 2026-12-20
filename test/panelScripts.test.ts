import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import * as vm from 'node:vm';
import { PANEL_SCRIPTS } from '../src/host/chat/panelPort';

// 패널 스크립트(media/*.js)를 실제 순서대로 가짜 DOM에 실어, 끝까지 실행되고 메시지를 받아도 오류가 없는지 본다.
// 화면 모양은 보지 않는다(그건 미리보기 scripts/webview-preview.html로 본다). 여기서 잡는 것은
// 스크립트를 나누거나 고치다가 생기는 "없는 이름 참조"(ReferenceError)와 싣는 순서 실수다.

const root = path.join(__dirname, '..', '..');


/** 무엇을 읽든 부르든 같은 것을 돌려주는 가짜 노드. 반복하면 비어 있고, 글자로 바꾸면 빈 글이다. */
function anything(): unknown {
  const target = function () {};
  return new Proxy(target, {
    get(_t, key) {
      if (key === Symbol.toPrimitive) return () => '';
      if (key === Symbol.iterator) return function* () {};
      if (key === 'then') return undefined;
      if (key === 'length' || key === 'childElementCount' || key === 'scrollHeight' || key === 'scrollTop' || key === 'clientHeight') return 0;
      return anything();
    },
    set: () => true,
    apply: () => anything(),
    construct: () => anything() as object,
    has: () => true,
  });
}

function loadPanel(): { receive: (m: unknown) => void; posted: unknown[]; errors: unknown[][] } {
  const posted: unknown[] = [];
  const errors: unknown[][] = [];
  const doc = anything();
  const sandbox: Record<string, unknown> = {
    document: doc,
    navigator: anything(),
    console: { log: () => undefined, warn: () => undefined, error: (...a: unknown[]) => errors.push(a) },
    acquireVsCodeApi: () => ({ postMessage: (m: unknown) => posted.push(m) }),
    addEventListener: () => undefined,
    requestAnimationFrame: (f: () => void) => setTimeout(f, 0),
    setTimeout,
    clearTimeout,
    Node: function Node() {},
    HTMLElement: function HTMLElement() {},
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  const ctx = vm.createContext(sandbox);
  for (const f of PANEL_SCRIPTS) {
    vm.runInContext(fs.readFileSync(path.join(root, 'media', f), 'utf8'), ctx, { filename: `media/${f}`, timeout: 5000 });
  }
  const api = sandbox.codeAgent as { receive: (m: unknown) => void } | undefined;
  assert.ok(api, 'chat.js가 끝까지 실행되어 codeAgent.receive를 만들어야 함');
  return { receive: api.receive, posted, errors };
}

test('패널 스크립트는 정해진 순서로 실리면 끝까지 실행되고, 준비되면 호스트에 ready를 보낸다', () => {
  const { posted, errors } = loadPanel();
  assert.deepEqual(errors, []);
  assert.equal(JSON.stringify(posted.at(-1)), '{"type":"ready"}');
});

test('패널은 호스트 메시지(수정 카드·실행 기록·변경 세트 등)를 받아도 오류를 내지 않는다', async () => {
  const { receive, errors } = loadPanel();
  const diff = {
    path: 'src/a.ts',
    added: 1,
    removed: 1,
    truncated: false,
    hunks: [{ a: 1, b: 1, lines: [{ k: '-', s: 'const a = 1;', a: 1, m: [10, 11] }, { k: '+', s: 'const a = 2;', b: 1, m: [10, 11] }] }],
  };
  const messages = [
    { type: 'agent', name: '에이전트', avatar: 'glasses' },
    { type: 'status', model: 'm', source: 'local', toolLabels: {} },
    { type: 'session', id: 'S1', title: '제목' },
    { type: 'editMode', mode: 'review', chosen: 'review' },
    { type: 'contextUsage', tokens: 1234, window: 10000, source: 'model' },
    { type: 'busy', busy: true },
    { type: 'user', text: '고쳐줘', turn: 0, context: { path: 'src/a.ts', line: 3 }, attachments: ['b.ts', { path: 'c.ts', from: 3, to: 9 }, { path: 4 }, null] },
    { type: 'attach', items: [{ path: 'src/a.ts', from: 12, to: 30 }, 'b.ts', { path: 'x', from: 0 }, 7] },
    { type: 'assistantStart' },
    { type: 'delta', text: '## 바꿈\n`src/a.ts:1`을 고칩니다.' },
    { type: 'toolStart', id: 't1', name: 'edit_file', args: '{"path":"src/a.ts"}' },
    { type: 'toolEnd', id: 't1', result: '고쳤습니다', isError: false, diff },
    { type: 'checkout', id: 'c1', paths: ['src/b.ts'], retry: false, watching: false },
    { type: 'checkoutResolved', id: 'c1', answer: 'continue' },
    { type: 'toolStart', id: 't2', name: 'run_task', args: '{"name":"test"}' },
    { type: 'runConfirm', id: 'run-1', title: '작업 test', command: 'mvn -q test', reason: '자동 모드라 실행마다 확인합니다.' },
    { type: 'runConfirmResolved', id: 'run-1', answer: 'run' },
    { type: 'runConfirm', id: 'run-2', title: '명령', command: 'ctest -R calc', cwd: 'build', reason: '모델이 쓴 명령' },
    { type: 'runConfirm', id: 'run-4', title: '작업 test', command: 'mvn -q test', reason: '저장하지 않은 파일이 있습니다.', save: ['src/A.java', 7] },
    { type: 'runConfirmResolved', id: 'run-4', answer: 'run' },
    { type: 'toolEnd', id: 't2', result: '{"status":"passed"}', isError: false },
    { type: 'changes', items: [{ rel: 'src/a.ts', status: 'applied', isNew: false, kind: 'edit', saved: false }, { rel: 'old.ts', status: 'pending', isNew: false, kind: 'rename', to: 'new.ts' }] },
    { type: 'assistantEnd', usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } },
    { type: 'todos', items: [{ text: '하나', status: 'done' }] },
    { type: 'notice', text: '알림' },
    { type: 'error', text: '오류', action: 'newChat' },
    { type: 'turnEnd', ms: 1200 },
    { type: 'busy', busy: false },
    { type: 'runLog', id: 'S1', title: '제목', events: [] },
    { type: 'runEvent', id: 'S1', event: { k: 'turn', turn: 1, t: 0, text: '질문', sent: '질문' } },
    { type: 'runLogRequest', id: 'S1', n: 1, messages: [{ role: 'user', content: '질문' }], fresh: [true], tools: [] },
    { type: 'sessionList', items: [{ id: 'S1', title: '제목', updatedAt: 0, turns: 1 }], current: 'S1', enabled: true, keep: { maxCount: 50, maxDays: 30 } },
    {
      type: 'sessionOpened',
      id: 'S1',
      title: '제목',
      transcript: [{ type: 'user', text: '다시', turn: 0 }, { type: 'runConfirm', id: 'run-3', title: '작업 test', command: 'mvn test', reason: '' }],
      past: true,
    },
    { type: 'cleared' },
  ];
  for (const m of messages) receive(m);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(errors, []);
});
