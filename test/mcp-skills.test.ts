import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { buildSystemPrompt } from '../src/core/harness';
import { MCP_META_VERSION_KEY, MCP_PROTOCOL_VERSION, McpClient, parseSseResponse, resultText, toAgentTools } from '../src/core/mcp';
import { fetchSkillBody, fetchSkillIndex, isSkillName, loadSkillTool, parseSkillIndex } from '../src/core/skills';

interface Seen {
  method?: string;
  headers: http.IncomingHttpHeaders;
  body: any;
}

let base = '';
const seen: Seen[] = [];
let sse = false;

const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const json = (status: number, obj: unknown) =>
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(obj));
    if (req.url === '/skills') {
      seen.push({ headers: req.headers, body: null });
      return json(200, {
        version: 'v7',
        skills: [
          { name: 'commit-message', description: '커밋 메시지 형식' },
          { name: 'Bad Name', description: '규칙에 안 맞는 이름' },
          { name: 'commit-message', description: '중복' },
          { name: 'no-description' },
        ],
      });
    }
    if (req.url === '/skills/commit-message') return res.writeHead(200, { 'Content-Type': 'text/markdown' }).end('# 커밋\n본문');
    if (req.url === '/skills/as-json') return json(200, { content: 'JSON 본문' });
    if (req.url?.startsWith('/skills/')) return json(404, { error: 'none' });
    if (req.url !== '/mcp') return json(404, {});

    const msg = JSON.parse(raw);
    seen.push({ method: msg.method, headers: req.headers, body: msg });
    const reply = (result: unknown) => {
      const out = { jsonrpc: '2.0', id: msg.id, result };
      if (!sse) return json(200, out);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} })}\n\n`);
      res.end(`event: message\ndata: ${JSON.stringify(out)}\n\n`);
    };
    if (msg.method === 'tools/list') {
      if (!msg.params.cursor) {
        return reply({
          tools: [
            { name: 'io_search', title: 'IO 검색', description: '검색', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
            { name: 'read_file', description: '로컬 툴과 이름이 겹침' },
          ],
          nextCursor: 'p2',
        });
      }
      return reply({ tools: [{ name: 'bad name!', description: '규격에 안 맞는 이름' }, { name: 'io_get' }] });
    }
    if (msg.method === 'tools/call') {
      const { name, arguments: args } = msg.params;
      if (name === 'io_search') return reply({ content: [{ type: 'text', text: `찾음: ${args.q}` }, { type: 'image', data: 'xx' }] });
      if (name === 'io_get') return reply({ content: [{ type: 'text', text: '없는 ID' }], isError: true });
      return json(200, { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `없는 툴: ${name}` } });
    }
    json(200, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'no' } });
  });
});

before(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const opts = { token: 'tok', headers: { 'x-session': 's1' }, userAgent: 'test/1', timeoutMs: 5000 };
const signal = new AbortController().signal;

describe('MCP 클라이언트', () => {
  it('tools/list를 쪽마다 이어 받고, 요청마다 프로토콜 버전·인증·세션을 싣는다', async () => {
    seen.length = 0;
    const tools = await new McpClient(`${base}/mcp`, opts).listTools();
    assert.deepEqual(
      tools.map((t) => t.name),
      ['io_search', 'read_file', 'bad name!', 'io_get'],
    );
    assert.equal(seen.length, 2);
    const h = seen[0].headers;
    assert.equal(h['mcp-protocol-version'], MCP_PROTOCOL_VERSION);
    assert.equal(h['mcp-method'], 'tools/list');
    assert.equal(h.authorization, 'Bearer tok');
    assert.equal(h['x-session'], 's1');
    assert.equal(h['user-agent'], 'test/1');
    assert.equal(seen[0].body.params._meta[MCP_META_VERSION_KEY], MCP_PROTOCOL_VERSION);
    assert.equal(seen[1].body.params.cursor, 'p2');
  });

  it('툴로 바꿀 때 겹치거나 규격에 안 맞는 이름은 빼고, 호출 결과를 글로 돌려준다', async () => {
    const client = new McpClient(`${base}/mcp`, opts);
    const { tools, skipped } = toAgentTools(client, await client.listTools(), new Set(['read_file']));
    assert.deepEqual(
      tools.map((t) => t.name),
      ['io_search', 'io_get'],
    );
    assert.deepEqual(skipped, ['read_file', 'bad name!']);
    assert.deepEqual(tools[1].parameters, { type: 'object', properties: {} });
    assert.equal(tools[1].description, 'io_get');

    seen.length = 0;
    assert.equal(await tools[0].run({ q: '주문' }, signal), '찾음: 주문\n(image 내용은 글로 받을 수 없어 뺐습니다)');
    assert.equal(seen[0].headers['mcp-name'], 'io_search');
    await assert.rejects(tools[1].run({}, signal), /없는 ID/);
  });

  it('SSE로 온 응답도 읽는다', async () => {
    sse = true;
    try {
      const r = await new McpClient(`${base}/mcp`, opts).callTool('io_search', { q: 'a' });
      assert.deepEqual(r, { text: '찾음: a\n(image 내용은 글로 받을 수 없어 뺐습니다)', isError: false });
    } finally {
      sse = false;
    }
  });

  it('JSON-RPC 오류와 HTTP 오류를 알린다', async () => {
    const client = new McpClient(`${base}/mcp`, opts);
    await assert.rejects(client.callTool('nope', {}), /MCP 오류: 없는 툴: nope/);
    await assert.rejects(new McpClient(`${base}/nowhere`, opts).listTools(), /404/);
  });

  it('결과 글 만들기', () => {
    assert.deepEqual(resultText({ structuredContent: { a: 1 } }), { text: '{"a":1}', isError: false });
    assert.deepEqual(resultText({ content: [] }), { text: '(빈 결과)', isError: false });
    assert.equal(resultText({ content: [{ type: 'resource', resource: { text: '자료' } }] }).text, '자료');
    assert.throws(() => parseSseResponse('data: {"id":9}\n\n', 1), /찾지 못했습니다/);
  });
});

describe('스킬', () => {
  it('목록에서 규칙에 맞는 것만 받는다', async () => {
    seen.length = 0;
    const idx = await fetchSkillIndex(`${base}/skills/`, opts);
    assert.deepEqual(idx, { version: 'v7', skills: [{ name: 'commit-message', description: '커밋 메시지 형식' }] });
    assert.equal(seen[0].headers.authorization, 'Bearer tok');
    assert.deepEqual(parseSkillIndex(null), { version: undefined, skills: [] });
    assert.equal(isSkillName('../x'), false);
    assert.equal(isSkillName('a-b-1'), true);
  });

  it('시스템 프롬프트에는 이름과 설명만 넣는다', () => {
    const p = buildSystemPrompt({ workspaceName: 'w', skills: [{ name: 'commit-message', description: '커밋\n형식' }] });
    assert.match(p, /## 스킬\n/);
    assert.match(p, /- commit-message: 커밋 형식/);
    assert.doesNotMatch(buildSystemPrompt({ workspaceName: 'w', skills: [] }), /## 스킬/);
  });

  it('본문은 글이나 JSON으로 받고, 이상한 이름은 보내지 않는다', async () => {
    assert.equal(await fetchSkillBody(`${base}/skills`, 'commit-message', opts), '# 커밋\n본문');
    assert.equal(await fetchSkillBody(`${base}/skills`, 'as-json', opts), 'JSON 본문');
    await assert.rejects(fetchSkillBody(`${base}/skills`, 'missing', opts), /404/);
    await assert.rejects(fetchSkillBody(`${base}/skills`, '../etc', opts), /잘못된 스킬 이름/);
  });

  it('load_skill은 목록에 있는 스킬만, 한 대화에서 한 번만 받는다', async () => {
    let fetched = 0;
    const tool = loadSkillTool([{ name: 'commit-message', description: 'd' }], async (name) => {
      fetched++;
      return `본문 ${name}`;
    });
    assert.equal(await tool.run({ name: 'commit-message' }, signal), '# 스킬: commit-message\n\n본문 commit-message');
    await tool.run({ name: 'commit-message' }, signal);
    assert.equal(fetched, 1);
    await assert.rejects(tool.run({ name: 'other' }, signal), /없는 스킬입니다: other. 쓸 수 있는 스킬: commit-message/);
  });
});
