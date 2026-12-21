import { CompletionAccumulator, sseData } from './sse';
import { withTimeout } from './async';
import {
  abortError,
  type ChatMessage,
  type CompletionResult,
  type RateLimitInfo,
  type StreamCallbacks,
  type ToolSpec,
} from './types';

export interface LlmOptions {
  /** OpenAI 호환 API 주소. 끝에 /v1/chat/completions를 붙여 호출한다(주소가 /v1로 끝나면 /chat/completions만). */
  baseUrl: string;
  model: string;
  token?: string;
  /** 이 시간 동안 아무 데이터도 오지 않으면 끊는다. */
  idleTimeoutMs: number;
  /** 429·503을 받았을 때 다시 시도하는 횟수 */
  maxRetries?: number;
  /** 요청마다 붙일 헤더(대화 ID 등) */
  headers?: Record<string, string>;
  userAgent?: string;
  signal?: AbortSignal;
}

/** 프록시가 모델의 답에 든 정책 밖 툴 호출을 막았다는 오류 코드(서버 규격 7장 5번). 요청을 막을 때는 tool_not_allowed. */
export const TOOL_CALL_BLOCKED = 'tool_call_blocked';

export class LlmError extends Error {
  /** 서버가 OpenAI 형식 오류 본문({error: {type, code, message}})을 줬으면 그 값 */
  readonly type?: string;
  readonly code?: string;
  readonly serverMessage?: string;
  /**
   * 프록시가 모델의 답을 막았을 때 그 답이 부르려던 툴 이름(모르면 빈 목록). 에이전트는 이것을 '없는 툴'로 모델에게 알리고 다시 묻는다.
   * 요청 자체가 막힌 403에는 없다.
   */
  readonly blockedCalls?: string[];
  /** 막히기 전까지 받은 답의 글 */
  readonly partial?: string;

  constructor(
    message: string,
    readonly status?: number,
    body?: unknown,
    blocked?: { calls: string[]; partial: string },
  ) {
    super(message);
    const err = body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined;
    if (err && typeof err === 'object') {
      const { type, code, message: m } = err as Record<string, unknown>;
      if (typeof type === 'string') this.type = type;
      if (typeof code === 'string') this.code = code;
      if (typeof m === 'string') this.serverMessage = m.slice(0, 500);
    }
    if (blocked) {
      this.blockedCalls = blocked.calls;
      this.partial = blocked.partial;
    }
  }
}

/** 오류 본문의 tools(막은 툴 이름) */
function blockedNames(body: unknown): string[] {
  const tools = body && typeof body === 'object' ? (body as { error?: { tools?: unknown } }).error?.tools : undefined;
  return Array.isArray(tools) ? tools.filter((t): t is string => typeof t === 'string') : [];
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** OpenAI 호환 API 주소 아래 경로. 주소가 /v1로 끝나든 아니든 /v1을 한 번만 넣는다. */
export function v1Url(baseUrl: string, path: string): string {
  const b = baseUrl.trim().replace(/\/+$/, '');
  return /\/v1$/i.test(b) ? `${b}/${path}` : `${b}/v1/${path}`;
}

export function chatUrl(baseUrl: string): string {
  return v1Url(baseUrl, 'chat/completions');
}

/** 두 주소가 같은 출처(스킴·호스트·포트)인지 */
export function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * 토큰은 LLM API와 같은 출처인 주소에만 보낸다.
 * 스킬·MCP·원격 설정을 다른 서버로 지정해도 LLM 토큰이 그쪽으로 새지 않게.
 */
export function tokenFor(llmUrl: string, token: string | undefined, url: string): string | undefined {
  return token && sameOrigin(url, llmUrl) ? token : undefined;
}

/** tokenFor의 요청마다 받는 판: 같은 출처면 요청할 때 토큰을 받는 함수, 아니면 undefined(토큰 없이) */
export function tokenGetterFor(
  llmUrl: string,
  get: () => Promise<string | undefined>,
  url: string,
): (() => Promise<string | undefined>) | undefined {
  return url && sameOrigin(url, llmUrl) ? get : undefined;
}

export function readRateLimit(h: Headers): RateLimitInfo | undefined {
  const get = (name: string) => h.get(`x-ratelimit-${name}`) ?? undefined;
  const info: RateLimitInfo = {
    limitRequests: get('limit-requests'),
    remainingRequests: get('remaining-requests'),
    resetRequests: get('reset-requests'),
    limitTokens: get('limit-tokens'),
    remainingTokens: get('remaining-tokens'),
    resetTokens: get('reset-tokens'),
  };
  return Object.values(info).some((v) => v !== undefined) ? info : undefined;
}

/** Retry-After: 초 또는 HTTP 날짜 */
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds);
  const at = Date.parse(value);
  if (!Number.isNaN(at)) return Math.max(0, Math.ceil((at - now) / 1000));
  return undefined;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function* touchEach<T>(source: AsyncIterable<T>, onItem: () => void): AsyncGenerator<T> {
  for await (const item of source) {
    onItem();
    yield item;
  }
}

