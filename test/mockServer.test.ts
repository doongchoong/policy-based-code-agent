// 모의 서버(scripts/mock-llm.mjs)를 자식 프로세스로 띄워 확장의 streamChat으로 부른다.
// - UPSTREAM 모델의 답을 실제 게이트웨이처럼 검사하는지(서버 규격 7장 5번). 가짜 UPSTREAM을 띄운다.
// - 각본 모델이 업무 프로필로 좁힌 스킬 목록을 따르는지.
// - MCP 툴 본보기(용어 사전·DB 스키마)가 이름을 지어내지 않고 구조만 주는지, 각본 모델이 그 툴로 답하는지.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { LlmError, streamChat } from '../src/core/llm';
import { McpClient } from '../src/core/mcp';
import type { ChatMessage } from '../src/core/types';

const root = path.join(__dirname, '..', '..');

/** 모의 서버를 빈 포트로 띄우고 주소를 기다린다. */
async function startMock(env: Record<string, string>): Promise<{ proc: ChildProcess; url: string }> {
  const proc = spawn(process.execPath, [path.join(root, 'scripts', 'mock-llm.mjs')], {
    env: { ...process.env, PORT: '0', POLICY: '', ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const url = await new Promise<string>((resolve, reject) => {
    let out = '';
    proc.stdout!.on('data', (c) => {
      out += String(c);
      const m = /모의 서버: (http:\/\/127\.0\.0\.1:\d+)/.exec(out);
      if (m) resolve(m[1]);
    });
    proc.on('exit', (code) => reject(new Error(`모의 서버가 끝났습니다(${code}): ${out}`)));
  });
  return { proc, url };
}

/** 질문 글로 고르는 가짜 모델의 답 */
function reply(content: string): { json?: unknown; chunks?: unknown[] } {
  const callChunks = (...names: string[]) => [
    { choices: [{ index: 0, delta: { content: '먼저 볼게요' } }] },
    ...names.flatMap((name, i) => [
      { choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: `c${i}`, function: { name, arguments: '' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: i, function: { arguments: '{}' } }] } }] },
    ]),
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
  ];
  if (content === 'glob') return { chunks: callChunks('glob') };
  if (content === 'shell') return { chunks: callChunks('glob', 'run_shell') };
  if (content === 'split') {
    // 이름을 조각으로 나눠 보낸다(index 없이). 확장은 이어 붙여 delete_file로 본다.
    return {
      chunks: [
        { choices: [{ index: 0, delta: { tool_calls: [{ id: 's', function: { name: 'delete_' } }] } }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ function: { name: 'file' } }] } }] },
      ],
    };
  }
  if (content === 'json shell') {
    return { json: { choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'j', type: 'function', function: { name: 'run_shell', arguments: '{}' } }] } }] } };
  }
  return { chunks: [{ choices: [{ index: 0, delta: { content: '안녕' } }] }] };
}

describe('모의 서버: UPSTREAM 모델의 답 검사', () => {
  let upstream: http.Server;
  let mock: ChildProcess;
  let url = '';

  before(async () => {
    upstream = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const r = reply(JSON.parse(body).messages.at(-1).content);
        if (r.json) return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(r.json));
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        for (const c of r.chunks ?? []) res.write(`data: ${JSON.stringify(c)}\n\n`);
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    const up = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    ({ proc: mock, url } = await startMock({ UPSTREAM: up }));
  });
  after(() => {
    mock?.kill();
    upstream?.close();
  });

  const ask = (content: string) =>
    streamChat({ baseUrl: url, model: 'm', idleTimeoutMs: 5000 }, [{ role: 'user', content }], [{ type: 'function', function: { name: 'glob', description: 'd', parameters: { type: 'object' } } }], {});

  it('목록 안 툴 호출은 그대로 넘긴다', async () => {
    const r = await ask('glob');
    assert.deepEqual(r.toolCalls.map((c) => c.function.name), ['glob']);
    assert.equal(r.content, '먼저 볼게요');
  });

  it('목록 밖 툴 호출이 섞인 답은 툴 호출을 하나도 넘기지 않고 tool_call_blocked로 끊는다', async () => {
    for (const [q, names] of [['shell', ['run_shell']], ['split', ['delete_file']]] as const) {
      await assert.rejects(ask(q), (e: unknown) => {
        assert.ok(e instanceof LlmError, q);
        assert.deepEqual([e.type, e.code, e.blockedCalls], ['policy', 'tool_call_blocked', names], q);
        return true;
      });
    }
  });

  it('스트리밍이 아닌 답도 헤더 전에 403 tool_call_blocked로 막는다', async () => {
    await assert.rejects(ask('json shell'), (e: unknown) => e instanceof LlmError && e.status === 403 && e.blockedCalls?.[0] === 'run_shell');
  });
});

