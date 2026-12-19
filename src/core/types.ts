// OpenAI 호환 Chat Completions 규격에서 쓰는 타입. vscode에 의존하지 않는다.

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface ToolSpec {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface Usage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  /** OpenAI 호환 서버가 알려 주는 앞부분 캐시 적중 토큰 수(주는 서버만) */
  prompt_tokens_details?: { cached_tokens?: number };
}

/** 서버가 붙여 주는 x-ratelimit-* 헤더 값 */
export interface RateLimitInfo {
  limitRequests?: string;
  remainingRequests?: string;
  resetRequests?: string;
  limitTokens?: string;
  remainingTokens?: string;
  resetTokens?: string;
}

export interface CompletionResult {
  content: string;
  toolCalls: ToolCall[];
  finishReason: string | null;
  usage?: Usage;
}

export interface StreamCallbacks {
  onDelta?(text: string): void;
  onRateLimit?(info: RateLimitInfo): void;
  onWait?(seconds: number, reason: string): void;
}

export function isAbortError(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'AbortError';
}

export function abortError(): Error {
  const e = new Error('중단했습니다.');
  e.name = 'AbortError';
  return e;
}
