// IDE가 알고 있는 문제(컴파일 오류·경고)를 모델에게 줄 글로 만든다. IDE에 의존하지 않는다.
// VS Code는 languages.getDiagnostics(), 이클립스는 IMarker.PROBLEM 마커에서 Problem을 채운다.

export type ProblemSeverity = 'error' | 'warning' | 'info';

export interface Problem {
  /** 워크스페이스 기준 경로 */
  path: string;
  /** 1부터 */
  line: number;
  /** 1부터 */
  column: number;
  severity: ProblemSeverity;
  message: string;
  /** 진단을 낸 도구(예: ts, javac, eslint) */
  source?: string;
  code?: string;
}

export const PROBLEMS_MAX = 200;
const MESSAGE_MAX = 300;

const RANK: Record<ProblemSeverity, number> = { error: 0, warning: 1, info: 2 };
const NAME: Record<ProblemSeverity, string> = { error: '오류', warning: '경고', info: '정보' };

/** severity 이상(오류 > 경고 > 정보)만 남긴다. */
export function atLeast(problems: Problem[], min: ProblemSeverity): Problem[] {
  return problems.filter((p) => RANK[p.severity] <= RANK[min]);
}

/** 한 줄로 줄이고 길면 자른다(여러 줄짜리 메시지가 목록을 흩뜨리지 않게). */
function oneLine(message: string): string {
  const t = message.replace(/\s+/g, ' ').trim();
  return t.length > MESSAGE_MAX ? `${t.slice(0, MESSAGE_MAX)}…` : t;
}

/**
 * 모델에게 줄 문제 목록. 오류부터, 같은 등급은 경로·줄 순서. 상한을 넘으면 개수만 알린다.
 * @param scope 찾은 범위(경로). 없으면 워크스페이스 전체
 */
export function formatProblems(problems: Problem[], scope?: string, max = PROBLEMS_MAX): string {
  const where = scope ? `${scope}에서` : '워크스페이스에서';
  if (!problems.length) {
    return `${where} IDE가 알고 있는 문제가 없습니다. (IDE가 아직 분석하지 않은 파일이나, 언어 지원 확장이 없는 언어는 나오지 않습니다.)`;
  }
  const sorted = [...problems].sort(
    (a, b) => RANK[a.severity] - RANK[b.severity] || a.path.localeCompare(b.path) || a.line - b.line || a.column - b.column,
  );
  const count = (s: ProblemSeverity) => problems.filter((p) => p.severity === s).length;
  const parts = (['error', 'warning', 'info'] as const).filter((s) => count(s)).map((s) => `${NAME[s]} ${count(s)}개`);
  const lines = [`${where} ${parts.join(', ')}`];
  for (const p of sorted.slice(0, max)) {
    const tag = p.source || p.code ? ` [${[p.source, p.code].filter(Boolean).join(' ')}]` : '';
    lines.push(`${p.path}:${p.line}:${p.column} ${NAME[p.severity]}${tag} ${oneLine(p.message)}`);
  }
  if (sorted.length > max) lines.push(`…외 ${sorted.length - max}개. path로 범위를 좁혀 다시 보세요.`);
  return lines.join('\n');
}