describe('모의 서버: 각본 모델과 업무 프로필', () => {
  let mock: ChildProcess;
  let url = '';
  before(async () => {
    ({ proc: mock, url } = await startMock({}));
  });
  after(() => mock?.kill());

  const tool = (name: string) => ({ type: 'function' as const, function: { name, description: 'd', parameters: { type: 'object' } } });
  /** 서비스 IO 질문의 첫 툴 호출. skills는 시스템 프롬프트의 스킬 목록 */
  const firstCall = async (skills: string[]) => {
    const system = ['하네스', '## 스킬', '아래는 쓸 수 있는 스킬 목록입니다.', '', ...skills.map((n) => `- ${n}: 설명`)].join('\n');
    const r = await streamChat(
      { baseUrl: url, model: 'm', idleTimeoutMs: 5000 },
      [
        { role: 'system', content: system },
        { role: 'user', content: '주문취소 서비스의 입력 필드를 알려줘' },
      ],
      [tool('load_skill'), tool('io_search_service'), tool('io_get_service_io')],
      {},
    );
    return r.toolCalls.map((c) => [c.function.name, JSON.parse(c.function.arguments)]);
  };

  it('스킬 목록에 legacy-service-io가 있으면 먼저 읽는다', async () => {
    assert.deepEqual(await firstCall(['legacy-service-io', 'commit-message']), [['load_skill', { name: 'legacy-service-io' }]]);
  });

  it('프로필이 그 스킬을 뺐으면(배치 개발) 읽지 않고 바로 검색한다', async () => {
    assert.deepEqual(await firstCall(['mybatis-mapper-rules', 'commit-message']), [['io_search_service', { keyword: '주문취소' }]]);
  });
});