/** /v1/chat/completions를 스트리밍으로 호출한다. 429·503은 Retry-After만큼 기다렸다가 다시 시도한다. */
export async function streamChat(
  opts: LlmOptions,
  messages: ChatMessage[],
  tools: ToolSpec[],
  cb: StreamCallbacks = {},
): Promise<CompletionResult> {
  const body = JSON.stringify({
    model: opts.model,
    messages,
    ...(tools.length ? { tools, tool_choice: 'auto' } : {}),
    stream: true,
    stream_options: { include_usage: true },
  });
  const headers: Record<string, string> = {
    ...opts.headers,
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    'User-Agent': opts.userAgent ?? 'policy-based-code-agent',
  };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  const maxRetries = opts.maxRetries ?? 3;

  for (let attempt = 0; ; attempt++) {
    const ctl = new AbortController();
    const onUserAbort = () => ctl.abort();
    if (opts.signal?.aborted) throw abortError();
    opts.signal?.addEventListener('abort', onUserAbort, { once: true });

    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        ctl.abort();
      }, opts.idleTimeoutMs);
    };

    try {
      arm();
      // fetch가 signal을 보기 전에 멈추는 환경(확장 프로세스의 프록시 처리 등)에서도 끝나도록 바깥에서 한 번 더 잰다.
      const res = await withTimeout(
        fetch(chatUrl(opts.baseUrl), { method: 'POST', headers, body, signal: ctl.signal }),
        opts.idleTimeoutMs + 1000,
        '응답 헤더를 받지 못함',
        opts.signal,
      );
      const rateLimit = readRateLimit(res.headers);
      if (rateLimit) cb.onRateLimit?.(rateLimit);

      if ((res.status === 429 || res.status === 503) && attempt < maxRetries) {
        clearTimeout(timer);
        await res.body?.cancel().catch(() => undefined);
        const wait = Math.min(parseRetryAfter(res.headers.get('retry-after')) ?? 2 ** (attempt + 1), 120);
        cb.onWait?.(wait, res.status === 429 ? '요청 한도를 넘었습니다(429)' : '서버가 바쁩니다(503)');
        await sleep(wait * 1000, opts.signal);
        continue;
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        const body = parseJson(text);
        const err = new LlmError(`LLM 서버 오류 ${res.status}: ${text.slice(0, 500)}`, res.status, body);
        // 스트리밍이 아닌 답을 프록시가 막은 것(헤더 전이라 403). 스트림 중간에 막힌 것과 똑같이 다룬다.
        if (res.status === 403 && err.type === 'policy' && err.code === TOOL_CALL_BLOCKED) {
          throw new LlmError(`서버가 정책에 따라 모델의 답을 막았습니다: ${err.serverMessage ?? '사유 없음'}`, 403, body, {
            calls: blockedNames(body),
            partial: '',
          });
        }
        throw err;
      }

      const acc = new CompletionAccumulator();
      const contentType = res.headers.get('content-type') ?? '';
      if (!contentType.includes('text/event-stream')) {
        // 스트리밍을 지원하지 않는 서버: 한 번에 받은 응답을 그대로 쓴다.
        const text = acc.push(await res.json());
        if (text) cb.onDelta?.(text);
        return acc.result();
      }
      if (!res.body) throw new LlmError('LLM 서버 응답에 본문이 없습니다.');

      for await (const data of sseData(touchEach(res.body as AsyncIterable<Uint8Array>, arm))) {
        if (data === '[DONE]') break;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let chunk: any;
        try {
          chunk = JSON.parse(data);
        } catch {
          continue;
        }
        if (chunk?.error) {
          // 프록시가 모델의 답(정책 밖 툴 호출)을 막고 스트림 중간에 끊은 것. 이 답은 통째로 버려 아무 툴도 돌리지 않는다.
          // 스트림 중간의 policy 오류는 답을 막은 것뿐이다(요청을 막을 때는 헤더 전에 403).
          const policy = chunk.error.type === 'policy';
          const why = chunk.error.message ?? JSON.stringify(chunk.error);
          if (policy) {
            throw new LlmError(`서버가 정책에 따라 모델의 답을 막았습니다: ${why}`, undefined, chunk, {
              calls: blockedNames(chunk),
              partial: acc.content,
            });
          }
          throw new LlmError(`LLM 서버 오류: ${why}`, undefined, chunk);
        }
        const text = acc.push(chunk);
        if (text) cb.onDelta?.(text);
      }
      return acc.result();
    } catch (e) {
      if (timedOut) throw new LlmError(`LLM 서버가 ${Math.round(opts.idleTimeoutMs / 1000)}초 동안 응답하지 않았습니다.`);
      if (opts.signal?.aborted) throw abortError();
      if (e instanceof LlmError) throw e;
      throw new LlmError(`LLM 서버에 연결하지 못했습니다(${chatUrl(opts.baseUrl)}): ${causeMessage(e)}`);
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onUserAbort);
    }
  }
}

function causeMessage(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const cause = (e as { cause?: unknown }).cause;
  return cause instanceof Error ? `${e.message} (${cause.message})` : e.message;
}
