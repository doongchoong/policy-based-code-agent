// 긴 대화 자동 정리: 지난 턴의 툴 결과(파일 내용, 검색 결과)를 짧은 안내로 바꿔 보내는 양을 줄인다.
// 대화의 뼈대(질문, 답변, 툴 호출과 그 인자)는 그대로 두므로 모델은 무엇을 했는지 알고, 필요하면 다시 읽는다.
// 서버의 앞부분 캐시는 줄인 지점부터 한 번 깨지므로, 기준을 넘었을 때 한꺼번에 줄인다.

import type { ChatMessage } from './types';

export const TRIMMED_MARK = '(지난 턴의 툴 결과라 줄였습니다';
/** 이보다 짧은 결과는 줄여도 얻는 게 없어 그대로 둔다. */
export const TRIM_MIN_CHARS = 400;

export interface TrimResult {
  /** 줄인 툴 결과 수 */
  count: number;
  /** 줄어든 글자 수 */
  saved: number;
}

function argsPreview(args: string): string {
  const t = args.replace(/\s+/g, ' ').trim();
  return t.length > 120 ? `${t.slice(0, 120)}…` : t;
}

/**
 * messages를 그 자리에서 고친다. 최근 keepTurns개 턴(마지막 user 메시지들부터 끝까지)은 건드리지 않는다.
 * 이미 줄인 결과, 짧은 결과는 그대로 둔다.
 */
export function trimOldToolResults(messages: ChatMessage[], keepTurns = 1, minChars = TRIM_MIN_CHARS): TrimResult {
  const userAt = messages.flatMap((m, i) => (m.role === 'user' ? [i] : []));
  const end = keepTurns > 0 ? (userAt.at(-keepTurns) ?? 0) : messages.length;
  const calls = new Map<string, { name: string; args: string }>();
  for (const m of messages) {
    if (m.role === 'assistant') for (const c of m.tool_calls ?? []) calls.set(c.id, { name: c.function.name, args: c.function.arguments });
  }
  const result: TrimResult = { count: 0, saved: 0 };
  for (let i = 0; i < end; i++) {
    const m = messages[i];
    if (m.role !== 'tool' || m.content.length < minChars || m.content.startsWith(TRIMMED_MARK)) continue;
    const call = calls.get(m.tool_call_id);
    const what = call ? `: ${call.name} ${argsPreview(call.args)}` : '';
    const content = `${TRIMMED_MARK}${what} → 원래 ${m.content.length.toLocaleString('en-US')}자. 지금 내용이 필요하면 다시 부르세요.)`;
    result.saved += m.content.length - content.length;
    result.count++;
    // 실행 기록이 메시지를 같은 객체인지로 비교하므로 새 객체로 바꾼다.
    messages[i] = { role: 'tool', tool_call_id: m.tool_call_id, content };
  }
  return result;
}