describe('모의 서버: 용어 사전·DB 스키마 MCP 툴', () => {
  let mock: ChildProcess;
  let url = '';
  let client: McpClient;
  before(async () => {
    ({ proc: mock, url } = await startMock({}));
    client = new McpClient(`${url}/mcp`, { timeoutMs: 5000 });
  });
  after(() => mock?.kill());

  it('목록에 서비스 IO, 용어 사전, DB 스키마 툴이 있고 모두 조회 툴이다', async () => {
    const tools = await client.listTools();
    assert.deepEqual(
      tools.map((t) => t.name),
      ['io_search_service', 'io_get_service_io', 'dict_make_names', 'dict_lookup', 'db_search_tables', 'db_get_table'],
    );
    assert.ok(tools.every((t) => t.annotations?.readOnlyHint === true));
  });

  it('용어를 표준 단어로 나눠 이름을 만들고, 등록된 용어·표준어로 바꾼 것을 알리며, 사전에 없는 말이 있으면 이름을 만들지 않는다', async () => {
    const r = await client.callTool('dict_make_names', { terms: ['금일결제금액', '당일 결재금액', '사업자등록번호', '금일환불금액', '주문'] });
    const [today, fixed, brno, unknown, noDomain] = r.text.split('\n');
    assert.equal(r.isError, false);
    assert.equal(today, '금일결제금액 → tdy_stlt_amt | 자바 tdyStltAmt | 컬럼 TDY_STLT_AMT | 금일(tdy)+결제(stlt)+금액(amt) | 도메인 금액 NUMBER(18)');
    assert.match(fixed, /^당일결재금액 → tdy_stlt_amt .*표준어로 바꿈: 당일→금일, 결재→결제$/);
    assert.match(brno, /^사업자등록번호 → brno \| .*등록된 표준 용어/, '등록된 용어는 낱말을 이은 것(bzpr_reg_no)이 아니라 그 이름');
    assert.match(unknown, /^금일환불금액 → 이름을 만들지 못함 \| 사전에 없는 말: 환불\. 이름을 지어내지 말고/);
    assert.doesNotMatch(unknown, /tdy_/);
    assert.match(noDomain, /도메인 없음/);
    assert.equal((await client.callTool('dict_make_names', { terms: [] })).isError, true);
  });

  it('이미 있는 이름이나 약어로 뜻을 찾는다', async () => {
    assert.match((await client.callTool('dict_lookup', { keyword: 'tdy_stlt_amt' })).text, /^tdy_stlt_amt = 금일결제금액/);
    assert.match((await client.callTool('dict_lookup', { keyword: 'stltMthdCd' })).text, /^stltMthdCd = 결제수단코드/);
    assert.match((await client.callTool('dict_lookup', { keyword: '결재' })).text, /결재: 표준어가 아님 → 결제\(stlt\)/);
    assert.equal((await client.callTool('dict_lookup', { keyword: '환불' })).isError, true);
  });

  it('DB 스키마는 검색 → 상세 두 단계이고, 구조만 준다', async () => {
    const found = await client.callTool('db_search_tables', { keyword: '결제금액' });
    assert.match(found.text, /^1건:\nTB_STLT 결제 \(컬럼 5개\) 맞은 컬럼: STLT_AMT 결제금액/);
    const table = await client.callTool('db_get_table', { table: 'tb_ord' });
    assert.match(table.text, /^TB_ORD 주문\n\[컬럼\]\nORD_NO VARCHAR2\(20\) NOT NULL PK 주문번호\n/);
    assert.match(table.text, /\[인덱스\]\nPK_TB_ORD \(ORD_NO\)/);
    assert.match(table.text, /구조만, 데이터는 주지 않음/);
    assert.equal((await client.callTool('db_get_table', { table: 'TB_NONE' })).isError, true);
  });

  it('각본 모델: "○○ 테이블"과 한글 용어가 있으면 테이블 검색 → 상세 → 이름 만들기 순서로 부르고 정리한다', async () => {
    const tools = ['db_search_tables', 'db_get_table', 'dict_make_names'].map((name) => ({
      type: 'function' as const,
      function: { name, description: 'd', parameters: { type: 'object' } },
    }));
    const messages: ChatMessage[] = [{ role: 'user', content: '금일결제금액 컬럼을 주문 테이블에 추가하려면?' }];
    const calls: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await streamChat({ baseUrl: url, model: 'm', idleTimeoutMs: 5000 }, messages, tools, {});
      if (!r.toolCalls.length) {
        assert.deepEqual(calls, ['db_search_tables {"keyword":"주문"}', 'db_get_table {"table":"TB_ORD"}', 'dict_make_names {"terms":["금일결제금액"]}']);
        assert.match(r.content, /TB_ORD에 TDY_STLT_AMT NUMBER\(18\) 컬럼을 추가하면 됩니다/);
        return;
      }
      const call = r.toolCalls[0];
      calls.push(`${call.function.name} ${call.function.arguments}`);
      const result = await client.callTool(call.function.name, JSON.parse(call.function.arguments));
      messages.push({ role: 'assistant', content: r.content, tool_calls: [call] }, { role: 'tool', tool_call_id: call.id, content: result.text });
    }
    assert.fail(`끝나지 않음: ${calls.join(' → ')}`);
  });
});
