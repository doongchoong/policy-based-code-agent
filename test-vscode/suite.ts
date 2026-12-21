// 실제 VS Code(Extension Host) 안에서 도는 통합 테스트. scripts/run-vscode-tests.mjs가 실행한다.
// 각본대로 tool_calls를 돌려주는 모의 LLM 서버를 띄우고, 확장의 send()를 직접 호출한다.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { panelToHostTypes, serverSpecToolNames } from '../test/protocolDoc';
import * as vscode from 'vscode';
import type { ChangeSet } from '../src/host/changeSet';
import type { ChatHost } from '../src/host/chatHost';

type Step =
  | { text?: string; chunks?: string[]; calls?: Array<[string, unknown]>; usage?: Record<string, number> }
  | { status: number; headers?: Record<string, string>; body?: unknown };

interface Api {
  provider: ChatHost;
  changes: ChangeSet;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

export async function run(): Promise<void> {
  const ext = vscode.extensions.getExtension('doongchoong.policy-based-code-agent');
  assert.ok(ext, '확장을 찾지 못했습니다');
  const api = (await ext.activate()) as Api;
  const root = vscode.workspace.workspaceFolders![0].uri.fsPath;
  const p = (rel: string) => path.join(root, rel);
  const docText = async (rel: string) => (await vscode.workspace.openTextDocument(p(rel))).getText();

  // ---- 각본 LLM 서버 ----
  const queue: Step[] = [];
  const requests: Json[] = [];
  const headersSeen: http.IncomingHttpHeaders[] = [];
  const mcpSeen: Json[] = [];
  let configHits = 0;
  /** 원격 설정에 더 실어 보낼 값(할 수 있는 일 목록 등) */
  let configExtra: Json = {};
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const json = (obj: unknown) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(obj));
      if (req.url === '/config') {
        configHits++;
        return json({ model: 'test-model', checkoutTimeoutSec: 2, harnessVersion: 'it-1', ...configExtra });
      }
      if (req.url === '/skills') return json({ version: 'sk-3', skills: [{ name: 'svc-io', description: '서비스 IO를 찾을 때 읽는다' }] });
      if (req.url === '/skills/svc-io') return res.writeHead(200, { 'Content-Type': 'text/markdown' }).end('스킬 본문');
      if (req.url === '/mcp') {
        const msg = JSON.parse(body);
        mcpSeen.push({ method: msg.method, headers: req.headers, params: msg.params });
        if (msg.method === 'tools/list') {
          return json({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              tools: [
                { name: 'io_find', title: 'IO 찾기', description: '서비스 검색', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
                { name: 'grep', description: '로컬 툴과 이름이 겹쳐 빠져야 함' },
              ],
            },
          });
        }
        return json({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `찾음: ${msg.params.arguments.q}` }] } });
      }
      if (req.url !== '/v1/chat/completions') {
        res.writeHead(404).end();
        return;
      }
      requests.push(JSON.parse(body));
      headersSeen.push(req.headers);
      // 서버 규격 6장의 프록시 검사: 할 수 있는 일 목록이 있으면 tools와 지난 tool_calls의 이름을 본다.
      const allowed: unknown = configExtra.allowedTools;
      if (Array.isArray(allowed)) {
        const r = requests.at(-1);
        const names: string[] = [
          ...(r.tools ?? []).map((t: Json) => t.function.name),
          ...(r.messages ?? []).flatMap((m: Json) => (m.tool_calls ?? []).map((c: Json) => c.function.name)),
        ];
        const bad = names.filter((n) => !allowed.includes(n));
        if (bad.length) {
          res
            .writeHead(403, { 'Content-Type': 'application/json' })
            .end(JSON.stringify({ error: { type: 'policy', code: 'tool_not_allowed', message: `허용되지 않은 툴입니다: ${bad.join(', ')}` } }));
          return;
        }
      }
      const step = queue.shift();
      if (!step) {
        res.writeHead(500).end('각본이 끝났습니다');
        return;
      }
      if ('status' in step) {
        if (step.body !== undefined) {
          res.writeHead(step.status, { 'Content-Type': 'application/json', ...step.headers }).end(JSON.stringify(step.body));
        } else {
          res.writeHead(step.status, step.headers).end('error');
        }
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'x-ratelimit-remaining-requests': '42' });
      for (const piece of step.chunks ?? (step.text ? [step.text] : [])) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
      }
      (step.calls ?? []).forEach(([name, args], i) => {
        const delta = { tool_calls: [{ index: i, id: `call_${requests.length}_${i}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
        res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
      });
      res.write(`data: ${JSON.stringify({ choices: [], usage: step.usage ?? { total_tokens: 10 } })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // 기본값(빈 llmUrl)에서는 그 설정을 여는 버튼과 함께 거절해야 한다.
  const firstPosts: Json[] = [];
  const firstSub = api.provider.onDidPost((m) => firstPosts.push(m));
  await api.provider.send('설정 없이 보내기');
  firstSub.dispose();
  const emptyUrlError = firstPosts.find((m) => m.type === 'error');
  const emptyUrlOk =
    /codeAgent\.llmUrl/.test(emptyUrlError?.text ?? '') &&
    emptyUrlError?.action === 'openSettings' &&
    emptyUrlError?.query === 'codeAgent.llmUrl' &&
    requests.length === 0;

  const settingsG = vscode.workspace.getConfiguration('codeAgent');
  await settingsG.update('llmUrl', url, vscode.ConfigurationTarget.Global);
  await settingsG.update('configUrl', `${url}/config`, vscode.ConfigurationTarget.Global);

  /** 마지막 요청에서, 마지막 user 메시지 뒤의 tool 결과들 */
  const toolResults = (): string[] => {
    const msgs: Json[] = requests.at(-1).messages;
    const lastUser = msgs.map((m) => m.role).lastIndexOf('user');
    return msgs.slice(lastUser + 1).filter((m) => m.role === 'tool').map((m) => m.content);
  };

  const posted: Json[] = [];
  api.provider.onDidPost((m) => posted.push(m));
  const send = async (text: string) => {
    posted.length = 0;
    await api.provider.send(text);
    const errors = posted.filter((m) => m.type === 'error');
    assert.equal(errors.length, 0, `패널 오류: ${errors.map((e) => e.text).join(' / ')}`);
  };

  const lines: string[] = [];
  let failed = 0;
  const test = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
      lines.push(`  ✔ ${name}`);
    } catch (e) {
      failed++;
      lines.push(`  ✘ ${name}\n${e instanceof Error ? e.stack : String(e)}`);
    }
  };

  await test('LLM API 주소가 비어 있으면 요청하지 않고 그 설정을 여는 버튼을 보여 준다', async () => {
    assert.ok(emptyUrlOk, `오류 메시지: ${JSON.stringify(emptyUrlError)}`);
  });

  await test('쓰기 가능한 파일은 저장 전 상태로 바로 고치고, /config와 AGENTS.md를 쓴다', async () => {
    queue.push({ calls: [['edit_file', { path: 'writable.txt', old_string: 'hello', new_string: 'hi' }]] }, { text: '끝' });
    await send('writable.txt 고쳐줘');
    assert.match(toolResults()[0], /편집했습니다/);
    assert.equal(fs.readFileSync(p('writable.txt'), 'utf8'), 'hello world\n', '디스크는 그대로여야 함');
    const doc = await vscode.workspace.openTextDocument(p('writable.txt'));
    assert.equal(doc.getText(), 'hi world\n');
    assert.ok(doc.isDirty, '저장 전 상태여야 함');
    assert.equal(api.changes.get('writable.txt')?.status, 'applied');
    assert.equal(requests[0].model, 'test-model');
    assert.match(requests[0].messages[0].content, /프로젝트 지침 \(AGENTS\.md\)[\s\S]*테스트용 워크스페이스/);
    assert.deepEqual(
      requests[0].tools.map((t: Json) => t.function.name),
      [
        'read_file',
        'glob',
        'grep',
        'plan_edits',
        'edit_file',
        'write_file',
        'delete_file',
        'rename_file',
        'get_problems',
        'todo_write',
        'find_symbol',
        'file_outline',
        'go_to_definition',
        'find_references',
        'open_file',
        'explore',
      ],
    );
    // 서버 규격 문서의 툴 이름 표가 확장이 실제로 보내는 툴과 같아야 한다(load_skill은 스킬 API, run_task는 실행 권한이 있을 때만).
    assert.deepEqual(
      serverSpecToolNames(path.join(__dirname, '../..'))
        .filter((n) => n !== 'load_skill' && n !== 'run_task')
        .sort(),
      requests[0].tools.map((t: Json) => t.function.name).sort(),
    );
    assert.ok(posted.some((m) => m.type === 'rateLimit' && m.info.remainingRequests === '42'));
    // 화면에는 수정 내용(diff)을 따로 보내고, 모델에게는 보내지 않는다.
    const end = posted.find((m) => m.type === 'toolEnd');
    assert.equal(end.diff.path, 'writable.txt');
    assert.deepEqual([end.diff.added, end.diff.removed, end.diff.pending], [1, 1, undefined]);
    assert.deepEqual(
      end.diff.hunks[0].lines.map((l: Json) => `${l.k}${l.s}`),
      ['-hello world', '+hi world'],
    );
    assert.doesNotMatch(toolResults()[0], /hunks|hello world/);
  });

  await test('읽기 전용 파일은 체크아웃을 요청하고, 응답이 없으면 제안으로 쌓는다', async () => {
    fs.chmodSync(p('locked.txt'), 0o444);
    queue.push(
      { calls: [['edit_file', { path: 'locked.txt', old_string: 'beta', new_string: 'BETA' }], ['read_file', { path: 'locked.txt' }]] },
      { calls: [['edit_file', { path: 'locked.txt', old_string: 'alpha', new_string: 'ALPHA' }]] },
      { text: '끝' },
    );
    const asked: string[][] = [];
    const sub = api.provider.onDidRequestCheckout((e) => asked.push(e.paths));
    await send('locked.txt 고쳐줘');
    sub.dispose();
    assert.deepEqual(asked, [['locked.txt']], '한 번만 물어야 함');
    const [edit1, read, edit2] = toolResults();
    assert.match(edit1, /^\{"status":"pending_checkout","path":"locked.txt"\}/);
    assert.match(read, /체크아웃 대기 중인 제안[\s\S]*BETA/, 'read_file은 제안 내용을 돌려줘야 함');
    assert.match(edit2, /pending_checkout/);
    assert.equal(fs.readFileSync(p('locked.txt'), 'utf8'), 'alpha\nbeta\n', '파일은 그대로여야 함');
    assert.equal(api.changes.get('locked.txt')?.status, 'pending');
    assert.ok(posted.some((m) => m.type === 'checkoutResolved' && m.answer === 'timeout'));
    // 제안으로 쌓은 수정도 화면에 diff로 보인다. 두 번째 수정은 첫 제안에서 바뀐 것만 보인다.
    const diffs = posted.filter((m) => m.type === 'toolEnd' && m.diff).map((m) => m.diff);
    const changed = (d: Json) => d.hunks[0].lines.filter((l: Json) => l.k !== ' ').map((l: Json) => `${l.k}${l.s}`);
    assert.deepEqual(diffs.map((d) => d.pending), [true, true]);
    assert.deepEqual(changed(diffs[0]), ['-beta', '+BETA']);
    assert.deepEqual(changed(diffs[1]), ['-alpha', '+ALPHA']);
  });

  await test('체크아웃한 뒤 적용하면 반영하고, 그 전에는 거절한다', async () => {
    assert.match(await api.changes.apply('locked.txt'), /아직 읽기 전용/);
    fs.chmodSync(p('locked.txt'), 0o644);
    assert.match(await api.changes.apply('locked.txt'), /적용했습니다/);
    assert.equal(await docText('locked.txt'), 'ALPHA\nBETA\n');
    assert.equal(api.changes.get('locked.txt')?.status, 'applied');
  });

  await test('제안을 만든 뒤 파일이 바뀌면 충돌로 표시하고 적용하지 않는다', async () => {
    fs.chmodSync(p('conflict.txt'), 0o444);
    queue.push({ calls: [['edit_file', { path: 'conflict.txt', old_string: 'one', new_string: 'ONE' }]] }, { text: '끝' });
    const sub = api.provider.onDidRequestCheckout((e) => api.provider.answerCheckout(e.id, 'suggest'));
    await send('conflict.txt 고쳐줘');
    sub.dispose();
    fs.chmodSync(p('conflict.txt'), 0o644);
    fs.writeFileSync(p('conflict.txt'), 'one\nchanged by someone\n');
    await new Promise((r) => setTimeout(r, 300));
    assert.match(await api.changes.apply('conflict.txt'), /충돌/);
    assert.equal(api.changes.get('conflict.txt')?.status, 'conflict');
    assert.equal(fs.readFileSync(p('conflict.txt'), 'utf8'), 'one\nchanged by someone\n');
  });

  await test('plan_edits는 한 번에 체크아웃을 요청하고, 아직 읽기 전용이면 다시 묻는다', async () => {
    fs.chmodSync(p('b.txt'), 0o444);
    fs.chmodSync(p('c.txt'), 0o444);
    queue.push(
      { calls: [['plan_edits', { paths: ['b.txt', 'c.txt', 'new/dir/d.txt'] }]] },
      { calls: [['edit_file', { path: 'b.txt', old_string: 'bee', new_string: 'BEE' }], ['write_file', { path: 'new/dir/d.txt', content: 'dee\n' }]] },
      { text: '끝' },
    );
    const asked: string[][] = [];
    const sub = api.provider.onDidRequestCheckout((e) => {
      asked.push(e.paths);
      if (asked.length === 2) {
        fs.chmodSync(p('b.txt'), 0o644);
        fs.chmodSync(p('c.txt'), 0o644);
      }
      // 첫 번째는 체크아웃하지 않고 계속을 누른 경우
      setTimeout(() => api.provider.answerCheckout(e.id, 'continue'), 20);
    });
    await send('여러 파일 고쳐줘');
    sub.dispose();
    assert.deepEqual(asked, [['b.txt', 'c.txt'], ['b.txt', 'c.txt']]);
    assert.ok(posted.some((m) => m.type === 'checkout' && m.retry === true));
    const [plan, edit, write] = toolResults();
    assert.match(plan, /b\.txt: 쓰기 가능/);
    assert.match(plan, /new\/dir\/d\.txt: 새 파일/);
    assert.match(edit, /편집했습니다/);
    assert.match(write, /새 파일을 만들었습니다/);
    assert.equal(await docText('b.txt'), 'BEE\n');
    assert.ok(fs.existsSync(p('new/dir/d.txt')), '새 파일이 디스크에 생겨야 함');
    assert.equal(await docText('new/dir/d.txt'), 'dee\n');
    assert.equal(api.changes.get('new/dir/d.txt')?.isNew, true);
    const newDiff = posted.find((m) => m.type === 'toolEnd' && m.diff?.isNew)?.diff;
    assert.deepEqual([newDiff?.path, newDiff?.added, newDiff?.removed], ['new/dir/d.txt', 1, 0]);
  });

  await test('워크스페이스 밖과 막힌 경로는 거절하고, glob 결과에서도 뺀다', async () => {
    queue.push(
      { calls: [['read_file', { path: '../outside.txt' }], ['read_file', { path: '.env' }], ['glob', { pattern: '**/*' }], ['write_file', { path: '/tmp/evil.txt', content: 'x' }]] },
      { text: '끝' },
    );
    await send('경로 테스트');
    const [outside, env, glob, evil] = toolResults();
    assert.match(outside, /워크스페이스 밖/);
    assert.match(env, /막힌 경로/);
    assert.ok(!glob.includes('.env'), glob);
    assert.match(glob, /writable\.txt/);
    assert.match(evil, /워크스페이스 밖/);
  });

  await test('grep은 저장 전 내용까지 찾는다', async () => {
    queue.push({ calls: [['grep', { pattern: 'hi world' }], ['grep', { pattern: 'SECRET' }]] }, { text: '끝' });
    await send('grep 테스트');
    const [hit, secret] = toolResults();
    assert.match(hit, /^writable\.txt:1: hi world$/m);
    assert.equal(secret, '일치하는 줄이 없습니다.');
  });

  await test('429를 받으면 기다렸다가 다시 시도한다', async () => {
    queue.push({ status: 429, headers: { 'Retry-After': '0' } }, { text: '괜찮아요' });
    const before = requests.length;
    await send('안녕');
    assert.equal(requests.length - before, 2);
    assert.ok(posted.some((m) => m.type === 'notice' && /429/.test(m.text)));
  });

  await test('401을 받으면 토큰 설정 버튼과 함께 알리고, 진행 표시를 지운다', async () => {
    queue.push({ status: 401 });
    posted.length = 0;
    await api.provider.send('인증 확인');
    const error = posted.find((m) => m.type === 'error');
    assert.equal(error?.action, 'setToken', JSON.stringify(error));
    assert.equal(error?.label, 'API 토큰 설정', '버튼 글은 인증 방식(src/vsc/auth)이 정한다');
    assert.match(error?.text ?? '', /401.*API 토큰을\(를\) 확인하세요/);
    assert.ok(posted.some((m) => m.type === 'phase' && m.text === '모델 응답 기다리는 중…'));
    assert.deepEqual(posted.filter((m) => m.type === 'phase').at(-1), { type: 'phase', text: '' });
  });

  await test('답변 속 파일 참조를 열고, 워크스페이스 밖은 열지 않는다', async () => {
    const fromWebview = (m: Json) => api.provider['onMessage'](m);
    const active = () => path.relative(root, vscode.window.activeTextEditor?.document.uri.fsPath ?? '');
    await fromWebview({ type: 'openFile', path: 'writable.txt', line: 1 });
    assert.equal(active(), 'writable.txt');
    assert.equal(vscode.window.activeTextEditor?.selection.active.line, 0);
    // 경로 없이 이름만 오면 워크스페이스에서 찾는다(앞의 테스트가 만든 new/dir/d.txt).
    await fromWebview({ type: 'openFile', path: 'd.txt' });
    assert.equal(active(), path.join('new', 'dir', 'd.txt'));
    await fromWebview({ type: 'openFile', path: '../outside.txt' });
    assert.equal(active(), path.join('new', 'dir', 'd.txt'), '워크스페이스 밖 파일을 열면 안 됨');
  });

  await test('지금 보고 있는 파일(커서·선택)을 질문에 붙이고, 막힌 파일·밖의 파일·뺀 질문에는 붙이지 않는다', async () => {
    const lastUser = (): string => requests.at(-1).messages.filter((m: Json) => m.role === 'user').at(-1).content;
    const settle = () => new Promise((r) => setTimeout(r, 400));
    const show = async (file: string) => vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file));

    // 줄 전체 선택: 끝이 다음 줄 0번째 칸이어도 1줄로 본다.
    posted.length = 0;
    const editor = await show(p('c.txt'));
    editor.selection = new vscode.Selection(0, 0, 1, 0);
    await settle();
    assert.deepEqual(posted.filter((m) => m.type === 'context').at(-1)?.file, { path: 'c.txt', line: 1, selected: true });
    queue.push({ text: '끝' });
    await send('이 파일 설명해줘');
    assert.equal(
      lastUser(),
      '[IDE 현재 정보] 사용자가 질문할 때 보고 있던 편집기입니다. "이 파일", "여기", "선택한 부분"은 이것을 가리킵니다. 질문과 관계없으면 무시하세요.\n' +
        '- 파일: c.txt\n- 선택: 1줄\n\n선택한 부분:\n```\nsea\n```\n\n[질문]\n이 파일 설명해줘',
    );
    const bubble = posted.find((m) => m.type === 'user');
    assert.deepEqual([bubble.text, bubble.context], ['이 파일 설명해줘', { path: 'c.txt', line: 1, selected: true }]);

    // 커서만 있으면 커서 줄만
    editor.selection = new vscode.Selection(0, 2, 0, 2);
    queue.push({ text: '끝' });
    await send('여기 뭐야');
    assert.match(lastUser(), /- 파일: c\.txt\n- 커서: 1줄\n\n\[질문\]\n여기 뭐야$/);

    // 화면에서 칩의 ×로 뺀 질문
    posted.length = 0;
    queue.push({ text: '끝' });
    await api.provider['onMessage']({ type: 'send', text: '빼고 물어봄', context: false });
    assert.equal(lastUser(), '빼고 물어봄');
    assert.equal(posted.find((m) => m.type === 'user')?.context, undefined);

    // 막힌 경로(.env)와 워크스페이스 밖 파일은 이름도 보내지 않는다.
    for (const file of [p('.env'), path.join(root, '..', 'outside.txt')]) {
      await show(p('c.txt')); // 칩이 있는 상태에서 시작
      await settle();
      posted.length = 0;
      await show(file);
      await settle();
      assert.equal(posted.filter((m) => m.type === 'context').at(-1)?.file, null, `${file}: 칩이 사라져야 함`);
      queue.push({ text: '끝' });
      await send('이건?');
      assert.equal(lastUser(), '이건?', file);
    }
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  await test('에이전트 이름·그림: 설정을 바꾸면 패널에 agent를 보내고, ready 때도 보낸다', async () => {
    const settings = vscode.workspace.getConfiguration('codeAgent');
    const settle = () => new Promise((r) => setTimeout(r, 300));
    const agentMsg = () => posted.filter((m) => m.type === 'agent').at(-1);
    try {
      posted.length = 0;
      await settings.update('agentName', '  우리 팀 에이전트 ', vscode.ConfigurationTarget.Global);
      await settle();
      assert.deepEqual(agentMsg(), { type: 'agent', name: '우리 팀 에이전트', avatar: 'robot' }, JSON.stringify(posted));

      posted.length = 0;
      await settings.update('agentAvatar', 'glasses', vscode.ConfigurationTarget.Global);
      await settle();
      assert.deepEqual(agentMsg(), { type: 'agent', name: '우리 팀 에이전트', avatar: 'glasses' });

      posted.length = 0;
      await api.provider['onMessage']({ type: 'ready' });
      assert.deepEqual(agentMsg(), { type: 'agent', name: '우리 팀 에이전트', avatar: 'glasses' });
    } finally {
      posted.length = 0;
      await settings.update('agentName', undefined, vscode.ConfigurationTarget.Global);
      await settings.update('agentAvatar', undefined, vscode.ConfigurationTarget.Global);
      await settle();
      assert.deepEqual(agentMsg(), { type: 'agent', name: '', avatar: 'robot' }, '비우면 기본 이름·그림');
    }
  });

  await test('대화 압축: 패널 스위치로 켜면 다음 질문부터 적용되고, 요약은 화면에 안 보이며, 지난 턴은 질문 + 요약 한 쌍으로만 간다', async () => {
    const compression = () => vscode.workspace.getConfiguration('codeAgent').get<boolean>('conversationCompression');
    const settle = () => new Promise((r) => setTimeout(r, 300));
    api.provider.newChat();
    try {
      // 꺼진 채로 한 턴(기본값)
      queue.push({ text: '첫 답변 원문' });
      await send('첫 질문');
      assert.doesNotMatch(requests.at(-1).messages[0].content, /<turn-summary>/);

      // 패널 스위치로 켠다 → 설정이 바뀌고, 화면 스위치와 알림이 따라온다.
      posted.length = 0;
      await api.provider['onMessage']({ type: 'setCompression', on: true });
      await settle();
      assert.equal(compression(), true);
      assert.ok(posted.some((m) => m.type === 'compression' && m.on === true));
      assert.ok(posted.some((m) => m.type === 'notice' && /다음 질문부터/.test(m.text)), JSON.stringify(posted));

      queue.push(
        { calls: [['read_file', { path: 'writable.txt' }]] },
        { chunks: ['읽었습니다.\n\n<turn-', 'summary>\n[입력 요약] writable.txt 읽음\n[응답 요약] 읽기만 함\n</turn-summary>'] },
      );
      await send('압축 테스트');
      assert.match(requests.at(-1).messages[0].content, /## 대화 압축[\s\S]*<turn-summary>/, '새 대화 없이 이번 질문부터 규칙이 붙어야 함');
      const shown = posted.filter((m) => m.type === 'delta').map((m) => m.text).join('');
      assert.equal(shown, '읽었습니다.\n\n');
      assert.deepEqual(
        posted.filter((m) => m.type === 'memory').map(({ type, ...rest }) => rest),
        [{ input: 'writable.txt 읽음', output: '읽기만 함', generated: false }],
      );

      queue.push({ text: '네' });
      await send('다음 질문');
      const msgs = requests.at(-1).messages;
      assert.deepEqual(msgs.map((m: Json) => m.role), ['system', 'user', 'assistant', 'user', 'assistant', 'user']);
      assert.deepEqual([msgs[1].content, msgs[2].content], ['첫 질문', '첫 답변 원문'], '켜기 전 턴은 그대로');
      assert.ok(msgs[3].content.startsWith('압축 테스트'), msgs[3].content);
      assert.match(msgs[3].content, /\[입력 요약\] writable\.txt 읽음$/);
      assert.equal(msgs[4].content, '[응답 요약] 읽기만 함');
      assert.doesNotMatch(JSON.stringify(msgs), /hi world|hello world/, '지난 턴의 툴 결과(파일 내용)는 보내지 않아야 함');

      // 끄면 화면 스위치가 꺼지고, 다음 질문부터 요약 지시는 빠지되 요약 턴 안내는 남는다.
      posted.length = 0;
      await api.provider['onMessage']({ type: 'setCompression', on: false });
      await settle();
      assert.equal(compression(), false);
      assert.ok(posted.some((m) => m.type === 'compression' && m.on === false));
      queue.push({ text: '원문 답변' });
      await send('끈 뒤 질문');
      const sys = requests.at(-1).messages[0].content;
      assert.doesNotMatch(sys, /<turn-summary>/);
      assert.match(sys, /## 줄인 기록/);
      assert.equal(requests.at(-1).messages[4].content, '[응답 요약] 읽기만 함', '이미 요약한 턴은 요약 그대로');
    } finally {
      await vscode.workspace.getConfiguration('codeAgent').update('conversationCompression', undefined, vscode.ConfigurationTarget.Global);
      api.provider.newChat();
    }
  });

  await test('컨텍스트 사용량: 모델 응답마다 지금 대화 크기(입력 + 출력)와 컨텍스트 크기를 패널에 보낸다', async () => {
    const settings = vscode.workspace.getConfiguration('codeAgent');
    await settings.update('contextWindowTokens', 1000, vscode.ConfigurationTarget.Global);
    api.provider.newChat();
    try {
      posted.length = 0;
      queue.push(
        { calls: [['read_file', { path: 'a.txt' }]], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } },
        { text: '끝', usage: { prompt_tokens: 150, completion_tokens: 50, total_tokens: 200 } },
      );
      await send('얼마나 썼어?');
      assert.deepEqual(
        posted.filter((m) => m.type === 'contextUsage').map(({ type, ...rest }) => rest),
        [
          { tokens: 120, window: 1000, source: 'setting' },
          { tokens: 200, window: 1000, source: 'setting' },
        ],
      );
      posted.length = 0;
      await api.provider['onMessage']({ type: 'ready' });
      assert.deepEqual(posted.filter((m) => m.type === 'contextUsage').at(-1), { type: 'contextUsage', tokens: 200, window: 1000, source: 'setting' }, '화면을 다시 만들면 다시 보냄');
    } finally {
      await settings.update('contextWindowTokens', undefined, vscode.ConfigurationTarget.Global);
      api.provider.newChat();
    }
  });

  await test('세션 한도: 질문 도중 한도에 닿으면 다음 요청을 하지 않고 멈추고, 그 대화에는 더 보내지 않는다', async () => {
    const settings = vscode.workspace.getConfiguration('codeAgent');
    await settings.update('contextWindowTokens', 300, vscode.ConfigurationTarget.Global);
    api.provider.newChat();
    try {
      posted.length = 0;
      const before = requests.length;
      queue.push(
        { calls: [['read_file', { path: 'a.txt' }]], usage: { prompt_tokens: 150, completion_tokens: 50, total_tokens: 200 } },
        { calls: [['read_file', { path: 'a.txt' }]], usage: { prompt_tokens: 280, completion_tokens: 40, total_tokens: 320 } },
        { text: '여기까지 오면 안 됨' },
      );
      // 오류가 나는 것이 기대 결과라 send 도우미(오류면 실패) 대신 직접 부른다.
      await api.provider.send('한도 시험');
      assert.equal(requests.length - before, 2, '한도를 넘은 뒤에는 요청하지 않음');
      const err = posted.find((m) => m.type === 'error');
      assert.ok(err && /세션 한도\(300토큰\)/.test(err.text) && err.action === 'newChat', JSON.stringify(err));
      queue.length = 0;

      posted.length = 0;
      await api.provider['onMessage']({ type: 'send', text: '하나 더' });
      assert.equal(requests.length - before, 2, '한도에 닿은 대화에는 보내지 않음');
      assert.ok(posted.some((m) => m.type === 'error' && m.action === 'newChat'));
      assert.ok(posted.some((m) => m.type === 'restoreInput' && m.text === '하나 더'), '질문은 입력창에 그대로');
      assert.ok(!posted.some((m) => m.type === 'user'), '말풍선도 그리지 않음');

      // 다시 열어도 마지막 크기가 남아 있어, 한도를 알게 되면 첫 요청부터 막는다.
      const limitedId = (api.provider as Json).convo.id;
      await api.provider.newChat();
      posted.length = 0;
      await api.provider['onMessage']({ type: 'openSession', id: limitedId });
      assert.deepEqual(
        posted.find((m) => m.type === 'contextUsage'),
        { type: 'contextUsage', tokens: 320, window: 300, source: 'setting' },
        '다시 열면 저장해 둔 크기와 그때의 한도를 보여 준다',
      );
      posted.length = 0;
      await api.provider['onMessage']({ type: 'send', text: '다시 열고 질문' });
      assert.equal(requests.length - before, 2, '다시 연 대화도 한도를 넘었으면 보내지 않음');
      assert.ok(posted.some((m) => m.type === 'error' && /세션 한도\(300토큰\)/.test(m.text) && m.action === 'newChat'), JSON.stringify(posted.filter((m) => m.type === 'error')));
      assert.ok(posted.some((m) => m.type === 'restoreInput' && m.text === '다시 열고 질문'), '질문은 입력창에 되돌린다');
      assert.ok(!posted.some((m) => m.type === 'user'), '진행 중인 대화처럼 말풍선을 그리지 않는다');

      // 그 뒤 한도를 늘렸으면 저장할 때의 한도에 막히지 않고 이어 간다(지금 한도로 다시 확인).
      await settings.update('contextWindowTokens', 5000, vscode.ConfigurationTarget.Global);
      await new Promise((r) => setTimeout(r, 300));
      posted.length = 0;
      queue.push({ text: '이어 감' });
      await send('한도를 늘린 뒤 질문');
      assert.equal(requests.length - before, 3, '늘린 한도로는 넘지 않아 보낸다');
      assert.ok(posted.some((m) => m.type === 'user' && m.text === '한도를 늘린 뒤 질문'));
      assert.ok(posted.some((m) => m.type === 'contextUsage' && m.window === 5000), '지금 한도로 다시 보여 준다');
    } finally {
      queue.length = 0;
      await settings.update('contextWindowTokens', undefined, vscode.ConfigurationTarget.Global);
      api.provider.newChat();
    }
  });

  await test('보낸 대화가 기준을 넘으면 새 대화를 한 번만 권한다', async () => {
    const settings = vscode.workspace.getConfiguration('codeAgent');
    await settings.update('newChatSuggestTokens', 100, vscode.ConfigurationTarget.Global);
    api.provider.newChat();
    try {
      queue.push({ text: '작음', usage: { prompt_tokens: 60, total_tokens: 70 } });
      await send('하나');
      assert.ok(!posted.some((m) => m.type === 'suggestNewChat'));
      queue.push({ text: '큼', usage: { prompt_tokens: 150, total_tokens: 160 } });
      await send('둘');
      assert.deepEqual(
        posted.filter((m) => m.type === 'suggestNewChat').map(({ type, ...rest }) => rest),
        [{ tokens: 150, compression: false }],
      );
      queue.push({ text: '더 큼', usage: { prompt_tokens: 300, total_tokens: 310 } });
      await send('셋');
      assert.ok(!posted.some((m) => m.type === 'suggestNewChat'), '대화마다 한 번만');
    } finally {
      await settings.update('newChatSuggestTokens', undefined, vscode.ConfigurationTarget.Global);
      api.provider.newChat();
    }
  });

  await test('세션 한도가 작으면 새 대화 권유를 한도의 80%에서 한다(설정한 기준이 더 커도)', async () => {
    const settings = vscode.workspace.getConfiguration('codeAgent');
    await settings.update('contextWindowTokens', 1000, vscode.ConfigurationTarget.Global);
    api.provider.newChat();
    try {
      // 새 대화 권유 기준은 기본값(60000)이지만 한도 1000의 80%인 800에서 권한다.
      queue.push({ text: '작음', usage: { prompt_tokens: 700, completion_tokens: 10 } });
      await send('하나');
      assert.ok(!posted.some((m) => m.type === 'suggestNewChat'));
      queue.push({ text: '큼', usage: { prompt_tokens: 850, completion_tokens: 10 } });
      await send('둘');
      assert.deepEqual(posted.filter((m) => m.type === 'suggestNewChat').map((m) => m.tokens), [850]);
    } finally {
      await settings.update('contextWindowTokens', undefined, vscode.ConfigurationTarget.Global);
      api.provider.newChat();
    }
  });

  const hostCall = (m: Json) => (api.provider as Json).onMessage(m) as Promise<void>;
  const listNow = async (): Promise<Json> => {
    posted.length = 0;
    await hostCall({ type: 'listSessions' });
    const list = posted.find((m) => m.type === 'sessionList');
    assert.ok(list, 'sessionList를 보내야 함');
    return list;
  };

  await test('대화 목록: 질문하면 저장되고, 다른 대화로 갔다가 다시 열면 화면과 기록(세션 ID 포함)이 이어진다', async () => {
    const settings = vscode.workspace.getConfiguration('codeAgent');
    await settings.update('sessionHeader', 'x-session-id', vscode.ConfigurationTarget.Global);
    try {
      await api.provider.newChat();
      queue.push({ text: '첫 답변' });
      await send('목록 테스트 질문\n둘째 줄');
      const session = posted.find((m) => m.type === 'session');
      assert.equal(session?.title, '목록 테스트 질문');
      const firstId: string = session.id;
      assert.equal(headersSeen.at(-1)?.['x-session-id'], firstId, '세션 헤더 = 대화 ID');
      assert.ok(posted.some((m) => m.type === 'turnEnd' && typeof m.ms === 'number'));

      let list = await listNow();
      assert.equal(list.current, firstId);
      assert.equal(list.enabled, true);
      assert.deepEqual(list.keep, { maxCount: 50, maxDays: 30 });
      assert.ok(list.items.some((x: Json) => x.id === firstId && x.title === '목록 테스트 질문' && x.turns === 1), JSON.stringify(list.items));

      await api.provider.newChat();
      queue.push({ text: '다른 답변' });
      await send('다른 대화');
      const otherId: string = posted.find((m) => m.type === 'session').id;
      assert.notEqual(otherId, firstId);

      posted.length = 0;
      await hostCall({ type: 'openSession', id: firstId });
      assert.deepEqual(
        posted.filter((m) => ['cleared', 'session', 'sessionOpened'].includes(m.type)).map((m) => m.type),
        ['cleared', 'session', 'sessionOpened'],
      );
      assert.deepEqual(posted.find((m) => m.type === 'session'), { type: 'session', id: firstId, title: '목록 테스트 질문' });
      const opened = posted.find((m) => m.type === 'sessionOpened');
      assert.equal(opened.past, true);
      assert.deepEqual(
        opened.transcript.map((m: Json) => m.type),
        ['user', 'delta', 'assistantEnd', 'turnEnd'],
        '진행 표시 같은 것은 빼고 화면에 그릴 것만',
      );
      assert.equal(opened.transcript[0].text, '목록 테스트 질문\n둘째 줄');
      assert.equal(opened.transcript[1].text, '첫 답변');

      queue.push({ text: '이어서 답변' });
      await send('이어서 질문');
      const msgs = requests.at(-1).messages;
      assert.deepEqual(msgs.map((m: Json) => m.role), ['system', 'user', 'assistant', 'user']);
      assert.match(msgs[1].content, /목록 테스트 질문/);
      assert.equal(msgs[2].content, '첫 답변');
      assert.match(msgs[3].content, /이어서 질문/);
      assert.doesNotMatch(JSON.stringify(msgs), /다른 대화|다른 답변/);
      assert.match(msgs[0].content, /테스트용 워크스페이스/, '시스템 프롬프트는 지금 설정으로 다시 만든다');
      assert.equal(headersSeen.at(-1)?.['x-session-id'], firstId, '다시 열어도 같은 세션 ID');

      list = await listNow();
      const first = list.items.find((x: Json) => x.id === firstId);
      assert.equal(first.turns, 2);
      assert.equal(list.items[0].id, firstId, '방금 쓴 대화가 맨 위');
    } finally {
      await settings.update('sessionHeader', undefined, vscode.ConfigurationTarget.Global);
    }
  });

  await test('대화 목록: 지우면 목록에서 빠지고, 지금 대화를 지우면 새 대화가 된다. 잘못된 ID는 무시한다', async () => {
    const before = await listNow();
    const current: string = before.current;
    const other = before.items.find((x: Json) => x.id !== current);
    assert.ok(other, '지울 다른 대화가 있어야 함');

    posted.length = 0;
    await hostCall({ type: 'deleteSession', id: other.id });
    assert.ok(!posted.some((m) => m.type === 'cleared'), '다른 대화를 지울 때는 화면을 비우지 않음');
    let list = posted.find((m) => m.type === 'sessionList');
    assert.ok(!list.items.some((x: Json) => x.id === other.id));

    posted.length = 0;
    await hostCall({ type: 'deleteSession', id: current });
    assert.ok(posted.some((m) => m.type === 'cleared'));
    const fresh = posted.find((m) => m.type === 'session');
    assert.equal(fresh.title, '');
    assert.notEqual(fresh.id, current);
    list = posted.find((m) => m.type === 'sessionList');
    assert.ok(!list.items.some((x: Json) => x.id === current));

    posted.length = 0;
    await hostCall({ type: 'deleteSession', id: '../../settings' });
    await hostCall({ type: 'openSession', id: '../x' });
    assert.equal(posted.length, 0, '경로처럼 생긴 ID는 무시');
    await hostCall({ type: 'openSession', id: 'code-agent-none' });
    assert.ok(posted.some((m) => m.type === 'notice' && /찾지 못했습니다/.test(m.text)));
  });

  await test('대화 목록: 답변 중에 다른 대화를 열면 멈추고, 멈춘 질문까지 저장한 뒤 옮긴다', async () => {
    await api.provider.newChat();
    queue.push({ text: '목적지 답변' });
    await send('목적지 대화');
    const targetId: string = posted.find((m) => m.type === 'session').id;
    await api.provider.newChat();

    fs.writeFileSync(p('busy.txt'), 'x\n');
    fs.chmodSync(p('busy.txt'), 0o444);
    let switching: Promise<void> | undefined;
    const sub = api.provider.onDidRequestCheckout(() => {
      switching ??= hostCall({ type: 'openSession', id: targetId });
    });
    try {
      queue.push({ calls: [['plan_edits', { paths: ['busy.txt'] }]] }, { text: '안 와야 함' });
      posted.length = 0;
      const running = api.provider.send('멈출 질문');
      await running;
      assert.ok(switching, '체크아웃 요청 중에 대화를 바꿔야 함');
      await switching;
      const interruptedId: string = posted.find((m) => m.type === 'session').id;
      const opened = posted.find((m) => m.type === 'sessionOpened');
      assert.equal(opened?.id, targetId);
      assert.ok(posted.indexOf(opened) > posted.findIndex((m) => m.type === 'busy' && m.busy === false), '멈춘 뒤에 옮김');

      const list = await listNow();
      const saved = list.items.find((x: Json) => x.id === interruptedId);
      assert.ok(saved, '멈춘 대화도 저장해야 함');
      assert.equal(saved.title, '멈출 질문');
      assert.equal(list.current, targetId);
    } finally {
      sub.dispose();
      queue.length = 0;
      fs.chmodSync(p('busy.txt'), 0o644);
      fs.rmSync(p('busy.txt'), { force: true });
      await api.provider.newChat();
    }
  });

  await test('스킬·MCP: 주소를 넣으면 스킬 목록은 시스템 프롬프트에, load_skill과 MCP 툴은 툴 목록에 들어가고, 비우면 없다', async () => {
    const settings = vscode.workspace.getConfiguration('codeAgent');
    await settings.update('skillsUrl', `${url}/skills/`, vscode.ConfigurationTarget.Global);
    await settings.update('mcpUrl', `${url}/mcp`, vscode.ConfigurationTarget.Global);
    try {
      await api.provider.newChat();
      mcpSeen.length = 0;
      queue.push({ calls: [['load_skill', { name: 'svc-io' }]] }, { calls: [['io_find', { q: '주문' }]] }, { text: '끝' });
      await send('서비스 찾기');
      const first = requests.at(-3);
      assert.match(first.messages[0].content, /## 스킬\n[\s\S]*- svc-io: 서비스 IO를 찾을 때 읽는다/);
      const names = first.tools.map((t: Json) => t.function.name);
      assert.deepEqual(names.slice(-3), ['load_skill', 'io_find', 'explore']);
      assert.equal(names.filter((n: string) => n === 'grep').length, 1, '겹치는 MCP 툴은 빠짐');
      assert.deepEqual(requests.at(-1).tools, first.tools, '툴 목록은 대화 내내 같다');
      assert.deepEqual(toolResults(), ['# 스킬: svc-io\n\n스킬 본문', '찾음: 주문']);
      assert.deepEqual(
        mcpSeen.map((m) => m.method),
        ['tools/list', 'tools/call'],
      );
      assert.equal(mcpSeen[1].headers['mcp-protocol-version'], '2026-07-28');
      const status = posted.find((m) => m.type === 'status');
      assert.deepEqual(status?.toolLabels, { load_skill: '스킬 읽기', io_find: 'IO 찾기' });
    } finally {
      await settings.update('skillsUrl', undefined, vscode.ConfigurationTarget.Global);
      await settings.update('mcpUrl', undefined, vscode.ConfigurationTarget.Global);
    }
    await api.provider.newChat();
    mcpSeen.length = 0;
    queue.push({ text: '스킬 없이' });
    await send('평범한 질문');
    const names = requests.at(-1).tools.map((t: Json) => t.function.name);
    assert.ok(!names.includes('load_skill') && !names.includes('io_find'), '주소가 비면 없음');
    assert.doesNotMatch(requests.at(-1).messages[0].content, /## 스킬/);
    assert.equal(mcpSeen.length, 0, 'MCP 서버를 부르지 않음');
  });

  await test('업무 프로필: 고른 프로필의 지침이 시스템 프롬프트에 들어가고, 스킬·실행 작업은 그 프로필 것만 보이며, 질문한 대화에서 바꾸면 새 대화를 연다(다시 연 대화는 그 대화의 프로필)', async () => {
    const settings = vscode.workspace.getConfiguration('codeAgent');
    await settings.update('skillsUrl', `${url}/skills/`, vscode.ConfigurationTarget.Global);
    api.changes.clear();
    configExtra = {
      exec: {
        level: 'tasks',
        tasks: [
          { name: 'hello', description: '인사', command: 'echo hi' },
          { name: 'bye', description: '작별', command: 'echo bye' },
        ],
      },
      profiles: [
        { name: 'web', title: '화면 개발', instructions: '화면 규칙: 버튼 이름은 동사로 쓴다.', skills: ['svc-io'], tasks: ['hello'], default: true },
        { name: 'batch', title: '배치 개발', instructions: '배치 규칙: 다시 돌려도 결과가 같게 짠다.', skills: [], tasks: ['bye'] },
      ],
    };
    const runTasks = (r: Json) => r.tools.find((t: Json) => t.function.name === 'run_task')?.function.parameters.properties.name.enum;
    const lastProfiles = () => posted.filter((m) => m.type === 'profiles').at(-1);
    try {
      // 고르지 않았으면 기본 프로필(화면 개발). AGENTS.md는 프로필 뒤에, 저장소 지침을 따르라는 줄과 함께.
      await api.provider.newChat();
      queue.push({ text: '네' });
      await send('프로필 시험');
      const web = requests.at(-1);
      const webId: string = (api.provider as Json).convo.id;
      assert.match(web.messages[0].content, /## 업무 프로필: 화면 개발\n\n화면 규칙[\s\S]*## 프로젝트 지침 \(AGENTS\.md\)\n\n이 프로젝트 지침이 위의 업무 프로필과 다르면/);
      assert.match(web.messages[0].content, /- svc-io:/);
      assert.ok(web.tools.some((t: Json) => t.function.name === 'load_skill'));
      assert.deepEqual(runTasks(web), ['hello'], '프로필이 정한 실행 작업만');
      assert.deepEqual([lastProfiles()?.current, lastProfiles()?.why, lastProfiles()?.started], ['web', 'kept', true]);
      assert.ok(!JSON.stringify(lastProfiles()).includes('화면 규칙'), '지침은 패널에 보내지 않는다');

      // 질문한 대화에서 다른 프로필을 고르면 그 프로필로 새 대화가 열린다(하던 대화는 그대로 남는다).
      posted.length = 0;
      await hostCall({ type: 'setProfile', name: 'batch' });
      assert.notEqual((api.provider as Json).convo.id, webId, '새 대화');
      assert.ok(posted.some((m) => m.type === 'cleared'));
      assert.deepEqual([lastProfiles()?.current, lastProfiles()?.why, lastProfiles()?.started], ['batch', 'chosen', false]);
      assert.ok(!posted.some((m) => m.type === 'notice'), '따로 알리지 않는다');

      // 새 대화는 배치 프로필: 스킬 없음, 실행 작업은 bye만
      queue.push({ text: '네' });
      await send('새 대화');
      const batch = requests.at(-1);
      assert.match(batch.messages[0].content, /## 업무 프로필: 배치 개발\n\n배치 규칙/);
      assert.doesNotMatch(batch.messages[0].content, /화면 규칙|svc-io/);
      assert.ok(!batch.tools.some((t: Json) => t.function.name === 'load_skill'), '스킬이 없으면 load_skill도 없음');
      assert.deepEqual(runTasks(batch), ['bye']);

      // 다시 연 대화는 그 대화가 시작할 때의 프로필(화면 개발)로 이어 가고, 칩도 그 프로필을 보인다.
      await hostCall({ type: 'openSession', id: webId });
      assert.deepEqual([lastProfiles()?.current, lastProfiles()?.why], ['web', 'kept'], '칩은 다시 연 대화의 프로필');
      queue.push({ text: '이어서' });
      await send('다시 열어 계속');
      const reopened = requests.at(-1);
      assert.match(reopened.messages[0].content, /## 업무 프로필: 화면 개발/);
      assert.doesNotMatch(reopened.messages[0].content, /배치 규칙/);
      assert.deepEqual(runTasks(reopened), ['hello']);
      assert.equal((api.provider as Json).convo.id, webId);

      // 질문 전의 빈 대화에서 고르면 그 대화에 쓴다(새 대화를 또 열지 않음).
      await api.provider.newChat();
      const emptyId: string = (api.provider as Json).convo.id;
      await hostCall({ type: 'setProfile', name: 'web' });
      await hostCall({ type: 'setProfile', name: 'batch' });
      assert.equal((api.provider as Json).convo.id, emptyId);
      assert.deepEqual([lastProfiles()?.current, lastProfiles()?.started], ['batch', false]);

      // 원격 설정 주소가 바뀌면 예전 목록을 버리고 새 서버의 목록을 다시 받는다(첫 질문 전에도).
      const waitProfiles = async (names: string[]) => {
        for (let i = 0; i < 100; i++) {
          const m = lastProfiles();
          if (JSON.stringify(m?.profiles.map((x: Json) => x.name)) === JSON.stringify(names)) return;
          await new Promise((r) => setTimeout(r, 50));
        }
        assert.fail(`프로필 목록이 ${names.join(',')}로 바뀌지 않음: ${JSON.stringify(lastProfiles())}`);
      };
      const both = configExtra.profiles;
      configExtra = { ...configExtra, profiles: [both[1]] };
      await settings.update('configUrl', undefined, vscode.ConfigurationTarget.Global);
      await waitProfiles([]);
      await settings.update('configUrl', `${url}/config`, vscode.ConfigurationTarget.Global);
      await waitProfiles(['batch']);
      configExtra = { ...configExtra, profiles: both };

      // 프로필 없음: 공통 지침만, 스킬·실행 작업은 정책대로 모두
      await hostCall({ type: 'setProfile', name: '' });
      await api.provider.newChat();
      queue.push({ text: '네' });
      await send('프로필 없이');
      const none = requests.at(-1);
      assert.doesNotMatch(none.messages[0].content, /## 업무 프로필|이 프로젝트 지침이 위의/);
      assert.deepEqual(runTasks(none), ['hello', 'bye']);
    } finally {
      await hostCall({ type: 'setProfile', name: '' });
      configExtra = {};
      await settings.update('skillsUrl', undefined, vscode.ConfigurationTarget.Global);
      await settings.update('configUrl', `${url}/config`, vscode.ConfigurationTarget.Global);
    }
  });

  await test('원격 설정 주소가 비면 /config를 부르지 않고 로컬 설정만 쓴다. 잘못된 주소는 그 설정을 열게 한다', async () => {
    const settings = vscode.workspace.getConfiguration('codeAgent');
    await settings.update('configUrl', undefined, vscode.ConfigurationTarget.Global);
    await settings.update('model', 'local-model', vscode.ConfigurationTarget.Global);
    try {
      await api.provider.newChat();
      configHits = 0;
      queue.push({ text: '로컬 설정' });
      await send('원격 설정 없이');
      assert.equal(configHits, 0);
      assert.equal(requests.at(-1).model, 'local-model');
      assert.equal(posted.find((m) => m.type === 'status')?.source, '로컬 설정');

      await settings.update('mcpUrl', 'ftp://wrong', vscode.ConfigurationTarget.Global);
      await api.provider.newChat();
      posted.length = 0;
      await api.provider.send('잘못된 주소');
      const err = posted.find((m) => m.type === 'error');
      assert.match(err?.text ?? '', /codeAgent\.mcpUrl 주소가 올바르지 않습니다/);
      assert.equal(err?.query, 'codeAgent.mcpUrl');
    } finally {
      await settings.update('mcpUrl', undefined, vscode.ConfigurationTarget.Global);
      await settings.update('model', undefined, vscode.ConfigurationTarget.Global);
      await settings.update('configUrl', `${url}/config`, vscode.ConfigurationTarget.Global);
    }
  });

  await test('실행 기록: 요청·응답·툴 결과가 순서대로 남고, 요청마다 보낸 프롬프트를 그대로 다시 보여 주며, 다시 열어도 남아 있다', async () => {
    await api.provider.newChat();
    queue.push({ text: '읽어 볼게요', calls: [['read_file', { path: 'b.txt' }]] }, { text: '다 읽었습니다' });
    await send('실행 기록 테스트');
    const sent = requests.slice(-2);
    const convoId = posted.find((m) => m.type === 'session')?.id;
    const runLogNow = async (): Promise<Json> => {
      posted.length = 0;
      await hostCall({ type: 'runLog' });
      const m = posted.find((x) => x.type === 'runLog');
      assert.ok(m, 'runLog를 보내야 함');
      return m;
    };
    const log = await runLogNow();
    assert.equal(log.id, convoId);
    assert.deepEqual(
      log.events.map((e: Json) => e.k),
      ['turn', 'request', 'response', 'tool', 'request', 'response', 'end'],
    );
    const turn = log.events[0];
    assert.equal(turn.text, '실행 기록 테스트');
    assert.equal(turn.model, 'test-model');
    assert.equal(log.events[3].name, 'read_file');
    assert.match(log.events[3].result, /bee/);
    assert.equal(log.events[1].parts, undefined, '목록에는 메시지를 싣지 않는다');
    assert.deepEqual([log.events[4].total, log.events[4].added], [4, 2]);
    assert.equal(log.events.at(-1).outcome, 'done');

    for (const [i, n] of [1, 2].entries()) {
      posted.length = 0;
      await hostCall({ type: 'runLogRequest', id: convoId, n });
      const r = posted.find((x) => x.type === 'runLogRequest');
      assert.deepEqual(r.messages, sent[i].messages, `요청 #${n}`);
      assert.deepEqual(r.tools, sent[i].tools);
    }
    // 실행 기록을 보는 동안 새 기록이 바로 온다
    posted.length = 0;
    queue.push({ text: '둘째' });
    await api.provider.send('둘째 질문');
    assert.deepEqual(
      posted.filter((m) => m.type === 'runEvent').map((m) => m.event.k),
      ['turn', 'request', 'response', 'end'],
    );
    await hostCall({ type: 'runLogClose' });

    // 다른 대화로 갔다가 다시 열면 파일에서 읽는다
    await api.provider.newChat();
    await hostCall({ type: 'openSession', id: convoId });
    const reopened = await runLogNow();
    assert.equal(reopened.events.filter((e: Json) => e.k === 'turn').length, 2);
    posted.length = 0;
    await hostCall({ type: 'runLogRequest', id: convoId, n: 3 });
    assert.deepEqual(posted.find((x) => x.type === 'runLogRequest').messages, requests.at(-1).messages);
    // 다시 연 대화에서 이어 물으면 번호가 이어진다
    queue.push({ text: '셋째' });
    await send('셋째 질문');
    const after = await runLogNow();
    assert.deepEqual(after.events.filter((e: Json) => e.k === 'turn').map((e: Json) => e.turn), [1, 2, 3]);
    assert.equal(after.events.filter((e: Json) => e.k === 'request').at(-1).n, 4);
    await hostCall({ type: 'runLogClose' });
  });

  await test('문제 목록: IDE 진단을 범위·등급으로 골라 돌려주고, 막힌 경로는 이름도 넣지 않는다', async () => {
    const coll = vscode.languages.createDiagnosticCollection('it');
    const err = new vscode.Diagnostic(new vscode.Range(0, 2, 0, 5), '오류 하나', vscode.DiagnosticSeverity.Error);
    err.source = 'it';
    err.code = 'E1';
    coll.set(vscode.Uri.file(p('b.txt')), [err]);
    coll.set(vscode.Uri.file(p('c.txt')), [new vscode.Diagnostic(new vscode.Range(1, 0, 1, 1), '경고 하나', vscode.DiagnosticSeverity.Warning)]);
    coll.set(vscode.Uri.file(p('.env')), [new vscode.Diagnostic(new vscode.Range(0, 0, 0, 1), '비밀 파일 오류', vscode.DiagnosticSeverity.Error)]);
    try {
      await api.provider.newChat();
      queue.push(
        { calls: [['get_problems', {}]] },
        { calls: [['get_problems', { path: 'c.txt', severity: 'error' }]] },
        { calls: [['get_problems', { path: '../outside.txt' }]] },
        { text: '확인함' },
      );
      await send('문제 봐줘');
      const names = requests.at(-1).tools.map((t: Json) => t.function.name);
      assert.ok(names.includes('get_problems') && names.includes('todo_write'));
      const [all, cOnly, outside] = toolResults();
      assert.match(all, /오류 1개, 경고 1개/);
      assert.match(all, /^b\.txt:1:3 오류 \[it E1\] 오류 하나$/m);
      assert.match(all, /^c\.txt:2:1 경고 경고 하나$/m);
      assert.doesNotMatch(all, /\.env|비밀/);
      assert.match(cOnly, /^c\.txt에서 IDE가 알고 있는 문제가 없습니다/, '경고는 error 등급에서 빠짐');
      assert.match(outside, /워크스페이스 밖/);
    } finally {
      coll.dispose();
    }
  });

  await test('할 일 목록: 화면에 보내고 기록에 남겨, 다시 열어도 마지막 목록이 보인다. 잘못된 목록은 모델에게 이유를 돌려준다', async () => {
    await api.provider.newChat();
    queue.push(
      { calls: [['todo_write', { items: [{ text: '읽기', status: 'done' }, { text: '고치기', status: 'in_progress' }] }]] },
      { calls: [['todo_write', { items: [{ text: '', status: 'pending' }] }]] },
      { text: '끝' },
    );
    await send('할 일 적어줘');
    const todos = posted.filter((m) => m.type === 'todos');
    assert.equal(todos.length, 1, '잘못된 목록은 화면에 보내지 않음');
    assert.deepEqual(todos[0].items, [
      { text: '읽기', status: 'done' },
      { text: '고치기', status: 'in_progress' },
    ]);
    const [ok, bad] = toolResults();
    assert.match(ok, /완료 1\/2/);
    assert.match(bad, /items\[0\]\.text/);

    const id = (await listNow()).current;
    await api.provider.newChat();
    posted.length = 0;
    await hostCall({ type: 'openSession', id });
    const opened = posted.find((m) => m.type === 'sessionOpened');
    assert.deepEqual(opened.transcript.filter((m: Json) => m.type === 'todos').at(-1).items, todos[0].items);
  });

  await test('@ 첨부: 파일을 찾아 주고, 붙인 파일 내용을 질문 앞에 넣는다. 밖·막힌·없는 파일은 빼고 알린다', async () => {
    posted.length = 0;
    await hostCall({ type: 'fileSearch', query: 'txt', id: 7 });
    const found = posted.find((m) => m.type === 'fileResults');
    assert.equal(found.id, 7);
    const paths = found.items.map((x: Json) => x.path);
    assert.ok(paths.includes('b.txt') && paths.includes('writable.txt'), paths.join(','));
    assert.ok(!paths.some((x: string) => x.includes('.env') || x.includes('outside')));
    posted.length = 0;
    await hostCall({ type: 'fileSearch', query: 'B.TXT', id: 8 });
    assert.equal(posted.find((m) => m.type === 'fileResults').items[0].path, 'b.txt', '이름이 같은 파일이 맨 앞');

    await api.provider.newChat();
    queue.push({ text: '봤음' });
    posted.length = 0;
    await api.provider.send('첨부 봐줘', false, ['b.txt', 'c.txt', '.env', '../outside.txt', 'nope.txt', 3]);
    const user = posted.find((m) => m.type === 'user');
    assert.deepEqual(user.attachments, ['b.txt', 'c.txt', 'nope.txt'], '밖·막힌 경로는 이름도 쓰지 않음');
    const notices = posted.filter((m) => m.type === 'notice').map((m) => m.text);
    assert.ok(notices.some((t: string) => /첨부 3개는 빼고/.test(t)), notices.join(' / '));
    assert.ok(notices.some((t: string) => /nope\.txt/.test(t)), notices.join(' / '));
    const q = requests.at(-1).messages.at(-1).content as string;
    assert.match(q, /^\[첨부 파일\]/);
    assert.match(q, /### b\.txt\n1\tbee/);
    assert.match(q, /### c\.txt\n1\tsea/);
    assert.doesNotMatch(q, /SECRET|outside|nope/);
    assert.ok(q.endsWith('[질문]\n첨부 봐줘'));
  });

  await test('편집기에서 붙이기: 선택은 경로·줄 범위로, 선택이 없으면 파일 전체로 붙이고, 모델에는 그 줄만 원래 줄 번호로 보낸다', async () => {
    const waitAttach = async (): Promise<Json | undefined> => {
      for (let i = 0; i < 100; i++) {
        const m = posted.find((x) => x.type === 'attach');
        if (m) return m;
        await new Promise((r) => setTimeout(r, 50));
      }
      return undefined;
    };
    fs.writeFileSync(p('sel.txt'), Array.from({ length: 12 }, (_, i) => `선택 ${i + 1}`).join('\n') + '\n');
    const editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(p('sel.txt')));
    // 두 군데를 고른다. 첫째는 줄 전체(끝이 다음 줄 0번째 칸)라 9번째 줄은 넣지 않는다.
    editor.selections = [new vscode.Selection(6, 0, 8, 0), new vscode.Selection(2, 1, 3, 2)];
    await api.provider.newChat();
    posted.length = 0;
    await vscode.commands.executeCommand('codeAgent.attachSelection');
    const att = await waitAttach();
    assert.deepEqual(att?.items, [
      { path: 'sel.txt', from: 3, to: 4 },
      { path: 'sel.txt', from: 7, to: 8 },
    ]);

    // 화면이 보내는 모양 그대로 보낸다. 현재 파일(선택 7–8줄)도 함께.
    await vscode.window.showTextDocument(editor.document);
    queue.push({ text: '봤음' });
    posted.length = 0;
    await api.provider.send('여기 봐줘', true, att?.items);
    assert.deepEqual(posted.filter((m) => m.type === 'error' || m.type === 'notice'), []);
    const user = posted.find((m) => m.type === 'user');
    assert.deepEqual(user.attachments, att?.items, '말풍선에도 범위가 간다');
    const q = requests.at(-1).messages.at(-1).content as string;
    assert.match(q, /### sel\.txt \(3–4줄만 붙임\)\n3\t선택 3\n4\t선택 4\n\n\(12줄 중 3–4줄입니다/);
    assert.match(q, /### sel\.txt \(7–8줄만 붙임\)\n7\t선택 7\n8\t선택 8\n/);
    assert.doesNotMatch(q, /선택 1\n|선택 9|선택 12/, '고르지 않은 줄은 보내지 않는다');
    // 선택한 글은 첨부로만 간다(현재 정보에는 범위만).
    assert.match(q, /- 선택: 7–8줄 \(내용은 아래 \[첨부 파일\]에 있습니다\)/);
    assert.equal(q.match(/선택 7/g)?.length, 1, '같은 글을 두 번 보내지 않는다');

    // 선택이 없으면 파일 전체.
    await vscode.window.showTextDocument(editor.document);
    editor.selection = new vscode.Selection(5, 2, 5, 2);
    posted.length = 0;
    await vscode.commands.executeCommand('codeAgent.attachSelection');
    assert.deepEqual((await waitAttach())?.items, [{ path: 'sel.txt' }]);

    // 막힌 파일이면 붙이지 않는다(패널에 이름도 보내지 않는다).
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(p('.env')));
    posted.length = 0;
    await vscode.commands.executeCommand('codeAgent.attachSelection');
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(!posted.some((m) => m.type === 'attach' || JSON.stringify(m).includes('.env')), JSON.stringify(posted));
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  await test('긴 대화 자동 정리: 기준을 넘으면 바로 앞 턴은 두고 그 전 턴의 긴 툴 결과만 줄여 보낸다', async () => {
    const settings = vscode.workspace.getConfiguration('codeAgent');
    fs.writeFileSync(p('long.txt'), Array.from({ length: 80 }, (_, i) => `긴 파일 ${i + 1}번째 줄`).join('\n'));
    await settings.update('contextTrimTokens', 100, vscode.ConfigurationTarget.Global);
    try {
      await api.provider.newChat();
      queue.push({ calls: [['read_file', { path: 'long.txt' }]], usage: { prompt_tokens: 50 } }, { text: '하나', usage: { prompt_tokens: 150 } });
      await send('첫째');
      queue.push({ calls: [['read_file', { path: 'long.txt' }]], usage: { prompt_tokens: 160 } }, { text: '둘', usage: { prompt_tokens: 170 } });
      await send('둘째');
      const second = requests.at(-1).messages.filter((m: Json) => m.role === 'tool');
      assert.ok(second.every((m: Json) => !m.content.startsWith('(지난 턴의')), '바로 앞 턴만 있을 때는 줄이지 않음');
      queue.push({ text: '셋' });
      await send('셋째');
      const tools = requests.at(-1).messages.filter((m: Json) => m.role === 'tool');
      assert.equal(tools.length, 2);
      assert.match(tools[0].content, /^\(지난 턴의 툴 결과라 줄였습니다: read_file \{"path":"long\.txt"\}/);
      assert.match(tools[1].content, /긴 파일 80번째 줄/, '바로 앞 턴은 그대로');
      assert.ok(posted.some((m) => m.type === 'notice' && /툴 결과 1개/.test(m.text)));
    } finally {
      await settings.update('contextTrimTokens', undefined, vscode.ConfigurationTarget.Global);
      fs.rmSync(p('long.txt'), { force: true });
    }
  });

  await test('삭제·이름 바꾸기: 제안으로만 쌓고 개발자가 적용해야 반영한다. 읽기 전용은 형상관리 도구에 맡긴다', async () => {
    await api.provider.newChat();
    fs.chmodSync(p('locked-del.txt'), 0o444);
    queue.push(
      {
        calls: [
          ['delete_file', { path: 'old.txt' }],
          ['rename_file', { from: 'move-me.txt', to: 'moved/new-name.txt' }],
          ['delete_file', { path: 'locked-del.txt' }],
          ['edit_file', { path: 'old.txt', old_string: 'unused', new_string: 'x' }],
          ['read_file', { path: 'old.txt' }],
          ['rename_file', { from: 'b.txt', to: 'c.txt' }],
          ['write_file', { path: 'moved/new-name.txt', content: 'x' }],
          ['delete_file', { path: 'old.txt' }],
        ],
      },
      { text: '끝' },
    );
    await send('안 쓰는 파일 정리해줘');
    const [del, ren, delLocked, editDel, readDel, renExists, writeTarget, delAgain] = toolResults();
    assert.match(del, /^\{"status":"proposed","action":"delete","path":"old.txt"\}/);
    assert.match(ren, /^\{"status":"proposed","action":"rename","from":"move-me.txt","to":"moved\/new-name.txt"\}/);
    assert.match(delLocked, /"action":"delete"/, '읽기 전용 파일도 제안은 쌓는다');
    assert.match(editDel, /삭제 제안이 있습니다/);
    assert.match(readDel, /unused/, '삭제 제안이 있어도 읽기는 지금 내용');
    assert.match(renExists, /이미 있는 경로/);
    assert.match(writeTarget, /옮기는 제안이 있습니다/);
    assert.match(delAgain, /처리하지 않은 삭제 제안/);
    assert.ok(fs.existsSync(p('old.txt')) && fs.existsSync(p('move-me.txt')), '적용 전에는 파일이 그대로');
    const view = (rel: string) => api.changes.list().find((c) => c.rel === rel);
    assert.deepEqual(view('old.txt'), { rel: 'old.txt', status: 'pending', isNew: false, kind: 'delete' });
    assert.deepEqual(view('move-me.txt'), { rel: 'move-me.txt', status: 'pending', isNew: false, kind: 'rename', to: 'moved/new-name.txt' });
    // 화면에는 지워질 내용을 보여 준다.
    const delEnd = posted.find((m) => m.type === 'toolEnd' && m.diff?.deleted);
    assert.deepEqual(delEnd.diff.hunks[0].lines.map((l: Json) => `${l.k}${l.s}`), ['-unused']);
    // 모두 적용은 삭제·이름 바꾸기를 건드리지 않는다.
    assert.deepEqual(api.changes.pendingEdits().map((c) => c.rel), []);

    assert.match(await api.changes.apply('old.txt'), /지웠습니다/);
    assert.ok(!fs.existsSync(p('old.txt')));
    assert.match(await api.changes.apply('move-me.txt'), /옮겼습니다/);
    assert.ok(!fs.existsSync(p('move-me.txt')));
    assert.equal(fs.readFileSync(p('moved/new-name.txt'), 'utf8'), 'move\n');
    assert.equal((api.changes.openTarget('move-me.txt') as { file?: string } | undefined)?.file, p('moved/new-name.txt'));
    assert.match(await api.changes.apply('locked-del.txt'), /읽기 전용 파일이라 지우지 않았습니다/);
    assert.ok(fs.existsSync(p('locked-del.txt')));
    // 형상관리 도구에서 지운 뒤 적용을 누르면 목록만 정리한다.
    fs.chmodSync(p('locked-del.txt'), 0o644);
    fs.unlinkSync(p('locked-del.txt'));
    assert.match(await api.changes.apply('locked-del.txt'), /이미 지워져/);
    assert.deepEqual(
      ['old.txt', 'move-me.txt', 'locked-del.txt'].map((r) => view(r)?.status),
      ['applied', 'applied', 'applied'],
    );
  });

  await test('disabledTools: 끈 툴은 툴 목록에서 빠지고, 다른 툴의 결과까지 보낸 요청 어디에도 그 이름이 없다', async () => {
    await settingsG.update('disabledTools', ['delete_file', 'rename_file', 'get_problems', 'write_file'], vscode.ConfigurationTarget.Global);
    try {
      await api.provider.newChat();
      const from = requests.length;
      // 없는 파일을 고치려 하면 원래는 "write_file로 만드세요"라고 알려 주는데, 끈 툴이면 그 말이 없어야 한다.
      queue.push(
        { calls: [['plan_edits', { paths: ['brand-new.txt'] }], ['edit_file', { path: 'brand-new.txt', old_string: 'a', new_string: 'b' }]] },
        { calls: [['write_file', { path: 'brand-new.txt', content: 'x' }]] },
        { text: '네' },
      );
      await send('새 파일 만들어줘');
      const req = requests.at(-1);
      assert.deepEqual(
        req.tools.map((t: Json) => t.function.name),
        [
          'read_file',
          'glob',
          'grep',
          'plan_edits',
          'edit_file',
          'todo_write',
          'find_symbol',
          'file_outline',
          'go_to_definition',
          'find_references',
          'open_file',
          'explore',
        ],
      );
      const [plan, edit, ...rest] = req.messages.filter((m: Json) => m.role === 'tool').map((m: Json) => m.content);
      assert.match(plan, /brand-new\.txt: 없는 파일/);
      assert.match(edit, /파일이 없습니다/);
      assert.deepEqual(rest, [], '없는 툴의 호출에는 툴 결과를 만들지 않는다');
      // 끈 툴을 억지로 불러도 실행하지 않고, 다음 요청 한 번에만 알린다(기록에는 남기지 않음).
      assert.match(req.messages.at(-1).content, /^\[확장 알림\] 없는 툴입니다: write_file/);
      assert.ok(
        requests.slice(from).every((r) => !r.messages.some((m: Json) => (m.tool_calls ?? []).some((c: Json) => c.function.name === 'write_file'))),
        '없는 툴의 호출은 어느 요청의 tool_calls에도 없다',
      );
      assert.ok(!fs.existsSync(p('brand-new.txt')));
      // 모델이 억지로 부른 호출(assistant 메시지)을 빼면, 툴 목록·프롬프트·결과 어디에도 끈 툴 이름이 없다.
      const sent = JSON.stringify({ tools: req.tools, messages: req.messages.filter((m: Json) => m.role !== 'assistant') });
      assert.doesNotMatch(sent.replace(/[^"]*없는 툴[^"]*/g, ''), /delete_file|rename_file|get_problems|write_file/);
    } finally {
      await settingsG.update('disabledTools', undefined, vscode.ConfigurationTarget.Global);
    }
  });

  await test('할 수 있는 일: 원격 설정의 목록에 있는 툴만 모델에게 준다', async () => {
    configExtra = { allowedTools: ['read_file', 'grep', 'edit_file', 'delete_file', 'io_find'] };
    try {
      await api.provider.newChat();
      // 목록에 없는 툴을 모델이 억지로 불러도 실행하지 않는다.
      queue.push({ calls: [['write_file', { path: 'should-not-exist.txt', content: 'x' }]] }, { text: '네' });
      await send('파일 만들어줘');
      const req = requests.at(-1);
      assert.deepEqual(req.tools.map((t: Json) => t.function.name), ['read_file', 'grep', 'edit_file', 'delete_file']);
      assert.match(req.messages.at(-1).content, /^\[확장 알림\] 없는 툴입니다: write_file/);
      assert.ok(!fs.existsSync(p('should-not-exist.txt')));
      // 지어낸 호출을 기록에 남기지 않으므로, 지난 툴 호출까지 보는 서버 검사에 다음 질문도 걸리지 않는다(send가 오류 없음을 확인).
      queue.push({ text: '이어서 답합니다' });
      await send('이어서 물어볼게');
      assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /write_file|확장 알림/);
      // 허용 목록에 write_file이 없으니 edit_file도 "write_file로 만드세요"라고 하지 않는다.
      assert.doesNotMatch(JSON.stringify(req.tools), /write_file/);
      assert.notEqual(posted.filter((m) => m.type === 'editMode').at(-1)?.editable, false, 'edit_file이 있으면 작업 모드 칩을 보인다');

      // 고칠 수 있는 툴이 하나도 없으면 작업 모드 칩을 숨긴다.
      configExtra = { allowedTools: ['read_file', 'grep'] };
      await api.provider.newChat();
      queue.push({ text: '읽기만' });
      await send('읽기만 하는 대화');
      assert.equal(posted.filter((m) => m.type === 'editMode').at(-1)?.editable, false);
    } finally {
      configExtra = {};
    }
  });

  await test('원격 설정 값이 규격에 맞지 않으면(allowedTools가 글 하나) 모든 툴을 열지 않고 대화를 시작하지 않는다', async () => {
    configExtra = { allowedTools: 'read_file' };
    try {
      await api.provider.newChat();
      const before = requests.length;
      posted.length = 0;
      await api.provider.send('시작해줘');
      const err = posted.find((m) => m.type === 'error');
      assert.match(err?.text ?? '', /규격에 맞지 않아 시작하지 않습니다: allowedTools\(빈 글이 없는 글 목록이어야 함\)/);
      assert.equal(requests.length, before, '모델 요청을 보내지 않는다');
    } finally {
      configExtra = {};
    }
  });

  await test('서버가 권한 밖 요청이라고 막으면(403 policy) 그 사유와 새 대화 버튼을 보여 준다', async () => {
    await api.provider.newChat();
    queue.push({
      status: 403,
      body: { error: { type: 'policy', code: 'tool_not_allowed', message: '허용되지 않은 툴입니다: delete_file' } },
    });
    posted.length = 0;
    await api.provider.send('지워줘');
    const err = posted.find((m) => m.type === 'error');
    assert.ok(err, JSON.stringify(posted));
    assert.match(err.text, /권한 밖 요청이라 막았습니다: 허용되지 않은 툴입니다: delete_file/);
    assert.equal(err.action, 'newChat');
  });

  await test('코드 탐색: IDE 언어 지원의 결과를 상대 경로로 돌려주고, 밖·막힌 경로는 이름도 넣지 않는다', async () => {
    fs.writeFileSync(p('nav.txt'), 'class Order\n  cancel()\nuse cancel here\n');
    const navUri = vscode.Uri.file(p('nav.txt'));
    const outside = vscode.Uri.file(path.join(root, '..', 'outside.txt'));
    const secret = vscode.Uri.file(p('.env'));
    const at = (uri: vscode.Uri, line: number, ch = 0) => new vscode.Location(uri, new vscode.Position(line, ch));
    const asked: string[] = [];
    const sel: vscode.DocumentSelector = { scheme: 'file', pattern: '**/nav.txt' };
    const subs = [
      vscode.languages.registerDefinitionProvider(sel, {
        provideDefinition: (_d, pos) => {
          asked.push(`def ${pos.line}:${pos.character}`);
          return [at(navUri, 1, 2), at(outside, 0), at(secret, 0)];
        },
      }),
      vscode.languages.registerReferenceProvider(sel, {
        provideReferences: (_d, pos) => {
          asked.push(`ref ${pos.line}:${pos.character}`);
          return [at(navUri, 2, 4), at(navUri, 1, 2), at(secret, 0), at(outside, 0)];
        },
      }),
      vscode.languages.registerDocumentSymbolProvider(sel, {
        provideDocumentSymbols: () => {
          const cls = new vscode.DocumentSymbol('Order', '', vscode.SymbolKind.Class, new vscode.Range(0, 0, 2, 15), new vscode.Range(0, 6, 0, 11));
          cls.children.push(new vscode.DocumentSymbol('cancel', '', vscode.SymbolKind.Method, new vscode.Range(1, 2, 1, 10), new vscode.Range(1, 2, 1, 8)));
          return [cls];
        },
      }),
      vscode.languages.registerWorkspaceSymbolProvider({
        provideWorkspaceSymbols: (q) =>
          q === 'cancel'
            ? [
                new vscode.SymbolInformation('cancel', vscode.SymbolKind.Method, 'Order', at(navUri, 1, 2)),
                new vscode.SymbolInformation('cancelSecret', vscode.SymbolKind.Method, '', at(secret, 0)),
                new vscode.SymbolInformation('cancelOutside', vscode.SymbolKind.Method, '', at(outside, 0)),
              ]
            : [],
      }),
    ];
    try {
      await api.provider.newChat();
      queue.push(
        { calls: [['find_symbol', { query: 'cancel' }], ['file_outline', { path: 'nav.txt' }]] },
        {
          calls: [
            ['go_to_definition', { path: 'nav.txt', line: 3, symbol: 'cancel' }],
            ['find_references', { path: 'nav.txt', line: 3, symbol: 'cancel' }],
            ['go_to_definition', { path: 'nav.txt', line: 3, symbol: 'Order' }],
          ],
        },
        { calls: [['find_references', { path: '../outside.txt', line: 1, symbol: 'outside' }]] },
        { text: '찾음' },
      );
      await send('cancel 찾아줘');
      const [sym, outline, def, refs, wrongLine, outsideRef] = toolResults();
      assert.match(sym, /^nav\.txt:2 method Order\.cancel$/m);
      assert.match(outline, /^nav\.txt 선언 2개[^\n]*\n1-3 class Order\n {2}2 method cancel$/);
      assert.equal(def, 'cancel 선언 1곳\nnav.txt:2: cancel()');
      assert.equal(refs, 'cancel 참조 2곳(파일 1개, 선언 포함)\nnav.txt\n  2: cancel()\n  3: use cancel here');
      assert.deepEqual(asked, ['def 2:4', 'ref 2:4'], '그 줄에서 이름이 시작하는 칸으로 묻는다');
      assert.match(wrongLine, /nav\.txt:3에 "Order"이\(가\) 없습니다\. 그 줄 내용: use cancel here/);
      assert.match(outsideRef, /워크스페이스 밖/);
      assert.doesNotMatch([sym, outline, def, refs].join('\n'), /\.env|SECRET|outside|cancelSecret|cancelOutside/);
    } finally {
      for (const s of subs) s.dispose();
    }
  });

  await test('편집기에 열기: 그 줄로 옮기되 채팅의 포커스는 두고, 밖·막힌·없는·바이너리 파일은 거절한다', async () => {
    fs.writeFileSync(p('open-me.txt'), 'first\n  second line\nthird\n');
    fs.writeFileSync(p('blob.bin'), Buffer.from([0, 1, 2, 0]));
    await api.provider.newChat();
    queue.push(
      { calls: [['open_file', { path: 'open-me.txt', line: 2 }]] },
      {
        calls: [
          ['open_file', { path: '../outside.txt' }],
          ['open_file', { path: '.env' }],
          ['open_file', { path: 'nope.txt' }],
          ['open_file', { path: 'blob.bin' }],
          ['open_file', { path: 'open-me.txt', line: 99 }],
        ],
      },
      { text: '`open-me.txt:2`를 열었습니다' },
    );
    await send('open-me.txt 2번째 줄 열어줘');
    const [ok, outside, blocked, missing, binary, clamped] = toolResults();
    assert.equal(ok, '편집기에 열었습니다: open-me.txt:2\n2: second line');
    assert.match(outside, /워크스페이스 밖/);
    assert.doesNotMatch(blocked, /SECRET/);
    assert.match(blocked, /^오류:/);
    assert.match(missing, /파일이 없습니다: nope\.txt/);
    assert.match(binary, /바이너리 파일이라 열지 않습니다/);
    assert.match(clamped, /open-me\.txt:4 \(99번째 줄이 없어 마지막 줄로 옮김\)/);
    const editor = vscode.window.visibleTextEditors.find((e) => vscode.workspace.asRelativePath(e.document.uri) === 'open-me.txt');
    assert.ok(editor, '편집기에 보여야 함');
    assert.equal(editor.selection.active.line, 3, '마지막으로 연 줄(4번째 줄, 0부터 3)');
    assert.match(requests.at(-1).messages[0].content, /경로:줄을 인라인 코드로 쓴다/);
  });

  await test('하위 에이전트: 읽기 전용 툴만 가진 새 대화로 조사하고, 본 대화에는 보고만 돌려준다', async () => {
    await api.provider.newChat();
    const bBefore = await docText('b.txt');
    queue.push(
      { calls: [['explore', { task: 'b.txt 내용 확인' }]] },
      { calls: [['read_file', { path: 'b.txt' }], ['write_file', { path: 'b.txt', content: 'X' }]] },
      { text: 'b.txt:1 bee' },
      { text: '확인했습니다' },
    );
    await send('조사해줘');
    const sub = requests.at(-3);
    assert.deepEqual(sub.messages.map((m: Json) => m.role), ['system', 'user']);
    assert.match(sub.messages[0].content, /하위 에이전트[\s\S]*파일을 고칠 수 없다[\s\S]*테스트용 워크스페이스/);
    assert.equal(sub.messages[1].content, 'b.txt 내용 확인');
    assert.deepEqual(
      sub.tools.map((t: Json) => t.function.name),
      ['read_file', 'glob', 'grep', 'get_problems', 'find_symbol', 'file_outline', 'go_to_definition', 'find_references'],
    );
    // 하위 대화에서 고치기를 억지로 불러도 실행하지 않는다.
    const subResults = requests.at(-2).messages.filter((m: Json) => m.role === 'tool').map((m: Json) => m.content);
    assert.equal(subResults.length, 1, '없는 툴의 호출에는 툴 결과를 만들지 않는다');
    assert.match(subResults[0], /bee[\s\S]*\(없는 툴입니다: write_file\. 실행하지 않았습니다/, '같은 응답의 없는 툴은 마지막 툴 결과 뒤에 알린다');
    assert.equal(await docText('b.txt'), bBefore);
    const main = requests.at(-1).messages;
    assert.deepEqual(main.filter((m: Json) => m.role === 'tool').map((m: Json) => m.content), ['[하위 에이전트 보고 · 툴 2번 사용]\nb.txt:1 bee']);
    assert.ok(posted.some((m) => m.type === 'phase' && m.subTool === 'read_file'), '하위 에이전트의 진행을 화면에 보인다');
  });

  await test('되돌리기: 그 질문 전으로 파일과 대화를 되돌리고, 질문을 입력창에 다시 넣는다. 사람이 또 고친 파일은 건드리지 않는다', async () => {
    fs.writeFileSync(p('rw.txt'), 'one\n');
    fs.writeFileSync(p('rw2.txt'), 'two\n');
    await api.provider.newChat();
    queue.push(
      { calls: [['edit_file', { path: 'rw.txt', old_string: 'one', new_string: 'ONE' }]] },
      { text: '끝0' },
      {
        calls: [
          ['edit_file', { path: 'rw.txt', old_string: 'ONE', new_string: 'UNO' }],
          ['write_file', { path: 'rw-new.txt', content: 'new\n' }],
          ['edit_file', { path: 'rw2.txt', old_string: 'two', new_string: 'TWO' }],
        ],
      },
      { text: '끝1' },
    );
    await send('첫 질문');
    await send('두 번째 질문');
    const userTurns = posted.filter((m) => m.type === 'user').map((m) => m.turn);
    assert.deepEqual(userTurns, [1], '말풍선에 기록상 몇 번째 질문인지 붙는다');
    assert.equal(await docText('rw.txt'), 'UNO\n');
    assert.ok(fs.existsSync(p('rw-new.txt')));
    // 사람이 rw2.txt를 또 고쳤다.
    const doc2 = await vscode.workspace.openTextDocument(p('rw2.txt'));
    const e = new vscode.WorkspaceEdit();
    e.insert(doc2.uri, new vscode.Position(1, 0), 'mine\n');
    await vscode.workspace.applyEdit(e);

    posted.length = 0;
    await hostCall({ type: 'rewind', turn: 1 });
    assert.equal(await docText('rw.txt'), 'ONE\n', '첫 질문이 고친 상태로');
    assert.ok(!fs.existsSync(p('rw-new.txt')), '두 번째 질문이 만든 파일은 지운다');
    assert.equal(await docText('rw2.txt'), 'TWO\nmine\n', '사람이 또 고친 파일은 그대로');
    assert.equal(api.changes.get('rw-new.txt'), undefined);
    assert.equal(api.changes.get('rw.txt')?.status, 'applied');
    assert.deepEqual(posted.find((m) => m.type === 'restoreInput'), { type: 'restoreInput', text: '두 번째 질문' });
    const notice = posted.find((m) => m.type === 'notice')?.text ?? '';
    assert.match(notice, /2번째 질문 전으로 되돌렸습니다/);
    assert.match(notice, /되돌린 파일 2개: rw\.txt, rw-new\.txt/);
    assert.match(notice, /rw2\.txt: 에이전트가 고친 뒤 내용이 또 바뀌어/);
    const opened = posted.find((m) => m.type === 'sessionOpened');
    assert.deepEqual(opened.transcript.filter((m: Json) => m.type === 'user').map((m: Json) => m.text), ['첫 질문']);

    // 다음 질문은 첫 질문 뒤에 이어진다(두 번째 질문과 그 답은 모델에게 가지 않는다).
    queue.push({ text: '다시' });
    await send('고친 두 번째 질문');
    // 열린 편집기가 있으면 질문 앞에 [IDE 현재 정보]가 붙으므로 질문 부분만 본다.
    assert.deepEqual(
      requests.at(-1).messages.filter((m: Json) => m.role === 'user').map((m: Json) => String(m.content).replace(/^[\s\S]*\[질문\]\n/, '')),
      ['첫 질문', '고친 두 번째 질문'],
    );
    assert.equal(posted.find((m) => m.type === 'user')?.turn, 1);

    // 첫 질문까지 되돌리면 빈 대화가 된다.
    posted.length = 0;
    await hostCall({ type: 'rewind', turn: 0 });
    assert.equal(await docText('rw.txt'), 'one\n');
    assert.ok(!posted.some((m) => m.type === 'sessionOpened'));
    assert.equal(posted.find((m) => m.type === 'session')?.title, '');
    posted.length = 0;
    await hostCall({ type: 'rewind', turn: -1 });
    await hostCall({ type: 'rewind', turn: 7 });
    assert.ok(!posted.some((m) => m.type === 'restoreInput'), '없는 질문이면 되돌리지 않는다');
  });

  const lastChanges = (): Json[] => posted.filter((m) => m.type === 'changes').at(-1)?.items ?? [];
  const changeOf = (rel: string) => lastChanges().find((c: Json) => c.rel === rel);

  await test("작업 모드 '제안만': 쓰기 가능한 파일도 건드리지 않고, 새 파일도 만들지 않고 제안으로 쌓는다. 적용하면 반영한다", async () => {
    fs.writeFileSync(p('mode-s.txt'), 'sss\n');
    posted.length = 0;
    await settingsG.update('editMode', 'suggest', vscode.ConfigurationTarget.Global);
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(posted.some((m) => m.type === 'editMode' && m.mode === 'suggest' && m.chosen === 'suggest'), '패널에 모드를 알린다');
    await api.provider.newChat();
    queue.push(
      { calls: [['plan_edits', { paths: ['mode-s.txt'] }], ['edit_file', { path: 'mode-s.txt', old_string: 'sss', new_string: 'SSS' }], ['write_file', { path: 'mode-new.txt', content: 'nn\n' }]] },
      { calls: [['read_file', { path: 'mode-s.txt' }]] },
      { text: '끝' },
    );
    const asked: string[][] = [];
    const sub = api.provider.onDidRequestCheckout((e) => asked.push(e.paths));
    await send('제안만 모드');
    sub.dispose();
    const [plan, edit, write, read] = toolResults();
    assert.match(plan, /작업 모드가 '제안만'/);
    assert.match(edit, /^\{"status":"proposed","action":"edit","path":"mode-s.txt"\}/);
    assert.match(write, /^\{"status":"proposed","action":"create","path":"mode-new.txt"\}/);
    assert.match(read, /적용하지 않은 제안 내용[\s\S]*SSS/);
    assert.deepEqual(asked, [], '체크아웃을 요청하지 않는다');
    assert.equal(await docText('mode-s.txt'), 'sss\n', '편집기에도 반영하지 않는다');
    assert.ok(!fs.existsSync(p('mode-new.txt')), '새 파일을 만들지 않는다');
    assert.deepEqual([changeOf('mode-s.txt')?.status, changeOf('mode-s.txt')?.suggested], ['pending', true]);
    assert.deepEqual([changeOf('mode-new.txt')?.isNew, changeOf('mode-new.txt')?.suggested], [true, true]);
    // 이미 제안한 새 파일은 write_file로 다시 만들지 않는다.
    assert.match(await api.changes.apply('mode-s.txt'), /적용했습니다\(저장 전 상태\)/);
    assert.equal(await docText('mode-s.txt'), 'SSS\n');
    assert.match(await api.changes.apply('mode-new.txt'), /새 파일을 만들었습니다/);
    assert.equal(await docText('mode-new.txt'), 'nn\n');
    assert.equal(api.changes.get('mode-new.txt')?.status, 'applied');
  });

  await test("작업 모드 '자동': 고친 직후 저장하고, 개발자가 저장하지 않은 변경이 있던 파일은 저장하지 않는다. 되돌리면 디스크도 되돌린다", async () => {
    fs.writeFileSync(p('auto-a.txt'), 'aaa\n');
    fs.writeFileSync(p('auto-b.txt'), 'bbb\n');
    await settingsG.update('editMode', 'auto', vscode.ConfigurationTarget.Global);
    await new Promise((r) => setTimeout(r, 300));
    await api.provider.newChat();
    // 개발자가 auto-b.txt를 고치고 저장하지 않았다.
    const docB = await vscode.workspace.openTextDocument(p('auto-b.txt'));
    const mine = new vscode.WorkspaceEdit();
    mine.insert(docB.uri, new vscode.Position(1, 0), 'mine\n');
    await vscode.workspace.applyEdit(mine);
    queue.push(
      {
        calls: [
          ['edit_file', { path: 'auto-a.txt', old_string: 'aaa', new_string: 'AAA' }],
          ['edit_file', { path: 'auto-b.txt', old_string: 'bbb', new_string: 'BBB' }],
          ['write_file', { path: 'auto-new.txt', content: 'new\n' }],
        ],
      },
      { calls: [['edit_file', { path: 'auto-a.txt', old_string: 'AAA', new_string: 'AAAA' }]] },
      { text: '끝' },
    );
    await send('자동 모드');
    const [a1, b1, w1, a2] = toolResults();
    assert.match(a1, /편집하고 저장했습니다: auto-a\.txt/);
    assert.match(b1, /저장하지 않은 변경이 있던 파일이라 저장하지 않았습니다/);
    assert.match(w1, /새 파일을 만들고 저장했습니다: auto-new\.txt/);
    assert.match(a2, /편집하고 저장했습니다/, '에이전트가 저장한 파일은 다시 고쳐도 저장한다');
    assert.equal(fs.readFileSync(p('auto-a.txt'), 'utf8'), 'AAAA\n');
    assert.equal(fs.readFileSync(p('auto-b.txt'), 'utf8'), 'bbb\n', '개발자 변경이 있던 파일은 디스크 그대로');
    assert.equal(await docText('auto-b.txt'), 'BBB\nmine\n');
    assert.equal(fs.readFileSync(p('auto-new.txt'), 'utf8'), 'new\n');
    assert.deepEqual([changeOf('auto-a.txt')?.saved, changeOf('auto-b.txt')?.saved], [true, false]);
    const savedDiff = posted.find((m) => m.type === 'toolEnd' && m.diff?.path === 'auto-a.txt')?.diff;
    assert.equal(savedDiff?.saved, true, '화면의 수정 내용 카드에 저장함 표시');

    posted.length = 0;
    await hostCall({ type: 'rewind', turn: 0 });
    assert.equal(fs.readFileSync(p('auto-a.txt'), 'utf8'), 'aaa\n', '저장돼 있던 파일은 되돌린 뒤 저장까지');
    assert.ok(!fs.existsSync(p('auto-new.txt')));
    assert.equal(await docText('auto-b.txt'), 'bbb\nmine\n', '개발자 변경은 남기고 에이전트 수정만 되돌림');
    assert.equal(fs.readFileSync(p('auto-b.txt'), 'utf8'), 'bbb\n');
  });

  await test("작업 모드 '자동': 삭제·이름 바꾸기를 바로 적용한다. 읽기 전용 파일은 제안으로 남기고, 되돌리기는 이미 적용한 것이라 건드리지 않는다", async () => {
    fs.writeFileSync(p('auto-del.txt'), 'gone\n');
    fs.writeFileSync(p('auto-mv.txt'), 'move\n');
    fs.writeFileSync(p('auto-del-lock.txt'), 'keep\n');
    fs.chmodSync(p('auto-del-lock.txt'), 0o444);
    await api.provider.newChat();
    try {
      queue.push(
        {
          calls: [
            ['delete_file', { path: 'auto-del.txt' }],
            ['rename_file', { from: 'auto-mv.txt', to: 'auto-moved/auto-mv2.txt' }],
            ['delete_file', { path: 'auto-del-lock.txt' }],
          ],
        },
        { text: '끝' },
      );
      await send('정리해줘');
      const [del, ren, locked] = toolResults();
      assert.match(del, /^\{"status":"deleted","path":"auto-del\.txt"\}/);
      assert.match(ren, /^\{"status":"renamed","from":"auto-mv\.txt","to":"auto-moved\/auto-mv2\.txt"\}/);
      assert.match(locked, /^\{"status":"proposed","action":"delete"/);
      assert.match(locked, /자동 모드지만 바로 적용하지 못했습니다: 읽기 전용 파일이라 지우지 않았습니다/);
      assert.ok(!fs.existsSync(p('auto-del.txt')), '바로 지움');
      assert.ok(!fs.existsSync(p('auto-mv.txt')));
      assert.equal(fs.readFileSync(p('auto-moved/auto-mv2.txt'), 'utf8'), 'move\n', '바로 옮김');
      assert.ok(fs.existsSync(p('auto-del-lock.txt')), '읽기 전용은 그대로');
      const view = (rel: string) => api.changes.list().find((c) => c.rel === rel);
      assert.deepEqual(
        ['auto-del.txt', 'auto-mv.txt', 'auto-del-lock.txt'].map((r) => view(r)?.status),
        ['applied', 'applied', 'pending'],
      );
      const card = posted.find((m) => m.type === 'toolEnd' && m.diff?.path === 'auto-del.txt')?.diff;
      assert.deepEqual([card?.deleted, card?.pending], [true, undefined], '화면 카드는 지움(제안 아님)');

      posted.length = 0;
      await hostCall({ type: 'rewind', turn: 0 });
      assert.ok(!fs.existsSync(p('auto-del.txt')) && fs.existsSync(p('auto-moved/auto-mv2.txt')), '이미 적용한 것은 되돌리지 않는다');
      const notice = posted.filter((m) => m.type === 'notice').map((m) => m.text).join('\n');
      assert.match(notice, /이미 적용한 삭제라 되돌리지 않았습니다\(휴지통이나 로컬 기록에서 되살리세요\)/);
      assert.match(notice, /이미 적용한 이름 바꾸기라 되돌리지 않았습니다\(이름을 직접 되돌리세요\)/);
    } finally {
      fs.chmodSync(p('auto-del-lock.txt'), 0o644);
      api.changes.clear();
    }
  });

  await test("작업 모드 '자동': 읽기 전용 파일은 체크아웃된 것을 알아채고 버튼 없이 이어 간다", async () => {
    fs.writeFileSync(p('auto-lock.txt'), 'lock\n');
    fs.chmodSync(p('auto-lock.txt'), 0o444);
    queue.push({ calls: [['edit_file', { path: 'auto-lock.txt', old_string: 'lock', new_string: 'LOCK' }]] }, { text: '끝' });
    // 개발자가 형상관리에서 체크아웃했다(버튼은 누르지 않음).
    const sub = api.provider.onDidRequestCheckout(() => setTimeout(() => fs.chmodSync(p('auto-lock.txt'), 0o644), 200));
    await send('잠긴 파일 고쳐줘');
    sub.dispose();
    assert.ok(posted.some((m) => m.type === 'checkout' && m.watching === true), '카드에 알아채고 이어 간다고 안내');
    assert.ok(posted.some((m) => m.type === 'checkoutResolved' && m.answer === 'detected'));
    assert.match(toolResults()[0], /편집하고 저장했습니다: auto-lock\.txt/);
    assert.equal(fs.readFileSync(p('auto-lock.txt'), 'utf8'), 'LOCK\n');
  });

  await test('작업 모드: 체크아웃을 기다리는 동안 모드를 바꾸면 그 대기에도 따른다', async () => {
    // 다음 시험이 앞 시험의 모드를 이어 쓰므로 끝나면 원래 값으로 돌려 둔다.
    const prevMode = settingsG.inspect<string>('editMode')?.globalValue;
    try {
      await settingsG.update('editMode', 'review', vscode.ConfigurationTarget.Global);
      await new Promise((r) => setTimeout(r, 300));
      await api.provider.newChat();
      // 검토 모드로 기다리다가 자동으로 바꾸면 체크아웃을 알아채고, 저장도 바뀐 모드를 따른다.
      fs.writeFileSync(p('wait-a.txt'), 'wait\n');
      fs.chmodSync(p('wait-a.txt'), 0o444);
      queue.push({ calls: [['edit_file', { path: 'wait-a.txt', old_string: 'wait', new_string: 'WAIT' }]] }, { text: '끝' });
      let sub = api.provider.onDidRequestCheckout(() =>
        setTimeout(() => {
          void settingsG.update('editMode', 'auto', vscode.ConfigurationTarget.Global).then(() => fs.chmodSync(p('wait-a.txt'), 0o644));
        }, 100),
      );
      posted.length = 0;
      await send('기다리는 중에 자동으로');
      sub.dispose();
      assert.ok(posted.some((m) => m.type === 'checkout' && m.watching === false), '검토 모드로 시작한 대기');
      assert.ok(posted.some((m) => m.type === 'checkoutResolved' && m.answer === 'detected'), JSON.stringify(posted.filter((m) => m.type === 'checkoutResolved')));
      assert.match(toolResults()[0], /^편집하고 저장했습니다: wait-a\.txt/);
      assert.equal(fs.readFileSync(p('wait-a.txt'), 'utf8'), 'WAIT\n');

      // 기다리다가 '제안만'으로 바꾸면 더 기다리지 않고 제안으로 남긴다.
      await settingsG.update('editMode', 'review', vscode.ConfigurationTarget.Global);
      await new Promise((r) => setTimeout(r, 300));
      fs.writeFileSync(p('wait-b.txt'), 'wait\n');
      fs.chmodSync(p('wait-b.txt'), 0o444);
      queue.push({ calls: [['edit_file', { path: 'wait-b.txt', old_string: 'wait', new_string: 'WAIT' }]] }, { text: '끝' });
      sub = api.provider.onDidRequestCheckout(() => setTimeout(() => void settingsG.update('editMode', 'suggest', vscode.ConfigurationTarget.Global), 100));
      posted.length = 0;
      await send('기다리는 중에 제안만으로');
      sub.dispose();
      assert.ok(posted.some((m) => m.type === 'checkoutResolved' && m.answer === 'suggest'), JSON.stringify(posted.filter((m) => m.type === 'checkoutResolved')));
      assert.match(toolResults()[0], /^\{"status":"proposed","action":"edit","path":"wait-b\.txt"\}\n작업 모드가 '제안만'이라/);
      assert.equal(changeOf('wait-b.txt')?.suggested, true);
      assert.equal(fs.readFileSync(p('wait-b.txt'), 'utf8'), 'wait\n');

      // 모드를 바꿔서 끝난 것은 "제안으로만 받기"가 아니라, 다시 검토로 바꾸면 체크아웃을 또 요청한다.
      await hostCall({ type: 'discard', rel: 'wait-b.txt' });
      await settingsG.update('editMode', 'review', vscode.ConfigurationTarget.Global);
      await new Promise((r) => setTimeout(r, 300));
      const asked: string[][] = [];
      sub = api.provider.onDidRequestCheckout((e) => {
        asked.push(e.paths);
        void api.provider.answerCheckout(e.id, 'suggest');
      });
      queue.push({ calls: [['edit_file', { path: 'wait-b.txt', old_string: 'wait', new_string: 'WAIT' }]] }, { text: '끝' });
      await send('다시 검토로');
      sub.dispose();
      assert.deepEqual(asked, [['wait-b.txt']]);
    } finally {
      fs.chmodSync(p('wait-b.txt'), 0o644);
      await settingsG.update('editMode', prevMode, vscode.ConfigurationTarget.Global);
      await new Promise((r) => setTimeout(r, 300));
    }
  });

  await test("작업 모드: 정책(maxEditMode)이 상한이면 '자동'을 골라도 '검토'로 동작한다", async () => {
    fs.writeFileSync(p('cap.txt'), 'cap\n');
    configExtra = { maxEditMode: 'review' };
    try {
      await api.provider.newChat();
      queue.push({ calls: [['edit_file', { path: 'cap.txt', old_string: 'cap', new_string: 'CAP' }]] }, { text: '끝' });
      await send('정책 상한');
      assert.match(toolResults()[0], /저장 전 상태입니다/);
      assert.equal(fs.readFileSync(p('cap.txt'), 'utf8'), 'cap\n', '저장하지 않는다');
      const em = posted.filter((m) => m.type === 'editMode').at(-1);
      assert.deepEqual([em?.mode, em?.chosen, em?.max], ['review', 'auto', 'review']);
      assert.ok(
        posted.some((m) => m.type === 'notice' && m.text === "정책에 따라 작업 모드가 '검토'로 동작합니다(고른 모드: '자동')."),
        '정책이 모드를 낮추면 알린다',
      );
    } finally {
      configExtra = {};
      await settingsG.update('editMode', undefined, vscode.ConfigurationTarget.Global);
    }
  });

  await test("작업 모드를 도중에 '제안만'으로 바꿔도 이미 반영한 수정 기록은 남는다: 제안을 버리면 되살리고, 적용하면 처음 원본으로 합친다", async () => {
    fs.writeFileSync(p('mix.txt'), 'one\ntwo\n');
    await api.provider.newChat();
    queue.push({ calls: [['edit_file', { path: 'mix.txt', old_string: 'one', new_string: 'ONE' }]] }, { text: '끝' });
    await send('검토 모드로 고침');
    assert.equal(api.changes.get('mix.txt')?.status, 'applied');
    await settingsG.update('editMode', 'suggest', vscode.ConfigurationTarget.Global);
    await new Promise((r) => setTimeout(r, 300));
    try {
      const suggestTwo = async () => {
        queue.push({ calls: [['edit_file', { path: 'mix.txt', old_string: 'two', new_string: 'TWO' }]] }, { text: '끝' });
        await send('제안만 모드로 고침');
        assert.deepEqual([changeOf('mix.txt')?.status, changeOf('mix.txt')?.suggested], ['pending', true]);
        assert.equal(await docText('mix.txt'), 'ONE\ntwo\n', '반영한 수정은 편집기에 그대로');
      };
      await suggestTwo();
      api.changes.discard('mix.txt');
      const kept = api.changes.get('mix.txt');
      assert.deepEqual([kept?.status, kept?.original], ['applied', 'one\ntwo\n'], '제안을 버리면 반영한 수정 기록을 되살린다');

      await suggestTwo();
      assert.match(await api.changes.apply('mix.txt'), /적용했습니다/);
      const merged = api.changes.get('mix.txt');
      assert.deepEqual([merged?.status, merged?.original, merged && 'prev' in merged ? merged.prev : undefined], ['applied', 'one\ntwo\n', undefined], '적용하면 처음 원본으로 합친다');
      assert.equal(await docText('mix.txt'), 'ONE\nTWO\n');
    } finally {
      await settingsG.update('editMode', undefined, vscode.ConfigurationTarget.Global);
      await new Promise((r) => setTimeout(r, 300));
    }
  });

  await test("작업 모드 '자동': 저장할 때 포맷이 내용을 바꾸면 모델에게 알리고, 바뀐 내용까지 에이전트 결과로 보고 되돌린다", async () => {
    fs.writeFileSync(p('fmt.txt'), 'x = 1\n');
    await settingsG.update('editMode', 'auto', vscode.ConfigurationTarget.Global);
    await new Promise((r) => setTimeout(r, 300));
    // 저장할 때 내용을 바꾸는 포맷터 흉내
    const formatter = vscode.workspace.onWillSaveTextDocument((e) => {
      if (e.document.uri.fsPath === p('fmt.txt')) e.waitUntil(Promise.resolve([vscode.TextEdit.insert(new vscode.Position(0, 0), '# formatted\n')]));
    });
    try {
      await api.provider.newChat();
      queue.push({ calls: [['edit_file', { path: 'fmt.txt', old_string: 'x = 1', new_string: 'x = 2' }]] }, { text: '끝' });
      await send('포맷되는 파일 고쳐줘');
      assert.match(toolResults()[0], /^편집하고 저장했습니다: fmt\.txt \(저장할 때 포맷 등으로 내용이 더 바뀌었습니다/);
      assert.equal(fs.readFileSync(p('fmt.txt'), 'utf8'), '# formatted\nx = 2\n');
      const shown = posted.find((m) => m.type === 'toolEnd' && m.diff?.path === 'fmt.txt')?.diff;
      assert.ok(shown?.hunks[0].lines.some((l: Json) => l.k === '+' && l.s === '# formatted'), '화면 diff에는 포맷 결과까지');
      formatter.dispose();
      posted.length = 0;
      await hostCall({ type: 'rewind', turn: 0 });
      assert.equal(fs.readFileSync(p('fmt.txt'), 'utf8'), 'x = 1\n', '포맷 결과를 사람이 고친 것으로 보지 않고 되돌린다');

      // 포맷터가 없으면 CRLF 파일에 줄을 더해도(편집기가 줄바꿈을 CRLF로 맞춤) 바뀌었다고 알리지 않는다.
      fs.writeFileSync(p('crlf.txt'), 'a\r\nb\r\n');
      queue.push({ calls: [['edit_file', { path: 'crlf.txt', old_string: 'a', new_string: 'a\nx' }]] }, { text: '끝' });
      await send('CRLF 파일에 줄 추가');
      assert.equal(toolResults()[0], '편집하고 저장했습니다: crlf.txt');
      assert.equal(fs.readFileSync(p('crlf.txt'), 'utf8'), 'a\r\nx\r\nb\r\n');
    } finally {
      formatter.dispose();
      await settingsG.update('editMode', undefined, vscode.ConfigurationTarget.Global);
    }
  });

  await test('변경 세트: 반영한 수정을 저장하면 저장함, 저장하지 않고 닫으면 버려짐으로 보인다', async () => {
    fs.writeFileSync(p('keep.txt'), 'keep\n');
    fs.writeFileSync(p('drop.txt'), 'drop\n');
    await api.provider.newChat();
    queue.push(
      {
        calls: [
          ['edit_file', { path: 'keep.txt', old_string: 'keep', new_string: 'KEEP' }],
          ['edit_file', { path: 'drop.txt', old_string: 'drop', new_string: 'DROP' }],
          ['write_file', { path: 'gone.txt', content: 'hello\n' }],
        ],
      },
      { text: '끝' },
    );
    await send('둘 다 고쳐줘');
    assert.deepEqual([changeOf('keep.txt')?.saved, changeOf('drop.txt')?.saved], [false, false], '처음에는 저장 전');
    posted.length = 0;
    // 개발자가 keep.txt는 저장하고, drop.txt는 저장하지 않고 닫았다.
    await (await vscode.workspace.openTextDocument(p('keep.txt'))).save();
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(p('drop.txt')));
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual([changeOf('keep.txt')?.saved, changeOf('keep.txt')?.discarded], [true, undefined]);
    assert.deepEqual([changeOf('drop.txt')?.saved, changeOf('drop.txt')?.discarded], [false, true], '저장하지 않고 닫으면 버려짐');
    assert.equal(fs.readFileSync(p('drop.txt'), 'utf8'), 'drop\n');

    // 새 파일도 저장하지 않고 닫으면 빈 파일이 남는다. 되돌리면 그 빈 파일을 지우고, 버린 파일은 되돌린 것으로 친다.
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(p('gone.txt')));
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(fs.readFileSync(p('gone.txt'), 'utf8'), '', '닫으면 빈 파일이 남음');
    posted.length = 0;
    await hostCall({ type: 'rewind', turn: 0 });
    assert.ok(!fs.existsSync(p('gone.txt')), '되돌리면 남은 빈 파일을 지운다');
    const notice = posted.find((m) => m.type === 'notice')?.text ?? '';
    assert.match(notice, /되돌린 파일 3개/);
    assert.doesNotMatch(notice, /되돌리지 않은 파일/);
  });

  await test('실행 권한: 원격 설정이 켠 작업만 돌리고, 도구가 없는 작업은 빼며, 자동 모드는 묻지 않고, confirm always면 묻고, 저장하지 않은 수정은 \'저장하고 실행\'으로 묻는다', async () => {
    fs.writeFileSync(p('run-a.txt'), 'run\n');
    // 앞 시험들이 저장하지 않고 남긴 수정이 있으면 run_task가 '저장하고 실행'으로 묻는다(그것도 규칙이다). 여기서는 비우고 시작한다.
    api.changes.clear();
    configExtra = {
      exec: {
        level: 'tasks',
        tasks: [
          { name: 'hello', description: '인사를 찍습니다', command: 'echo run-ok' },
          { name: 'nope', description: '없는 도구', command: 'no-such-tool-xyz', requires: ['no-such-tool-xyz'] },
        ],
      },
    };
    const answers: Array<'run' | 'skip'> = [];
    const sub = api.provider.onDidRequestRun((e) => setTimeout(() => api.provider.answerRun(e.id, answers.shift() ?? 'skip'), 100));
    try {
      // 검토 모드: 개발자가 저장한 코드로 도니 묻지 않는다.
      await api.provider.newChat();
      queue.push({ calls: [['run_task', { name: 'hello' }]] }, { text: '끝' });
      await send('돌려줘');
      const tool = requests.at(-2).tools.find((t: Json) => t.function.name === 'run_task');
      assert.ok(tool, 'run_task를 툴 목록에 넣어야 함');
      assert.deepEqual(tool.function.parameters.properties.name.enum, ['hello'], '도구가 없는 작업은 빼야 함');
      assert.ok(posted.some((m) => m.type === 'notice' && /no-such-tool-xyz/.test(m.text)), '도구가 없다고 개발자에게 알림');
      assert.ok(!posted.some((m) => m.type === 'runConfirm'), '검토 모드는 묻지 않음');
      assert.match(toolResults()[0], /^\{"status":"passed","task":"hello","exit_code":0/);
      assert.match(toolResults()[0], /run-ok/);

      // 모델이 고치고 저장하지 않았으면 검토 모드라도 '저장하고 실행'으로 묻고, 누르면 그 파일을 저장하고 돈다.
      answers.push('run');
      queue.push(
        { calls: [['edit_file', { path: 'run-a.txt', old_string: 'run', new_string: 'RUN' }], ['run_task', { name: 'hello' }]] },
        { text: '끝' },
      );
      await send('고치고 돌려줘');
      const saveAsk = posted.filter((m) => m.type === 'runConfirm');
      assert.deepEqual(saveAsk.map((m) => m.save), [['run-a.txt']], JSON.stringify(toolResults()));
      assert.match(toolResults()[1], /run-ok/);
      assert.equal(fs.readFileSync(p('run-a.txt'), 'utf8'), 'RUN\n', '디스크에 저장됨');
      assert.ok(!(await vscode.workspace.openTextDocument(p('run-a.txt'))).isDirty, '편집기도 저장된 상태');

      // 자동 모드: 고치고 저장하고 돌리는 것까지 맡긴 모드라 묻지 않는다.
      await settingsG.update('editMode', 'auto', vscode.ConfigurationTarget.Global);
      await new Promise((r) => setTimeout(r, 300));
      queue.push({ calls: [['run_task', { name: 'hello' }]] }, { text: '끝' });
      await send('자동으로 돌려줘');
      assert.ok(!posted.some((m) => m.type === 'runConfirm'), '자동 모드는 묻지 않음');
      assert.match(toolResults()[0], /run-ok/);

      // 서버가 confirm: always를 주면 자동 모드라도 매번 묻는다. 건너뛰면 돌리지 않고, 실행을 누르면 돈다.
      configExtra = { exec: { ...configExtra.exec, confirm: 'always' } };
      await api.provider.newChat();
      answers.push('skip', 'run');
      queue.push({ calls: [['run_task', { name: 'hello' }]] }, { calls: [['run_task', { name: 'hello' }]] }, { text: '끝' });
      await send('정책대로 돌려줘');
      const asked = posted.filter((m) => m.type === 'runConfirm');
      assert.equal(asked.length, 2, JSON.stringify({ results: toolResults(), mode: posted.filter((m) => m.type === 'editMode').at(-1) }));
      assert.deepEqual([asked[0].title, asked[0].command], ['작업 hello', 'echo run-ok']);
      assert.deepEqual(
        posted.filter((m) => m.type === 'runConfirmResolved').map((m) => m.answer),
        ['skip', 'run'],
      );
      const [skipped, ran] = toolResults();
      assert.match(skipped, /"status":"not_run","reason":"declined"/);
      assert.match(ran, /run-ok/);
      // 실행 확인 카드는 대화 기록에 남아 다시 열어도 보인다.
      assert.ok(api.provider.convo.transcript.items.some((m: Json) => m.type === 'runConfirmResolved'));
    } finally {
      sub.dispose();
      configExtra = {};
      await settingsG.update('editMode', undefined, vscode.ConfigurationTarget.Global);
      await new Promise((r) => setTimeout(r, 300));
      await api.provider.newChat();
    }
  });

  await test('호스트가 처리하는 패널 메시지는 규격 문서의 "화면 → 호스트" 표와 같다', async () => {
    const root = path.join(__dirname, '../..');
    const handled = ((api.provider as Json).router.types() as string[]).slice().sort();
    assert.deepEqual(handled, [...new Set(panelToHostTypes(root))].sort());
  });

  await test('실제 웹뷰: 패널 스크립트가 CSP 아래에서 모두 실려 화면이 ready를 보낸다', async () => {
    // 화면이 ready를 보내면 호스트가 상태를 다시 보낸다(다시 그리기). 그 가운데 agent는 다른 때는 설정을 바꿔야만 나간다.
    const redrawn = new Promise<void>((resolve) => {
      const sub = api.provider.onDidPost((m) => {
        if (m.type === 'agent') {
          sub.dispose();
          resolve();
        }
      });
    });
    await vscode.commands.executeCommand('codeAgent.chat.focus');
    // 앞의 시험이 이미 패널을 열었을 수 있으니 웹뷰를 다시 불러 스크립트를 처음부터 싣게 한다.
    await vscode.commands.executeCommand('workbench.action.webview.reloadWebviewAction');
    const timeout = new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 15000));
    assert.notEqual(await Promise.race([redrawn, timeout]), 'timeout', '패널이 ready를 보내지 않음(스크립트가 실리지 않았거나 오류)');
  });

  await test('새 대화는 시스템 프롬프트부터 다시 시작한다', async () => {
    api.provider.newChat();
    queue.push({ text: '새로 시작' });
    await send('처음');
    const msgs = requests.at(-1).messages;
    assert.deepEqual(msgs.map((m: Json) => m.role), ['system', 'user']);
  });

  server.close();
  console.log(`\n통합 테스트 (VS Code ${vscode.version})\n${lines.join('\n')}\n`);
  if (failed) throw new Error(`${failed}개 실패`);
}
