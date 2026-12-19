import type { ChatMessage } from './types';

/**
 * 대화 압축. 켜면 모델이 최종 답변 끝에 이번 턴의 입력 요약·응답 요약을 덧붙이고,
 * 턴이 끝나면 그 턴의 원문(질문 첨부, 툴 호출·결과, 답변)을 요약 한 쌍으로 바꾼다.
 * 요약은 뒤에 덧붙기만 하고 다시 고치지 않으므로, 앞부분이 그대로라 서버의 앞부분 캐시가 계속 맞는다.
 */

export const SUMMARY_OPEN = '<turn-summary>';
export const SUMMARY_CLOSE = '</turn-summary>';
const INPUT_LABEL = '[입력 요약]';
export const OUTPUT_LABEL = '[응답 요약]';

/** 요약 하나의 최대 길이(모델이 너무 길게 써도 기록이 불어나지 않게) */
const SUMMARY_MAX_CHARS = 1500;
/** 기록에 원문으로 남길 질문 길이. 넘으면 앞부분만 남기고 입력 요약에 맡긴다. */
const QUESTION_MAX_CHARS = 1500;
const QUESTION_KEEP_CHARS = 1000;
/** 모델이 요약을 빼먹었을 때 대신 남길 답변 길이 */
const FALLBACK_ANSWER_CHARS = 600;

/** 시스템 프롬프트 끝에 붙이는 규칙. 하네스를 원격 설정이 바꿔도 확장이 늘 붙인다. */
export const COMPRESSION_RULES = `## 대화 압축 (확장이 붙인 규칙)
이 대화는 압축됩니다. 턴이 끝나면 그 턴의 원문(질문에 붙은 정보, 툴 호출과 결과, 답변)은 지워지고, 질문과 아래 요약만 다음 턴에 남습니다.
- 모든 최종 답변 끝에(툴을 쓰지 않은 짧은 답변이나 되묻는 답변도 빠짐없이) 아래 형식으로 요약을 덧붙이세요. 사용자에게는 보이지 않습니다. 빠뜨리면 이번 턴 내용을 다음 턴에 잃습니다.
- 툴을 부르는 중간 응답에는 쓰지 마세요. 답변 본문에서 이 형식이나 요약을 언급하지 마세요.
${SUMMARY_OPEN}
${INPUT_LABEL} 사용자가 요청한 것과 조건, 질문할 때 보고 있던 파일, 툴로 확인한 사실(경로:줄 포함)
${OUTPUT_LABEL} 결론, 고친 파일과 상태(적용 / 체크아웃 대기 제안), 번호를 매긴 선택지는 번호째, 사용자에게 물은 것과 남은 일
${SUMMARY_CLOSE}
- 요약은 합쳐서 600자 안으로, 다음 턴에 필요한 사실만 씁니다.
- 이전 턴의 "${OUTPUT_LABEL}"은 줄인 기록일 뿐입니다. 답변은 평소처럼 충분히 쓰세요. 이전 턴의 코드나 파일 내용이 필요하면 다시 읽으세요.`;

/**
 * 압축을 껐지만 기록에 요약한 턴이 남아 있을 때 붙이는 안내. 요약을 쓰라는 지시는 없다.
 * (규칙을 빼면 모델이 "[응답 요약]"이 줄인 기록이라는 것을 모르게 되므로)
 */
export const COMPRESSED_HISTORY_NOTE = `## 줄인 기록 (확장이 붙인 안내)
이전 턴 중 "${INPUT_LABEL}"·"${OUTPUT_LABEL}"이 붙은 것은 대화 압축으로 원문을 지우고 남긴 요약입니다. 그 턴의 코드나 파일 내용이 필요하면 다시 읽으세요. 답변은 평소처럼 충분히 쓰고, 요약 형식은 쓰지 마세요.`;

export interface TurnSummary {
  input: string;
  output: string;
  /** 모델이 요약을 빼먹어 확장이 대신 만들었는지 */
  generated: boolean;
}

/**
 * 스트리밍 중 요약 블록을 화면에서 숨긴다. 표시(<turn-summary>)가 조각으로 쪼개져 와도 잡도록
 * 표시의 앞부분일 수 있는 꼬리는 잠깐 붙잡아 둔다.
 */
export class SummaryFilter {
  private held = '';
  private hiding = false;

  /** 들어온 조각 중 화면에 보여 줄 부분 */
  feed(text: string): string {
    if (this.hiding) return '';
    const s = this.held + text;
    const at = s.indexOf(SUMMARY_OPEN);
    if (at >= 0) {
      this.hiding = true;
      this.held = '';
      return s.slice(0, at);
    }
    const keep = partialSuffix(s, SUMMARY_OPEN);
    this.held = s.slice(s.length - keep);
    return s.slice(0, s.length - keep);
  }

