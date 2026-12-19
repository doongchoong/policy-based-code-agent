// 대화 하나의 크기와 세션 한도(상태). 판단은 policy/limit의 순수 함수가 하고, 여기는 값을 갖고 그 함수를 부른다.
// IDE에 의존하지 않는다(VS Code·이클립스가 같이 쓴다).
import { limitGate, NO_LIMIT, overThreshold, sizesOf, thresholdsWithin, type ContextLimit, type ContextLimitError } from './policy/limit';
import type { Usage } from './types';

/** 패널의 "컨텍스트 N%" 메시지 */
export interface ContextUsageView {
  type: 'contextUsage';
  tokens: number;
  window: number;
  source: ContextLimit['source'];
}

/** 대화 저장 파일에 남기는 값 */
export interface SavedUsage {
  contextTokens?: number;
  contextWindow?: number;
  contextSource?: 'policy' | 'setting' | 'model';
}

/** 저장 파일에서 읽은 토큰 수: 양의 정수만, 아니면 0 */
const countOf = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
const isSavedSource = (v: unknown): v is NonNullable<SavedUsage['contextSource']> => v === 'policy' || v === 'setting' || v === 'model';

/**
 * 대화(Conversation)마다 하나. 다시 연 대화는 저장해 둔 크기·한도로 시작하고, 대화를 시작하면(첫 질문) 지금 한도를 찾는다.
 * - 대화를 시작하기 전: 판단·화면에 저장해 둔 한도(savedLimit)를 쓴다.
 * - 시작한 뒤: 지금 한도(찾는 동안·못 찾으면 모름)를 쓴다. 저장해 둔 한도는 지금 한도를 모를 때 저장 파일에만 남긴다.
 */
export class UsageMeter {
  /** 지금 대화의 크기(마지막 모델 요청의 입력 + 출력 토큰). 패널의 "컨텍스트 N%" */
  tokens: number;
  /** 저장할 때의 한도(다시 연 대화) 또는 다시 확인한 한도 */
  savedLimit?: ContextLimit;
  /** 마지막 모델 요청에 실린 입력 토큰 수(서버가 알려 준 값) */
  lastPromptTokens = 0;
  /** 새 대화를 이미 권했는지(대화마다 한 번) */
  private suggested = false;
  /** 대화를 시작한 뒤의 지금 한도와, 그것을 찾는 중이면 끝날 때까지의 약속 */
  private live?: { limit: ContextLimit; ready: Promise<void> };

  constructor(saved: { tokens?: number; limit?: ContextLimit } = {}) {
    this.tokens = saved.tokens ?? 0;
    this.savedLimit = saved.limit;
  }

  /** 저장 파일의 값으로 만든다(모양이 틀린 값은 버린다). */
  static fromSaved(r: { contextTokens?: unknown; contextWindow?: unknown; contextSource?: unknown }): UsageMeter {
    const size = countOf(r.contextWindow);
    return new UsageMeter({
      tokens: countOf(r.contextTokens),
      limit: size && isSavedSource(r.contextSource) ? { size, source: r.contextSource, modelSize: 0 } : undefined,
    });
  }

  /** 대화를 시작했는지(첫 질문에서 지금 한도를 찾기 시작했는지) */
  get started(): boolean {
    return this.live !== undefined;
  }

  /** 판단에 쓰는 한도: 시작했으면 지금 한도, 아니면 저장해 둔 한도 */
  get limit(): ContextLimit | undefined {
    return this.live ? this.live.limit : this.savedLimit;
  }

  /** 대화를 시작할 때: 지금 한도를 찾기 시작한다(기다리지 않는다). 찾으면 found를 부른다. */
  start(find: () => Promise<ContextLimit>, found: (limit: ContextLimit) => void): void {
    const live = { limit: NO_LIMIT, ready: Promise.resolve() };
    this.live = live;
    live.ready = find()
      .then((limit) => {
        live.limit = limit;
        found(limit);
      })
      .catch(() => undefined);
  }

  /** 질문을 시작해도 되는지: 한도에 닿았으면 막는 이유. limit을 주면 그 한도로 본다. */
  gate(limit: ContextLimit | undefined = this.limit): ContextLimitError | undefined {
    return limitGate(this.tokens, limit);
  }

  /** 시작하기 전인데 저장해 둔 한도로는 넘었는지(그 뒤 한도가 늘었을 수 있으니 지금 한도를 다시 확인할 때) */
  get overSavedLimit(): boolean {
    return !this.live && this.gate() !== undefined;
  }

  /** 모델 요청 직전: 크기를 아는 대화는 지금 한도를 찾을 때까지 기다렸다가 본다. 닿았으면 오류를 던진다. */
  async beforeRequest(): Promise<void> {
    if (this.tokens > 0) await this.live?.ready;
    const e = limitGate(this.tokens, this.live?.limit);
    if (e) throw e;
  }

  /** 응답 하나의 사용량을 반영한다. 대화 크기가 바뀌었으면 true(화면에 다시 보낸다). */
  record(usage: Usage | undefined): boolean {
    const { prompt, conversation } = sizesOf(usage);
    if (prompt) this.lastPromptTokens = prompt;
    if (!conversation) return false;
    this.tokens = conversation;
    return true;
  }

  /** 긴 대화 정리·새 대화 권유 기준(지금 한도가 있으면 그 안으로 낮춘다) */
  thresholds(trim: number, suggest: number): { trim: number; suggest: number } {
    return thresholdsWithin(this.live?.limit.size ?? 0, trim, suggest);
  }

  /** 이번 질문 전에 지난 턴의 툴 결과를 줄일 기준. 지난 요청이 넘었으면 그 기준, 아니면 0 */
  trimAt(trim: number, suggest: number): number {
    const at = this.thresholds(trim, suggest).trim;
    return overThreshold(this.lastPromptTokens, at) ? at : 0;
  }

  /** 새 대화를 권할지(대화마다 한 번). 권하면 그 기준, 아니면 0 */
  takeNewChatSuggestion(trim: number, suggest: number): number {
    const at = this.thresholds(trim, suggest).suggest;
    if (this.suggested || !overThreshold(this.lastPromptTokens, at)) return 0;
    this.suggested = true;
    return at;
  }

  /** 되돌리기: 줄어든 크기는 다음 요청에서 서버가 알려 준다(그때까지 화면에 보이지 않는다). */
  rewound(): void {
    this.tokens = 0;
  }

  /** 화면의 "컨텍스트 N%". 크기를 모르면 보내지 않는다(undefined). */
  view(): ContextUsageView | undefined {
    if (!this.tokens) return undefined;
    const l = this.limit ?? NO_LIMIT;
    return { type: 'contextUsage', tokens: this.tokens, window: l.size, source: l.source };
  }

  /** 저장 파일에 남길 값: 지금 한도를 알면 그것, 모르면 저장해 둔 한도 */
  toSaved(): SavedUsage {
    const l = this.live?.limit.size ? this.live.limit : this.savedLimit;
    return {
      ...(this.tokens ? { contextTokens: this.tokens } : {}),
      ...(l?.size && l.source !== 'none' ? { contextWindow: l.size, contextSource: l.source } : {}),
    };
  }
}
