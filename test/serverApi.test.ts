// 서버 API 명세(docs/server-api.md)가 코드와 같은지 본다.
// 문서의 요청·응답 예시를 작은 HTTP 서버로 실제 클라이언트 코드(streamChat, fetchSkill*, McpClient, resolveConfig)에 돌려,
// 확장이 문서대로 보내고 문서대로 읽는지 확인한다. 문서 안 링크가 가리키는 제목이 있는지도 본다.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { LlmError, streamChat } from '../src/core/llm';
import { MCP_META_VERSION_KEY, MCP_PROTOCOL_VERSION, McpClient, resultText, toAgentTools, type McpToolInfo } from '../src/core/mcp';
import { contextWindowOf, REMOTE_CONFIG_KEYS, resolveConfig } from '../src/core/settings';
import { fetchSkillBody, fetchSkillIndex, parseSkillIndex } from '../src/core/skills';
import type { ChatMessage, ToolSpec } from '../src/core/types';
import { markedBlocks, serverApiText, serverSpecToolNames, remoteConfigFormatTable } from './protocolDoc';

const root = path.join(__dirname, '..', '..');
const doc = serverApiText(root);
const blocks = (mark: string) => markedBlocks(doc, mark);
const json = (mark: string) => blocks(mark).map((b) => JSON.parse(b) as Record<string, unknown>);

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** 요청을 받아 두고, 정해 둔 답을 돌려주는 작은 서버 */
function fakeServer() {
  const seen: Seen[] = [];
  let reply: (req: Seen, res: http.ServerResponse) => void = (_q, res) => res.writeHead(404).end();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const s = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body };
      seen.push(s);
      reply(s, res);
    });
  });
  return {
    seen,
    server,
    answer(fn: typeof reply) {
      reply = fn;
      seen.length = 0;
    },
    get base() {
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    },
  };
}

/** GitHub가 제목으로 만드는 앵커 */
function slug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
    .replace(/ /g, '-');
}

