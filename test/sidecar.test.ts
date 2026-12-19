// 사이드카(src/sidecar)를 실제 Node 프로세스로 띄우고, 이 시험이 IDE(이클립스 플러그인) 역할을 한다.
// 모델은 가짜 LLM 서버가 맡는다: 첫 요청에는 read_file 툴 호출, 둘째 요청에는 답을 준다.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, before, describe, it } from 'node:test';
import { pickSettings } from '../src/sidecar/remoteIde';
import { RpcError, RpcPeer } from '../src/sidecar/rpc';

describe('사이드카 JSON-RPC', () => {
  /** 두 RpcPeer를 파이프로 잇는다. */
  function pair() {
    const ab = new PassThrough();
    const ba = new PassThrough();
    const errors: string[] = [];
    const a = new RpcPeer(ba, ab, (m) => errors.push(m));
    const b = new RpcPeer(ab, ba, (m) => errors.push(m));
    return { a, b, ab, ba, errors };
  }

  it('요청·응답·오류·알림이 오가고, 모르는 요청은 오류로 답한다', async () => {
    const { a, b, errors } = pair();
    const seen: unknown[] = [];
    b.onRequest('add', (p) => Number(p.x) + Number(p.y))
      .onRequest('fail', () => {
        throw new Error('안 됨');
      })
      .onNotification('note', (p) => seen.push(p.text));
    assert.equal(await a.request('add', { x: 2, y: 3 }), 5);
    await assert.rejects(a.request('fail'), (e: unknown) => e instanceof RpcError && e.message === '안 됨');
    await assert.rejects(a.request('nope'), (e: unknown) => e instanceof RpcError && e.code === -32601);
    a.notify('note', { text: '줄바꿈\n과 "따옴표"와 \u2028' });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(seen, ['줄바꿈\n과 "따옴표"와 \u2028']);
    assert.deepEqual(errors, []);
  });

  it('조각난 줄도 모아 읽고, JSON이 아닌 줄은 버리고 알린다', async () => {
    const out = new PassThrough();
    const input = new PassThrough();
    const errors: string[] = [];
    const peer = new RpcPeer(input, out, (m) => errors.push(m));
    const got: unknown[] = [];
    peer.onNotification('n', (p) => got.push(p.v));
    input.write('{"jsonrpc":"2.0","method":"n","par');
    input.write('ams":{"v":1}}\n이건 JSON이 아님\n{"jsonrpc":"2.0","method":"n","params":{"v":2}}\n');
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(got, [1, 2]);
    assert.equal(errors.length, 1);
  });

  it('연결이 끊기면 기다리던 요청은 오류로 끝나고, 취소한 요청은 바로 끝난다', async () => {
    const { a, b, ab, ba } = pair();
    b.onRequest('slow', () => new Promise(() => undefined));
    const ctl = new AbortController();
    const cancelled = a.request('slow', {}, ctl.signal);
    ctl.abort();
    await assert.rejects(cancelled);
    const waiting = a.request('slow');
    ba.end();
    await assert.rejects(waiting, /끊겼습니다/);
    ab.end();
  });
});

describe('사이드카 설정 받기(pickSettings)', () => {
  it('글로 온 값(이클립스 환경설정)을 제 종류로 바꾸고, 모르는 키와 빈 숫자는 뺀다', () => {
    assert.deepEqual(
      pickSettings({
        llmUrl: 'http://x',
        maxIterations: ' 12 ',
        requestTimeoutSec: '',
        conversationCompression: 'true',
        blockedPaths: '**/a\r\n\n  **/b  \n',
        disabledTools: '',
        unknown: 'x',
        model: null,
      }),
      { llmUrl: 'http://x', blockedPaths: ['**/a', '**/b'], disabledTools: [], maxIterations: 12, conversationCompression: true },
    );
  });

  it('제 종류로 온 값은 그대로 두고, 읽을 수 없는 글은 그대로 넘겨 core가 기본값으로 바꾸게 한다', () => {
    assert.deepEqual(pickSettings({ maxIterations: 7, blockedPaths: ['x'], conversationCompression: 'yes', contextTrimTokens: 'many' }), {
      blockedPaths: ['x'],
      maxIterations: 7,
      conversationCompression: 'yes',
      contextTrimTokens: 'many',
    });
    assert.deepEqual(pickSettings(null), {});
  });
});

