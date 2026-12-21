// 모의 서버(scripts/mock-llm.mjs)를 자식 프로세스로 띄워 확장의 streamChat으로 부른다.
// - UPSTREAM 모델의 답을 실제 게이트웨이처럼 검사하는지(서버 규격 7장 5번). 가짜 UPSTREAM을 띄운다.
// - 각본 모델이 업무 프로필로 좁힌 스킬 목록을 따르는지.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { LlmError, streamChat } from '../src/core/llm';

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