function anchors(md: string): Set<string> {
  const out = new Set<string>();
  const count = new Map<string, number>();
  let fenced = false;
  for (const line of md.split('\n')) {
    if (line.startsWith('```')) fenced = !fenced;
    const m = !fenced && line.match(/^#{1,6} (.+)$/);
    if (!m) continue;
    const base = slug(m[1]);
    const n = count.get(base) ?? 0;
    count.set(base, n + 1);
    out.add(n ? `${base}-${n}` : base);
  }
  return out;
}

describe('서버 API 명세', () => {
  const fake = fakeServer();
  before(() => new Promise<void>((r) => fake.server.listen(0, '127.0.0.1', r)));
  after(() => fake.server.close());

  it('원격 설정 형식 표는 코드가 읽는 키를 모두 한 번씩 담고, 형식이 스키마와 같다', () => {
    const schema = JSON.parse(readFileSync(path.join(root, 'docs/remote-config.schema.json'), 'utf8')) as {
      properties: Record<string, { type?: string; enum?: string[]; items?: { type?: string }; minimum?: number; exclusiveMinimum?: number }>;
    };
    const rows = remoteConfigFormatTable(root);
    const keys = rows.flatMap((r) => r.keys);
    assert.deepEqual([...keys].sort(), [...REMOTE_CONFIG_KEYS].sort());
    for (const { format, keys: ks } of rows) {
      for (const k of ks) {
        const p = schema.properties[k];
        if (format.startsWith('글 목록')) assert.equal(p.type, 'array', k);
        else if (format.includes('가운데 하나')) assert.ok(p.enum && p.enum.every((v) => format.includes(`\`${v}\``)), k);
        else if (format.startsWith('글')) assert.equal(p.type, 'string', k);
        else if (format.startsWith('양수')) assert.ok(p.type === 'number' && p.exclusiveMinimum === 0, k);
        else if (format.startsWith('0 이상 정수')) assert.ok(p.type === 'integer' && p.minimum === 0, k);
        else if (format.startsWith('객체 목록')) assert.ok(p.type === 'array' && (p.items as { type?: string } | undefined)?.type === 'object', k);
        else if (format.startsWith('객체')) assert.equal(p.type, 'object', k);
        else assert.fail(`모르는 형식: ${format}`);
      }
    }
  });

  it('C1: 토큰만 붙이고 대화 ID 헤더·확장의 User-Agent는 붙이지 않는다', async () => {
    fake.answer((_q, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}'));
    await resolveConfig({ llmUrl: fake.base, configUrl: `${fake.base}/config`, model: 'm', sessionHeader: 'x-session-id' }, 'tok');
    const c1 = fake.seen.find((s) => s.url === '/config');
    assert.ok(c1);
    assert.equal(c1.method, 'GET');
    assert.equal(c1.headers.authorization, 'Bearer tok');
    assert.equal(c1.headers['x-session-id'], undefined);
    assert.ok(!String(c1.headers['user-agent'] ?? '').startsWith('policy-based-code-agent'));
  });

  it('L1: 모델 목록 예시에서 모델 이름과 크기를 읽는다', () => {
    const [ex] = json('모델 목록 예시') as Array<{ data: Array<{ id: string }> }>;
    assert.ok(ex.data.length > 0);
    for (const m of ex.data) {
      assert.equal(typeof m.id, 'string');
      assert.ok(contextWindowOf(m) > 0, `${m.id}의 크기를 읽지 못함`);
    }
  });

  it('L2: 요청 예시는 확장이 보내는 본문과 같고, 헤더도 문서대로 간다', async () => {
    const [ex] = json('모델 요청 예시') as Array<{ model: string; messages: ChatMessage[]; tools: ToolSpec[] }>;
    const [firstStream] = blocks('모델 응답 예시');
    fake.answer((_q, res) => res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(`${firstStream}\n`));
    await streamChat(
      { baseUrl: fake.base, model: ex.model, token: 'tok', idleTimeoutMs: 5000, headers: { 'x-session-id': 'code-agent-1' }, userAgent: 'policy-based-code-agent/0.2.0' },
      ex.messages,
      ex.tools,
    );
    const [req] = fake.seen;
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    assert.deepEqual(JSON.parse(req.body), ex, '문서의 요청 본문과 다름');
    for (const [name, value] of [
      ['authorization', 'Bearer tok'],
      ['content-type', 'application/json'],
      ['accept', 'text/event-stream'],
      ['user-agent', 'policy-based-code-agent/0.2.0'],
      ['x-session-id', 'code-agent-1'],
    ]) {
      assert.equal(req.headers[name], value, name);
    }
    assert.ok(doc.includes('Accept: text/event-stream'));
    // 문서의 요청 예시는 OpenAI 차례 규칙을 지킨다: tool_calls마다 같은 id의 tool 메시지
    const callIds = ex.messages.flatMap((m) => (m.role === 'assistant' ? (m.tool_calls ?? []).map((c) => c.id) : []));
    const resultIds = ex.messages.flatMap((m) => (m.role === 'tool' ? [m.tool_call_id] : []));
    assert.deepEqual(resultIds, callIds);
  });

  it('L2: 스트림 예시를 확장이 읽으면 글, 툴 호출, 사용량이 나온다', async () => {
    const streams = blocks('모델 응답 예시');
    assert.equal(streams.length, 2, '스트림 예시는 글 하나, 툴 호출 하나');
    const results = [];
    for (const body of streams) {
      fake.answer((_q, res) => res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(`${body}\n`));
      results.push(await streamChat({ baseUrl: fake.base, model: 'm', idleTimeoutMs: 5000 }, [{ role: 'user', content: 'x' }], []));
    }
    const [text, call] = results;
    assert.ok(text.content.length > 0);
    assert.equal(text.toolCalls.length, 0);
    assert.ok(text.usage?.prompt_tokens && text.usage.prompt_tokens_details?.cached_tokens);
    assert.equal(call.content, '');
    assert.equal(call.toolCalls.length, 1);
    assert.equal(call.toolCalls[0].id, 'call_01');
    assert.equal(call.toolCalls[0].function.name, 'grep');
    assert.deepEqual(JSON.parse(call.toolCalls[0].function.arguments), { pattern: 'cancelOrder\\(' });
    assert.ok(call.usage?.completion_tokens);
  });

  it('L2: 스트리밍 없는 JSON 예시도 같은 결과로 읽는다', async () => {
    const [body] = blocks('모델 응답 예시 (JSON)');
    fake.answer((_q, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(body));
    const r = await streamChat({ baseUrl: fake.base, model: 'm', idleTimeoutMs: 5000 }, [{ role: 'user', content: 'x' }], []);
    assert.equal(r.toolCalls.length, 1);
    assert.equal(r.toolCalls[0].id, 'call_01');
    assert.deepEqual(JSON.parse(r.toolCalls[0].function.arguments), { path: 'src/order/OrderService.java' });
    assert.ok(r.usage?.total_tokens);
  });

  it('L2: 403 policy 예시를 확장이 정책 차단으로 읽는다', async () => {
    const block = doc.match(/```json\n(\{ "error": \{ "type": "policy"[^\n]*)\n```/)?.[1];
    assert.ok(block, '문서에 403 policy 예시가 없음');
    fake.answer((_q, res) => res.writeHead(403, { 'Content-Type': 'application/json' }).end(block));
    const e = await streamChat({ baseUrl: fake.base, model: 'm', idleTimeoutMs: 5000 }, [{ role: 'user', content: 'x' }], []).then(
      () => assert.fail('403인데 성공함'),
      (err: unknown) => err,
    );
    assert.ok(e instanceof LlmError);
    assert.equal(e.status, 403);
    assert.equal(e.type, 'policy');
    assert.equal(e.serverMessage, (JSON.parse(block) as { error: { message: string } }).error.message);
  });

  it('L2: 스트림 중간의 error 조각은 그 메시지로 오류가 된다', async () => {
    fake.answer((_q, res) =>
      res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end('data: {"choices":[{"index":0,"delta":{"content":"a"}}]}\n\ndata: {"error":{"message":"모델 서버가 끊겼습니다"}}\n\n'),
    );
    await assert.rejects(
      streamChat({ baseUrl: fake.base, model: 'm', idleTimeoutMs: 5000 }, [{ role: 'user', content: 'x' }], []),
      (e: unknown) => e instanceof LlmError && e.status === undefined && e.message.includes('모델 서버가 끊겼습니다'),
    );
  });

  it('S1·S2: 예시를 그대로 받고, Accept와 헤더가 문서대로 간다', async () => {
    const [index] = json('스킬 목록 예시') as Array<{ version: string; skills: Array<{ name: string }> }>;
    const parsed = parseSkillIndex(index);
    assert.equal(parsed.version, index.version);
    assert.equal(parsed.skills.length, index.skills.length, '예시의 스킬이 규칙에 맞지 않아 빠짐');

    fake.answer((q, res) =>
      q.url === '/skills'
        ? res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(index))
        : res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' }).end('# 본문'),
    );
    const o = { token: 'tok', headers: { 'x-session-id': 'code-agent-1' }, userAgent: 'policy-based-code-agent/0.2.0', timeoutMs: 5000 };
    await fetchSkillIndex(`${fake.base}/skills`, o);
    assert.equal(await fetchSkillBody(`${fake.base}/skills`, index.skills[0].name, o), '# 본문');
    const [s1, s2] = fake.seen;
    assert.equal(s2.url, `/skills/${index.skills[0].name}`);
    for (const s of [s1, s2]) {
      assert.equal(s.method, 'GET');
      assert.equal(s.headers.authorization, 'Bearer tok');
      assert.equal(s.headers['x-session-id'], 'code-agent-1');
      assert.equal(s.headers['user-agent'], 'policy-based-code-agent/0.2.0');
      assert.ok(doc.includes(`Accept: ${s.headers.accept}`), `문서에 Accept: ${s.headers.accept}가 없음`);
    }

    fake.answer((_q, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"content":"# JSON 본문"}'));
    assert.equal(await fetchSkillBody(`${fake.base}/skills`, index.skills[0].name, o), '# JSON 본문');
  });

  it('M1·M2: 요청 예시와 같은 본문·헤더를 보내고, 응답 예시를 문서대로 읽는다', async () => {
    const [listReq, callReq] = json('MCP 요청 예시') as Array<{ method: string; params: Record<string, unknown> }>;
    const [listRes] = json('MCP 툴 목록 예시') as Array<{ result: { tools: McpToolInfo[] } }>;
    const [callRes] = json('MCP 툴 결과 예시') as Array<{ result: unknown }>;
    fake.answer((q, res) => {
      const { id, method } = JSON.parse(q.body) as { id: number; method: string };
      const r = method === 'tools/list' ? listRes : callRes;
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ...r, id }));
    });
    const client = new McpClient(`${fake.base}/mcp`, { token: 'tok', headers: { 'x-session-id': 'code-agent-1' }, userAgent: 'policy-based-code-agent/0.2.0', timeoutMs: 5000 });
    const tools = await client.listTools();
    const params = callReq.params as { name: string; arguments: Record<string, unknown> };
    const out = await client.callTool(params.name, params.arguments);

    const [s1, s2] = fake.seen;
    for (const [s, ex] of [
      [s1, listReq],
      [s2, callReq],
    ] as const) {
      const body = JSON.parse(s.body) as { jsonrpc: string; id: unknown; method: string; params: unknown };
      assert.equal(body.jsonrpc, '2.0');
      assert.equal(typeof body.id, 'number');
      assert.equal(body.method, ex.method);
      assert.deepEqual(body.params, ex.params);
      assert.equal(s.headers['mcp-protocol-version'], MCP_PROTOCOL_VERSION);
      assert.equal(s.headers['mcp-method'], ex.method);
      assert.equal(s.headers.accept, 'application/json, text/event-stream');
      assert.equal(s.headers.authorization, 'Bearer tok');
      assert.equal(s.headers['x-session-id'], 'code-agent-1');
    }
    assert.equal(s1.headers['mcp-name'], undefined);
    assert.equal(s2.headers['mcp-name'], params.name);
    assert.ok(doc.includes(`MCP-Protocol-Version: ${MCP_PROTOCOL_VERSION}`));
    assert.ok(doc.includes(`"${MCP_META_VERSION_KEY}": "${MCP_PROTOCOL_VERSION}"`));

    // 예시 툴은 확장의 툴 이름과 겹치지 않아 빠지지 않는다
    const { skipped } = toAgentTools(client, tools, new Set([...serverSpecToolNames(root)]));
    assert.deepEqual(skipped, []);
    assert.equal(out.isError, false);
    assert.equal(out.text, resultText(callRes.result).text);
    assert.ok(out.text.length > 0);
  });

  it('M1·M2: SSE로 답해도 id가 맞는 응답을 찾는다', async () => {
    const [callRes] = json('MCP 툴 결과 예시');
    fake.answer((q, res) => {
      const { id } = JSON.parse(q.body) as { id: number };
      res
        .writeHead(200, { 'Content-Type': 'text/event-stream' })
        .end(
          `data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}\n\n` +
            `data: ${JSON.stringify({ ...callRes, id })}\n\n`,
        );
    });
    const client = new McpClient(`${fake.base}/mcp`, { timeoutMs: 5000 });
    const r = await client.callTool('io_search_service', { keyword: '주문취소' });
    assert.equal(r.text, resultText((callRes as { result: unknown }).result).text);
  });

  it('문서 안 링크(server-api, server-spec, README)가 가리키는 제목이 있다', () => {
    const files: Record<string, string> = {
      'docs/server-api.md': doc,
      'docs/server-spec.md': readFileSync(path.join(root, 'docs/server-spec.md'), 'utf8'),
      'README.md': readFileSync(path.join(root, 'README.md'), 'utf8'),
    };
    const targets: Record<string, Set<string>> = Object.fromEntries(Object.entries(files).map(([f, t]) => [f, anchors(t)]));
    for (const [file, text] of Object.entries(files)) {
      for (const m of text.matchAll(/\]\(((?:docs\/)?(?:server-api|server-spec)\.md)?#([^)\s]+)\)/g)) {
        const target = m[1] ? (m[1].startsWith('docs/') ? m[1] : `docs/${m[1]}`) : file;
        assert.ok(targets[target]?.has(decodeURIComponent(m[2])), `${file}: ${m[0]}의 제목이 ${target}에 없음`);
      }
    }
  });

  it('요약 표의 요청 ID마다 장이 있다', () => {
    for (const id of ['C1', 'L1', 'L2', 'S1', 'S2', 'M1', 'M2']) {
      assert.ok(new RegExp(`^## \\d+\\. .*${id}`, 'm').test(doc), `${id}의 장이 없음`);
    }
  });
});
