// 세션 한도의 판단. 값을 받아 결과만 돌려주는 순수 함수만 둔다(상태는 usageMeter가 갖는다). IDE에 의존하지 않는다.
import type { Usage } from '../types';

/** 세션 한도와 그 출처. policy: 원격 설정, setting: 로컬 설정, model: 모델 크기, none: 모름 */
export interface ContextLimit {
  size: number;
  source: 'policy' | 'setting' | 'model' | 'none';
  /** /v1/models가 알려 준 모델 크기(모르면 0) */
  modelSize: number;
}

/** 한도를 모를 때 */
export const NO_LIMIT: ContextLimit = Object.freeze({ size: 0, source: 'none', modelSize: 0 }) as ContextLimit;

/** 대화가 세션 한도에 닿았는지(한도를 모르면 false) */
export const overContextLimit = (tokens: number, limit: number): boolean => limit > 0 && tokens >= limit;

/** 세션 한도에 닿아 모델 요청을 하지 않을 때. 호스트는 새 대화를 권한다. */
export class ContextLimitError extends Error {
  constructor(
    readonly tokens: number,
    readonly limit: number,
    readonly source: ContextLimit['source'],
  ) {
    super(
      `이 대화가 ${source === 'policy' ? '정책이 정한 ' : ''}세션 한도(${limit.toLocaleString('en-US')}토큰)에 닿아 더 이어갈 수 없습니다(지금 ${tokens.toLocaleString('en-US')}토큰). 새 대화를 시작하세요.`,
    );
  }
}

/** 보내도 되는지: 한도에 닿았으면 막는 이유(오류), 아니면 undefined. 한도를 모르면 막지 않는다. */
export function limitGate(tokens: number, limit: ContextLimit | undefined): ContextLimitError | undefined {
  return limit && overContextLimit(tokens, limit.size) ? new ContextLimitError(tokens, limit.size, limit.source) : undefined;
}

/** 세션 한도 중 긴 대화 정리·새 대화 권유가 늦어도 동작해야 하는 비율 */
export const TRIM_SHARE = 0.6;
export const SUGGEST_SHARE = 0.8;

/**
 * 세션 한도가 있으면 긴 대화 정리(trim)·새 대화 권유(suggest) 기준을 한도 안으로 낮춘다.
 * 정책이 한도를 작게 잡아도 두 기능이 한도에 막히기 전에 먼저 동작하게 하려는 것이다. 0(끔)은 그대로 둔다.
 */
export function thresholdsWithin(limit: number, trim: number, suggest: number): { trim: number; suggest: number } {
  if (!(limit > 0)) return { trim, suggest };
  const cap = (v: number, share: number) => (v > 0 ? Math.min(v, Math.max(1, Math.floor(limit * share))) : 0);
  return { trim: cap(trim, TRIM_SHARE), suggest: cap(suggest, SUGGEST_SHARE) };
}

/** 지난 요청의 입력 크기가 기준을 넘었는지(기준 0이면 끔) */
export const overThreshold = (lastPrompt: number, at: number): boolean => at > 0 && lastPrompt >= at;

/** 응답 하나의 사용량에서: 그 요청의 입력 크기, 지금 대화의 크기(다음 요청에는 이번 입력과 출력이 모두 실린다). 모르면 0 */
export function sizesOf(usage: Usage | undefined): { prompt: number; conversation: number } {
  return {
    prompt: usage?.prompt_tokens ?? usage?.total_tokens ?? 0,
    conversation: (usage?.prompt_tokens ?? 0) + (usage?.completion_tokens ?? 0) || (usage?.total_tokens ?? 0),
  };
}
