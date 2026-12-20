// 실행 결과를 모델에게 줄 글로 추린다: 출력 정리(색 코드·진행 줄), JUnit XML 요약, 글자 수에 맞춰 자르기.
// 프로세스를 띄우거나 파일을 읽지 않는다(host/exec.ts가 읽어 넘긴다). IDE에 의존하지 않는다.

/** 터미널 색·커서 코드를 빼고, 진행 표시처럼 \r로 덮어쓴 줄은 마지막 모습만 남긴다. */
export function cleanOutput(text: string): string {
  return text
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b\][^\u0007\u001b]*(\u0007|\u001b\\)/g, '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => (line.includes('\r') ? (line.split('\r').filter(Boolean).at(-1) ?? '') : line))
    .join('\n');
}

// ---------- JUnit XML ----------

export interface FailedTest {
  /** 클래스.테스트 */
  name: string;
  /** failure·error의 message */
  message: string;
  /** 스택 트레이스 앞부분 */
  detail: string;
}

export interface JUnitSummary {
  files: number;
  tests: number;
  failures: number;
  errors: number;
  skipped: number;
  failed: FailedTest[];
}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function unescapeXml(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (m, e: string) => {
      if (e[0] === '#') {
        const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    });
}

function attr(attrs: string, name: string): string {
  const m = attrs.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`));
  return m ? unescapeXml(m[2] ?? m[3] ?? '') : '';
}

/** 실패 하나당 남길 스택 트레이스 줄 수 */
const DETAIL_LINES = 6;
/** 요약에 넣을 실패한 테스트 수 */
const MAX_FAILED = 30;

/**
 * JUnit XML(Maven surefire, Gradle, ctest --output-junit 등) 하나를 읽는다. testsuite의 합계 대신 testcase를 세어,
 * testsuites로 감싼 파일도 두 번 세지 않는다. 테스트가 하나도 없으면 undefined.
 */
export function parseJUnit(xml: string): JUnitSummary | undefined {
  const out: JUnitSummary = { files: 1, tests: 0, failures: 0, errors: 0, skipped: 0, failed: [] };
  for (const m of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    out.tests++;
    const body = m[2] ?? '';
    const bad = body.match(/<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/);
    if (!bad) {
      if (/<skipped\b/.test(body)) out.skipped++;
      continue;
    }
    if (bad[1] === 'failure') out.failures++;
    else out.errors++;
    if (out.failed.length >= MAX_FAILED) continue;
    const cls = attr(m[1], 'classname');
    const name = attr(m[1], 'name');
    const text = unescapeXml(bad[3] ?? '').trim();
    const message = attr(bad[2], 'message') || text.split('\n')[0] || attr(bad[2], 'type');
    const detail = text
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l.trim() && l.trim() !== message.trim())
      .slice(0, DETAIL_LINES)
      .join('\n');
    out.failed.push({ name: cls && name ? `${cls}.${name}` : name || cls || '(이름 없음)', message: message.trim(), detail });
  }
  return out.tests ? out : undefined;
}

/** 여러 결과 파일의 요약을 합친다. */
export function mergeJUnit(list: readonly JUnitSummary[]): JUnitSummary | undefined {
  if (!list.length) return undefined;
  const out: JUnitSummary = { files: 0, tests: 0, failures: 0, errors: 0, skipped: 0, failed: [] };
  for (const s of list) {
    out.files += s.files;
    out.tests += s.tests;
    out.failures += s.failures;
    out.errors += s.errors;
    out.skipped += s.skipped;
    out.failed.push(...s.failed);
  }
  out.failed = out.failed.slice(0, MAX_FAILED);
  return out;
}

// ---------- 결과 글 ----------

export type RunStatus = 'passed' | 'failed' | 'timeout' | 'stopped';

export interface RunReport {
  /** 작업 이름 또는 명령 */
  what: Record<string, string>;
  status: RunStatus;
  exitCode: number | null;
  ms: number;
  output: string;
  junit?: JUnitSummary;
  /** 결과 글 끝에 붙일 안내(남은 프로세스를 껐음, 적용하지 않은 제안 등) */
  notes: string[];
}

/** 출력에서 실패를 알리는 줄(출력을 가운데서 잘랐을 때 잃지 않게 따로 모은다) */
const FAILURE_LINE = /\b(FAIL(ED|URE|S)?|ERROR|Errors?:|error(\[\w+\])?:|Exception|AssertionError|assert(ion)? failed|panicked|BUILD FAILURE|Tests? failed)\b/;
const MAX_FAILURE_LINES = 30;

/**
 * 글이 max자를 넘으면 앞을 조금, 끝을 많이 남긴다(실패와 요약은 보통 끝에 나온다). 줄 단위로 자른다.
 */
export function keepEnds(text: string, max: number): string {
  if (text.length <= max) return text;
  const headMax = Math.floor(max * 0.15);
  const tailMax = max - headMax - 40;
  let head = text.slice(0, headMax);
  const hn = head.lastIndexOf('\n');
  if (hn > headMax / 2) head = head.slice(0, hn);
  let tail = text.slice(text.length - Math.max(0, tailMax));
  const tn = tail.indexOf('\n');
  if (tn >= 0 && tn < tail.length / 2) tail = tail.slice(tn + 1);
  return `${head}\n…(가운데 ${text.length - head.length - tail.length}자 생략)…\n${tail}`;
}

/**
 * 모델에게 줄 결과 글. 첫 줄은 JSON(상태·종료 코드·걸린 시간), 그다음 테스트 요약(JUnit), 실패 줄, 출력 끝부분 순서.
 * 전체가 max자를 넘지 않게 출력 쪽을 줄인다(에이전트가 뒤를 잘라 실패를 잃지 않도록).
 */
export function formatRunReport(r: RunReport, max: number): string {
  const head = JSON.stringify({ status: r.status, ...r.what, exit_code: r.exitCode, ms: r.ms });
  const parts: string[] = [head];
  if (r.junit) {
    const j = r.junit;
    parts.push(`테스트 ${j.tests}개: 실패 ${j.failures}, 오류 ${j.errors}, 건너뜀 ${j.skipped} (JUnit 결과 파일 ${j.files}개)`);
    if (j.failed.length) {
      const lines = j.failed.map((f) => `- ${f.name}: ${f.message}${f.detail ? `\n${f.detail.replace(/^/gm, '    ')}` : ''}`);
      parts.push(`실패한 테스트:\n${keepEnds(lines.join('\n'), Math.floor(max * 0.5))}`);
    }
  }
  for (const n of r.notes) parts.push(n);
  const fixed = parts.join('\n');
  const output = cleanOutput(r.output).trim();
  if (!output) return `${fixed}\n(출력 없음)`.slice(0, max);
  let budget = max - fixed.length - 40;
  if (output.length > budget) {
    // 가운데를 자르면 거기 있던 실패가 사라지므로, 실패 줄을 먼저 따로 모은다.
    const failures = output.split('\n').filter((l) => FAILURE_LINE.test(l)).slice(0, MAX_FAILURE_LINES);
    if (failures.length && !r.junit) {
      const block = `실패·오류 줄:\n${keepEnds(failures.map((l) => l.slice(0, 300)).join('\n'), Math.floor(budget * 0.3))}`;
      parts.push(block);
      budget -= block.length + 1;
    }
  }
  if (budget < 200) return parts.join('\n').slice(0, max);
  parts.push(`출력${output.length > budget ? '(앞·끝부분)' : ''}:\n${keepEnds(output, budget)}`);
  return parts.join('\n').slice(0, max);
}
