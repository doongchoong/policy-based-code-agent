import assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { chatUrl, LlmError, parseRetryAfter, sameOrigin, streamChat, tokenFor, v1Url } from '../src/core/llm';
import type { RateLimitInfo } from '../src/core/types';

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void;

describe('streamChat', () => {
  let server: http.Server;
  let url = '';
  const handlers: Handler[] = [];
  const bodies: string[] = [];

  before(async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        bodies.push(body);
        const h = handlers.shift();
        if (h) h(req, res, body);
        else res.writeHead(500).end('no handler');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  const sse = (res: http.ServerResponse, events: unknown[], headers: Record<string, string> = {}) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', ...headers });
    for (const e of events) res.write(`data: ${JSON.stringify(e)}\n\n`);
    res.end('data: [DONE]\n\n');
  };

  it('스트리밍 응답을 모으고 rate limit 헤더와 토큰을 넘긴다', async () => {
    handlers.push((req, res) => {
      assert.equal(req.url, '/v1/chat/completions');
      assert.equal(req.headers.authorization, 'Bearer t0k');
      assert.equal(req.headers['x-conversation-id'], 'conv-1');
      assert.equal(req.headers['user-agent'], 'policy-based-code-agent/9.9');
      sse(
        res,
        [
          { choices: [{ delta: { content: '안녕' } }] },
          { choices: [{ delta: { content: '하세요' }, finish_reason: 'stop' }] },
          { choices: [], usage: { total_tokens: 7 } },
        ],
        { 'x-ratelimit-remaining-requests': '9', 'x-ratelimit-remaining-tokens': '1000' },
      );
    });
    const deltas: string[] = [];
    let rate: RateLimitInfo | undefined;
    const r = await streamChat(
      {
        baseUrl: `${url}/`,
        model: 'm',
        token: 't0k',
        idleTimeoutMs: 2000,
        headers: { 'x-conversation-id': 'conv-1' },
        userAgent: 'policy-based-code-agent/9.9',
      },
      [{ role: 'user', content: 'hi' }],
      [{ type: 'function', function: { name: 'glob', description: 'd', parameters: { type: 'object' } } }],
      { onDelta: (t) => deltas.push(t), onRateLimit: (i) => (rate = i) },
    );
    assert.equal(r.content, '안녕하세요');
    assert.deepEqual(deltas, ['안녕', '하세요']);
    assert.equal(r.usage?.total_tokens, 7);
    assert.equal(rate?.remainingRequests, '9');
    const sent = JSON.parse(bodies.at(-1)!);
    assert.equal(sent.stream, true);
    assert.deepEqual(sent.stream_options, { include_usage: true });
    assert.equal(sent.tools[0].function.name, 'glob');
  });

  it('스트림 중간에 정책 차단(error)이 오면 그 응답을 버리고, 앞서 받은 툴 호출도 돌려주지 않는다', async () => {
    handlers.push((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '먼저 볼게요' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'glob', arguments: '{}' } }] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ error: { type: 'policy', code: 'tool_call_blocked', tools: ['run_shell'], message: '허용되지 않은 툴(run_shell)을 부르려 했습니다.' } })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
    const deltas: string[] = [];
    await assert.rejects(
      streamChat({ baseUrl: url, model: 'm', idleTimeoutMs: 2000 }, [{ role: 'user', content: 'hi' }], [], { onDelta: (t) => deltas.push(t) }),
      (e: unknown) => {
        assert.ok(e instanceof LlmError);
        assert.equal(e.type, 'policy');
        assert.equal(e.code, 'tool_call_blocked');
        assert.equal(e.status, undefined, '403이 아니라 새 대화를 권하지 않는다');
        assert.match(e.message, /^서버가 정책에 따라 모델의 답을 막았습니다: 허용되지 않은 툴\(run_shell\)/);
        assert.deepEqual([e.blockedCalls, e.partial], [['run_shell'], '먼저 볼게요'], '에이전트가 없는 툴로 알릴 이름과 받은 글');
        return true;
      },
    );
    assert.deepEqual(deltas, ['먼저 볼게요']);
  });

  it('스트리밍이 아닌 답을 막은 403(tool_call_blocked)은 스트림 중간 차단과 같게, 요청을 막은 403은 그대로 둔다', async () => {
    const forbid = (code: string) => (_req: http.IncomingMessage, res: http.ServerResponse) =>
      res.writeHead(403, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { type: 'policy', code, tools: ['run_shell'], message: '막음' } }));
    handlers.push(forbid('tool_call_blocked'), forbid('tool_not_allowed'));
    const ask = () => streamChat({ baseUrl: url, model: 'm', idleTimeoutMs: 2000 }, [{ role: 'user', content: 'hi' }], [], {});
    await assert.rejects(ask(), (e: unknown) => {
      assert.ok(e instanceof LlmError);
      assert.deepEqual([e.status, e.blockedCalls, e.partial], [403, ['run_shell'], '']);
      assert.match(e.message, /^서버가 정책에 따라 모델의 답을 막았습니다: 막음/);
      return true;
    });
    await assert.rejects(ask(), (e: unknown) => e instanceof LlmError && e.status === 403 && e.blockedCalls === undefined);
  });

  it('429를 받으면 Retry-After만큼 기다렸다가 다시 시도한다', async () => {
    handlers.push((_req, res) => res.writeHead(429, { 'Retry-After': '0', 'x-ratelimit-remaining-requests': '0' }).end('slow down'));
    handlers.push((_req, res) => sse(res, [{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }]));
    const waits: Array<[number, string]> = [];
    const r = await streamChat(
      { baseUrl: url, model: 'm', idleTimeoutMs: 2000 },
      [{ role: 'user', content: 'hi' }],
      [],
      { onWait: (s, why) => waits.push([s, why]) },
    );
    assert.equal(r.content, 'ok');
    assert.equal(waits.length, 1);
    assert.match(waits[0][1], /429/);
  });

  it('오류 응답은 상태 코드와 본문을 담아 던진다', async () => {
    handlers.push((_req, res) => res.writeHead(400).end('bad model'));
    await assert.rejects(
      streamChat({ baseUrl: url, model: 'm', idleTimeoutMs: 2000 }, [{ role: 'user', content: 'x' }], []),
      /LLM 서버 오류 400: bad model/,
    );
  });

  it('OpenAI 형식 오류 본문은 type·code·message를 읽는다(프록시가 권한 밖이라고 막은 경우)', async () => {
    const body = { error: { type: 'policy', code: 'tool_not_allowed', message: '허용되지 않은 툴입니다: run_shell', tools: ['run_shell'] } };
    handlers.push((_req, res) => res.writeHead(403, { 'Content-Type': 'application/json' }).end(JSON.stringify(body)));
    await assert.rejects(
      streamChat({ baseUrl: url, model: 'm', idleTimeoutMs: 2000 }, [{ role: 'user', content: 'x' }], []),
      (e: unknown) =>
        e instanceof LlmError &&
        e.status === 403 &&
        e.type === 'policy' &&
        e.code === 'tool_not_allowed' &&
        e.serverMessage === '허용되지 않은 툴입니다: run_shell',
    );
  });

  it('응답이 멈추면 대기 시간 상한에서 끊는다', async () => {
    handlers.push((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'a' } }] })}\n\n`);
      // 끝내지 않는다
      setTimeout(() => res.end(), 1500);
    });
    await assert.rejects(
      streamChat({ baseUrl: url, model: 'm', idleTimeoutMs: 300 }, [{ role: 'user', content: 'x' }], []),
      /응답하지 않았습니다/,
    );
  });

  it('사용자가 중단하면 AbortError를 던진다', async () => {
    handlers.push((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      setTimeout(() => res.end('data: [DONE]\n\n'), 1000);
    });
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 100);
    await assert.rejects(
      streamChat({ baseUrl: url, model: 'm', idleTimeoutMs: 5000, signal: ctl.signal }, [{ role: 'user', content: 'x' }], []),
      (e: Error) => e.name === 'AbortError',
    );
  });

  it('Retry-After는 초와 HTTP 날짜를 모두 읽는다', () => {
    assert.equal(parseRetryAfter('3'), 3);
    assert.equal(parseRetryAfter(new Date(10_000).toUTCString(), 5_000), 5);
    assert.equal(parseRetryAfter(null), undefined);
  });
});

describe('주소', () => {
  it('/v1은 주소에 있든 없든 한 번만 붙인다', () => {
    assert.equal(chatUrl('https://a.example/openai'), 'https://a.example/openai/v1/chat/completions');
    assert.equal(chatUrl('https://a.example/v1/'), 'https://a.example/v1/chat/completions');
    assert.equal(v1Url(' https://a.example/V1 ', 'models'), 'https://a.example/V1/models');
  });

  it('토큰은 LLM API와 같은 출처(스킴·호스트·포트)에만 보낸다', () => {
    const llm = 'https://llm.example/openai';
    assert.equal(tokenFor(llm, 't', 'https://llm.example/mcp'), 't');
    assert.equal(tokenFor(llm, 't', 'https://other.example/mcp'), undefined);
    assert.equal(tokenFor(llm, 't', 'http://llm.example/mcp'), undefined, '스킴이 다르면 다른 출처');
    assert.equal(tokenFor(llm, 't', 'https://llm.example:8443/mcp'), undefined, '포트가 다르면 다른 출처');
    assert.equal(tokenFor(llm, undefined, 'https://llm.example/mcp'), undefined);
    assert.equal(sameOrigin('잘못된 주소', llm), false);
  });
});