  /** 응답이 끝났을 때 붙잡아 둔 꼬리(표시가 아니었던 것) */
  end(): string {
    const rest = this.hiding ? '' : this.held;
    this.held = '';
    this.hiding = false;
    return rest;
  }
}

/** s의 끝이 mark의 앞부분과 겹치는 가장 긴 길이 */
function partialSuffix(s: string, mark: string): number {
  for (let n = Math.min(mark.length - 1, s.length); n > 0; n--) {
    if (s.endsWith(mark.slice(0, n))) return n;
  }
  return 0;
}

function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length <= max ? t : `${t.slice(0, max)}…`;
}

/** 답변에서 요약 블록을 떼어 낸다. 블록이 여럿이면 마지막 것을 쓴다. 닫는 표시가 없어도 끝까지를 요약으로 본다. */
export function splitSummary(content: string): { visible: string; summary?: Omit<TurnSummary, 'generated'> } {
  const at = content.lastIndexOf(SUMMARY_OPEN);
  if (at < 0) return { visible: content };
  const first = content.indexOf(SUMMARY_OPEN);
  const visible = content.slice(0, first).trimEnd();
  let body = content.slice(at + SUMMARY_OPEN.length);
  const close = body.indexOf(SUMMARY_CLOSE);
  if (close >= 0) body = body.slice(0, close);
  const i = body.indexOf(INPUT_LABEL);
  const o = body.indexOf(OUTPUT_LABEL);
  let input = '';
  let output: string;
  if (o >= 0) {
    output = body.slice(o + OUTPUT_LABEL.length);
    if (i >= 0 && i < o) input = body.slice(i + INPUT_LABEL.length, o);
  } else if (i >= 0) {
    input = body.slice(i + INPUT_LABEL.length);
    output = '';
  } else {
    output = body;
  }
  input = clip(input, SUMMARY_MAX_CHARS);
  output = clip(output, SUMMARY_MAX_CHARS);
  if (!input && !output) return { visible };
  return { visible, summary: { input, output } };
}

/** 툴 호출 하나를 짧게: read_file src/A.java */
function describeCall(name: string, rawArgs: string): string {
  try {
    const a = JSON.parse(rawArgs || '{}') as Record<string, unknown>;
    const key = [a.path, a.pattern, Array.isArray(a.paths) ? a.paths.join(', ') : undefined].find(
      (v): v is string => typeof v === 'string' && v.length > 0,
    );
    return key ? `${name} ${clip(key, 120)}` : name;
  } catch {
    return name;
  }
}

/**
 * 모델이 요약을 빼먹었거나 중단·오류로 끝난 턴의 요약을 확장이 만든다.
 * 툴 결과는 담지 않는다(필요하면 다음 턴에 다시 읽게).
 */
export function fallbackSummary(turn: ChatMessage[], ending?: string): TurnSummary {
  const calls: string[] = [];
  let answer = '';
  for (const m of turn) {
    if (m.role !== 'assistant') continue;
    for (const c of m.tool_calls ?? []) calls.push(describeCall(c.function.name, c.function.arguments));
    if (m.content) answer = splitSummary(m.content).visible;
  }
  const input = calls.length ? `(자동 요약) 부른 툴: ${calls.join('; ')}` : '';
  const parts = [];
  if (answer.trim()) parts.push(`(자동 요약) 답변 앞부분: ${clip(answer, FALLBACK_ANSWER_CHARS)}`);
  if (ending) parts.push(`(${ending})`);
  return { input: clip(input, SUMMARY_MAX_CHARS), output: parts.join(' ') || '(답변 없이 끝남)', generated: true };
}

/** 이번 턴에서 모델이 쓴 요약을 찾는다(마지막 응답부터). */
export function findSummary(turn: ChatMessage[]): TurnSummary | undefined {
  for (let i = turn.length - 1; i >= 0; i--) {
    const m = turn[i];
    if (m.role !== 'assistant' || !m.content) continue;
    const s = splitSummary(m.content).summary;
    if (s) return { ...s, generated: false };
  }
  return undefined;
}

/** 기록에 남길 질문. 길면 앞부분만 남기고 나머지는 입력 요약에 맡긴다. */
export function questionForHistory(question: string): string {
  const q = question.trim();
  if (q.length <= QUESTION_MAX_CHARS) return q;
  return `${q.slice(0, QUESTION_KEEP_CHARS)}\n…(이하 ${q.length - QUESTION_KEEP_CHARS}자 생략, 입력 요약 참고)`;
}

/** 한 턴을 요약 한 쌍(user, assistant)으로 바꾼 메시지 */
export function compactTurn(question: string, s: TurnSummary): [ChatMessage, ChatMessage] {
  const user = s.input ? `${questionForHistory(question)}\n\n${INPUT_LABEL} ${s.input}` : questionForHistory(question);
  return [
    { role: 'user', content: user },
    { role: 'assistant', content: `${OUTPUT_LABEL} ${s.output}` },
  ];
}
