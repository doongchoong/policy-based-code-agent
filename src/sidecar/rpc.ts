// JSON-RPC 2.0을 줄 단위 JSON(한 줄에 메시지 하나, UTF-8)으로 주고받는다. 양쪽 모두 요청·알림을 보낼 수 있다.
// JSON은 글 안의 줄바꿈을 \n으로 쓰므로 메시지 하나가 여러 줄로 나뉘지 않는다. 규격: docs/sidecar-protocol.md
import type { Readable, Writable } from 'node:stream';

type Params = Record<string, unknown>;
type Handler = (params: Params) => unknown;

interface Pending {
  resolve(v: unknown): void;
  reject(e: Error): void;
}

/** 상대가 돌려준 오류(error.code, error.message) */
export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = 'RpcError';
  }
}

/** 메시지 하나의 최대 크기. 넘으면 버리고 오류로 알린다(줄 끝을 못 찾는 경우 메모리를 지키려고) */
const MAX_LINE = 64 * 1024 * 1024;

export class RpcPeer {
  private seq = 0;
  private buffer = '';
  private closed = false;
  private readonly pending = new Map<number, Pending>();
  private readonly requests = new Map<string, Handler>();
  private readonly notifications = new Map<string, Handler>();

  constructor(
    input: Readable,
    private readonly output: Writable,
    /** 받은 메시지를 처리하다 난 오류(모양이 틀린 줄 등). 기본은 stderr */
    private readonly onError: (message: string) => void = (m) => process.stderr.write(`${m}\n`),
  ) {
    input.setEncoding('utf8');
    input.on('data', (chunk: string) => this.read(chunk));
    input.on('end', () => this.close(new Error('IDE와 연결이 끊겼습니다.')));
  }

  onRequest(method: string, handler: Handler): this {
    this.requests.set(method, handler);
    return this;
  }

  onNotification(method: string, handler: Handler): this {
    this.notifications.set(method, handler);
    return this;
  }

  /** 요청을 보내고 결과를 기다린다. signal로 그만 기다릴 수 있다(상대에게 취소를 알리지는 않는다). */
  request<T = unknown>(method: string, params: Params = {}, signal?: AbortSignal): Promise<T> {
    if (this.closed) return Promise.reject(new Error('IDE와 연결이 끊겼습니다.'));
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        this.pending.delete(id);
        reject(signal?.reason instanceof Error ? signal.reason : new Error('중단했습니다.'));
      };
      this.pending.set(id, {
        resolve: (v) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(v as T);
        },
        reject: (e) => {
          signal?.removeEventListener('abort', onAbort);
          reject(e);
        },
      });
      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: Params = {}): void {
    if (!this.closed) this.write({ jsonrpc: '2.0', method, params });
  }

  /** 연결을 닫는다. 기다리던 요청은 모두 오류로 끝난다. */
  close(reason = new Error('연결을 닫았습니다.')): void {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) p.reject(reason);
    this.pending.clear();
  }

  private write(msg: unknown): void {
    this.output.write(`${JSON.stringify(msg)}\n`);
  }

  private read(chunk: string): void {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (line) this.dispatch(line);
    }
    if (this.buffer.length > MAX_LINE) {
      this.buffer = '';
      this.onError(`메시지가 너무 커서 버렸습니다(${MAX_LINE}바이트 넘음).`);
    }
  }

  private dispatch(line: string): void {
    let msg: { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } };
    try {
      msg = JSON.parse(line);
    } catch {
      this.onError(`JSON이 아닌 줄을 버렸습니다: ${line.slice(0, 200)}`);
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Params;
    // 응답
    if (msg.method === undefined) {
      const p = typeof msg.id === 'number' ? this.pending.get(msg.id) : undefined;
      if (!p) return;
      this.pending.delete(msg.id as number);
      if (msg.error) p.reject(new RpcError(Number(msg.error.code ?? -32603), String(msg.error.message ?? '알 수 없는 오류')));
      else p.resolve(msg.result);
      return;
    }
    const method = String(msg.method);
    // 알림
    if (msg.id === undefined || msg.id === null) {
      const h = this.notifications.get(method);
      if (!h) return;
      try {
        const r = h(params);
        if (r instanceof Promise) r.catch((e: unknown) => this.onError(`${method} 처리 실패: ${String(e)}`));
      } catch (e) {
        this.onError(`${method} 처리 실패: ${String(e)}`);
      }
      return;
    }
    // 요청
    const id = msg.id;
    const h = this.requests.get(method);
    if (!h) {
      this.write({ jsonrpc: '2.0', id, error: { code: -32601, message: `모르는 요청입니다: ${method}` } });
      return;
    }
    // 처리기는 받은 순서대로 바로 부른다(바로 뒤에 온 알림보다 먼저 돌아야 한다: initialize 다음의 panel/message 등). 결과만 기다린다.
    let result: unknown;
    try {
      result = h(params);
    } catch (e) {
      result = Promise.reject(e);
    }
    Promise.resolve(result).then(
      (value) => this.write({ jsonrpc: '2.0', id, result: value ?? null }),
      (e: unknown) => this.write({ jsonrpc: '2.0', id, error: { code: -32000, message: e instanceof Error ? e.message : String(e) } }),
    );
  }
}