describe('사이드카 프로세스: IDE 역할로 질문 하나 끝까지', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-ws-'));
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-store-'));
  fs.writeFileSync(path.join(root, 'hello.txt'), '안녕하세요\n');
  fs.writeFileSync(path.join(root, 'secret.txt'), '비밀\n');

  /** 가짜 LLM이 받은 요청 본문 */
  const llmBodies: Array<{ messages: Array<{ role: string; content?: string }> }> = [];
  const llm = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'test-model' }] }));
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      llmBodies.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const events =
        llmBodies.length === 1
          ? [
              {
                choices: [
                  {
                    delta: {
                      role: 'assistant',
                      tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"hello.txt"}' } }],
                    },
                  },
                ],
              },
              { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
            ]
          : [{ choices: [{ delta: { content: '인사말이 들어 있습니다.' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }];
      for (const e of events) res.write(`data: ${JSON.stringify(e)}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });

  let child: ChildProcess;
  let ide: RpcPeer;
  const posts: Array<Record<string, unknown>> = [];
  const logs: string[] = [];
  const reads: string[] = [];
  const stderr: string[] = [];
  const protocolErrors: string[] = [];

  /** 화면으로 온 메시지 중 조건에 맞는 것을 기다린다. */
  async function waitPost(pred: (m: Record<string, unknown>) => boolean, from = 0, ms = 10_000): Promise<Record<string, unknown>> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const hit = posts.slice(from).find(pred);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`화면 메시지를 기다리다 시간 초과. 받은 것: ${posts.map((m) => m.type).join(', ')}\n로그: ${logs.join('\n')}\nstderr: ${stderr.join('')}`);
  }

  before(async () => {
    await new Promise<void>((r) => llm.listen(0, '127.0.0.1', r));
    const llmUrl = `http://127.0.0.1:${(llm.address() as AddressInfo).port}`;
    child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'sidecar', 'main.js')], { stdio: ['pipe', 'pipe', 'pipe'] });
    child.stderr!.on('data', (d) => stderr.push(String(d)));
    ide = new RpcPeer(child.stdout!, child.stdin!, (m) => protocolErrors.push(m));
    ide
      .onNotification('panel/post', (p) => posts.push(p.message as Record<string, unknown>))
      .onNotification('log', (p) => logs.push(`${p.level}: ${p.text}`))
      .onRequest('token/get', () => ({ token: 'test-token' }))
      .onRequest('doc/read', (p) => {
        reads.push(String(p.abs));
        return { text: fs.readFileSync(String(p.abs), 'utf8') };
      })
      .onRequest('doc/openText', () => ({ text: null }))
      .onRequest('problems/list', () => ({ problems: [] }))
      .onRequest('problems/settle', () => ({}));
    const r = await ide.request<{ protocol: number }>('initialize', {
      ide: 'test',
      version: '0.0.0',
      folder: { name: 'ws', root },
      storageDir: storage,
      settings: { llmUrl, model: 'test-model', blockedPaths: ['secret.txt'], editMode: 'review' },
    });
    assert.equal(r.protocol, 1);
  });

  after(async () => {
    await ide.request('shutdown').catch(() => undefined);
    await new Promise((r) => (child.exitCode !== null ? r(undefined) : child.once('exit', r)));
    llm.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(storage, { recursive: true, force: true });
  });

  it('화면이 ready를 보내면 지금 상태를 그린다', async () => {
    ide.notify('panel/message', { message: { type: 'ready' } });
    await waitPost((m) => m.type === 'busy' && m.busy === false);
    await waitPost((m) => m.type === 'editMode' && m.mode === 'review');
    await waitPost((m) => m.type === 'context' && m.file === null);
  });

  it('현재 편집기는 알림으로 받고, 막힌 경로는 이름도 보내지 않는다', async () => {
    let from = posts.length;
    ide.notify('editor/changed', { editor: { abs: path.join(root, 'hello.txt'), languageId: 'plaintext', line: 1, dirty: false, selections: [] }, openFiles: [] });
    const ctx = await waitPost((m) => m.type === 'context', from);
    assert.equal((ctx.file as { path: string }).path, 'hello.txt');
    from = posts.length;
    ide.notify('editor/changed', { editor: { abs: path.join(root, 'secret.txt'), languageId: 'plaintext', line: 1, dirty: false, selections: [] }, openFiles: [] });
    const blocked = await waitPost((m) => m.type === 'context', from);
    assert.equal(blocked.file, null);
    assert.ok(!JSON.stringify(posts.slice(from)).includes('secret'), '막힌 파일 이름이 화면에 가지 않음');
  });

  it('질문 → 모델의 read_file → IDE에 파일 내용을 묻고 → 답을 화면에 그린다', async () => {
    const from = posts.length;
    ide.notify('panel/message', { message: { type: 'send', text: 'hello.txt에 뭐가 있어?', context: false } });
    await waitPost((m) => m.type === 'turnEnd', from, 20_000);
    const types = posts.slice(from).map((m) => m.type);
    assert.ok(types.includes('user') && types.includes('toolStart') && types.includes('delta'), types.join(','));
    const toolEnd = posts.slice(from).find((m) => m.type === 'toolEnd');
    assert.match(String(toolEnd?.result), /안녕하세요/);
    assert.deepEqual(reads, [path.join(root, 'hello.txt')], '파일 내용은 IDE(편집기 내용)에서 받는다');
    // 둘째 요청에 툴 결과가 실려 갔다.
    assert.equal(llmBodies.length, 2);
    assert.ok(llmBodies[1].messages.some((m) => m.role === 'tool' && String(m.content).includes('안녕하세요')));
    assert.ok(!types.includes('error'), JSON.stringify(posts.slice(from).filter((m) => m.type === 'error')));
    // 대화는 IDE가 준 저장 폴더에 남는다.
    const saved = fs.readdirSync(path.join(storage, 'sessions'));
    assert.ok(saved.some((f) => f.endsWith('.json')), saved.join(','));
  });

  it('stdout에는 프로토콜만 나온다(콘솔 출력이 섞이지 않는다)', () => {
    assert.deepEqual(protocolErrors, []);
  });
});
