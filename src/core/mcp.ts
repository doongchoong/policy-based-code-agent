// MCP 서버(Streamable HTTP)에 붙는 클라이언트. vscode에 의존하지 않는다.
// MCP 2026-07-28(무상태): initialize·세션 없이 요청마다 프로토콜 버전을 헤더와 _meta에 싣는다.
// 응답은 JSON이나 SSE(text/event-stream) 둘 다 받는다.
import { resolveToken, type TokenInput } from './auth';
import type { Tool } from './agent';

export const MCP_PROTOCOL_VERSION = '2026-07-28';
/** 요청 _meta에 싣는 프로토콜 버전 키. 정식 스펙 문서와 게이트웨이 구현을 보고 확정한다. */
export const MCP_META_VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
const MAX_PAGES = 20;
/** OpenAI tools 규격의 함수 이름 */
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export interface McpToolInfo {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; [k: string]: unknown };
}

export interface McpCallResult {
  text: string;
  isError: boolean;
}

export interface HttpOptions {
  /** 토큰 값, 또는 요청할 때마다 토큰을 주는 함수(만료되는 토큰용) */
  token?: TokenInput;
  /** 세션 헤더처럼 요청마다 붙일 헤더 */
  headers?: Record<string, string>;
  userAgent?: string;
  timeoutMs: number;
}

export class McpError extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
  }
}

function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const t = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, t]) : t;
}

/** SSE 본문에서 id가 맞는 JSON-RPC 응답을 찾는다. */
export function parseSseResponse(body: string, id: number): unknown {
  let data: string[] = [];
  const events: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    if (line === '') {
      if (data.length) events.push(data.join('\n'));
      data = [];
    } else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
  }
  if (data.length) events.push(data.join('\n'));
  for (const e of events) {
    try {
      const msg = JSON.parse(e) as { id?: unknown };
      if (msg && msg.id === id) return msg;
    } catch {
      // 다른 이벤트(진행 알림 등)는 건너뛴다.
    }
  }
  throw new McpError('MCP 응답에서 결과를 찾지 못했습니다.');
}

/** tools/call 결과의 content를 모델에게 줄 글로 바꾼다. */
export function resultText(result: unknown): McpCallResult {
  const r = (result ?? {}) as { content?: unknown; structuredContent?: unknown; isError?: unknown };
  const parts: string[] = [];
  if (Array.isArray(r.content)) {
    for (const c of r.content as Array<{ type?: string; text?: unknown; uri?: unknown; resource?: { text?: unknown; uri?: unknown } }>) {
      if (c?.type === 'text' && typeof c.text === 'string') parts.push(c.text);
      else if (c?.type === 'resource' && typeof c.resource?.text === 'string') parts.push(c.resource.text);
      else if (c?.type === 'resource_link' && typeof c.uri === 'string') parts.push(`(자료 링크: ${c.uri})`);
      else if (c?.type) parts.push(`(${c.type} 내용은 글로 받을 수 없어 뺐습니다)`);
    }
  }
  if (!parts.length && r.structuredContent !== undefined) parts.push(JSON.stringify(r.structuredContent));
  return { text: parts.join('\n') || '(빈 결과)', isError: r.isError === true };
}

export class McpClient {
  private nextId = 1;

  constructor(
    readonly url: string,
    private readonly opts: HttpOptions,
  ) {}

  async listTools(signal?: AbortSignal): Promise<McpToolInfo[]> {
    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const r = (await this.rpc('tools/list', cursor ? { cursor } : {}, signal)) as { tools?: unknown; nextCursor?: unknown };
      for (const t of Array.isArray(r?.tools) ? (r.tools as McpToolInfo[]) : []) {
        if (t && typeof t.name === 'string') tools.push(t);
      }
      cursor = typeof r?.nextCursor === 'string' && r.nextCursor ? r.nextCursor : undefined;
      if (!cursor) break;
    }
    return tools;
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallResult> {
    return resultText(await this.rpc('tools/call', { name, arguments: args }, signal, name));
  }

  private async rpc(method: string, params: Record<string, unknown>, signal?: AbortSignal, name?: string): Promise<unknown> {
    const id = this.nextId++;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
      'Mcp-Method': method,
      ...(name ? { 'Mcp-Name': name } : {}),
      ...(this.opts.headers ?? {}),
    };
    const token = await resolveToken(this.opts.token);
    if (token) headers.Authorization = `Bearer ${token}`;
    if (this.opts.userAgent) headers['User-Agent'] = this.opts.userAgent;
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params: { ...params, _meta: { [MCP_META_VERSION_KEY]: MCP_PROTOCOL_VERSION } },
    });
    const res = await fetch(this.url, { method: 'POST', headers, body, signal: withTimeout(signal, this.opts.timeoutMs) });
    const text = await res.text();
    if (!res.ok) throw new McpError(`MCP 서버가 ${res.status}을(를) 돌려줬습니다: ${text.slice(0, 200)}`);
    const msg = (
      (res.headers.get('content-type') ?? '').includes('text/event-stream') ? parseSseResponse(text, id) : JSON.parse(text)
    ) as { result?: unknown; error?: { message?: string; code?: number } };
    if (msg?.error) throw new McpError(`MCP 오류: ${msg.error.message ?? '알 수 없음'}`, msg.error.code);
    return msg?.result;
  }
}

/**
 * MCP 툴을 에이전트 툴로 바꾼다. 이름이 로컬 툴과 겹치거나 규격에 안 맞는 툴은 빼고 skipped로 돌려준다.
 * isError 결과는 예외로 던져 에이전트가 "오류:"로 모델에게 돌려주게 한다.
 */
export function toAgentTools(
  client: McpClient,
  tools: McpToolInfo[],
  reserved: Set<string>,
): { tools: Tool[]; skipped: string[] } {
  const out: Tool[] = [];
  const skipped: string[] = [];
  const seen = new Set(reserved);
  for (const t of tools) {
    if (!TOOL_NAME.test(t.name) || seen.has(t.name)) {
      skipped.push(t.name);
      continue;
    }
    seen.add(t.name);
    const schema = t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} };
    out.push({
      name: t.name,
      description: t.description || t.title || t.name,
      parameters: schema,
      // 서버가 읽기 전용이라고 밝힌 툴만 하위 에이전트에게도 준다.
      readOnly: t.annotations?.readOnlyHint === true,
      async run(args, signal) {
        const r = await client.callTool(t.name, args, signal);
        if (r.isError) throw new Error(r.text);
        return r.text;
      },
    });
  }
  return { tools: out, skipped };
}
