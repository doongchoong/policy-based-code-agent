export interface Replacement {
  start: number;
  end: number;
  text: string;
}

export function countOccurrences(source: string, needle: string): number {
  let n = 0;
  for (let i = source.indexOf(needle); i >= 0; i = source.indexOf(needle, i + 1)) n++;
  return n;
}

/**
 * old_string이 정확히 한 곳에 있는지 확인하고 바꿀 위치를 돌려준다.
 * 파일이 CRLF이고 모델이 LF로 보냈으면 CRLF로 맞춰 다시 찾는다.
 */
export function planReplace(source: string, oldStr: string, newStr: string): Replacement {
  if (!oldStr) throw new Error('old_string이 비어 있습니다. 바꿀 기존 문자열을 넣으세요.');
  if (oldStr === newStr) throw new Error('old_string과 new_string이 같습니다.');

  const variants: Array<[string, string]> = [[oldStr, newStr]];
  if (source.includes('\r\n') && !oldStr.includes('\r\n')) {
    variants.push([oldStr.replace(/\n/g, '\r\n'), newStr.replace(/\r?\n/g, '\r\n')]);
  }
  for (const [o, n] of variants) {
    const first = source.indexOf(o);
    if (first < 0) continue;
    if (source.indexOf(o, first + 1) >= 0) {
      throw new Error(
        `old_string이 ${countOccurrences(source, o)}곳에서 발견됩니다. 앞뒤 줄을 더 넣어 한 곳만 가리키게 하세요.`,
      );
    }
    return { start: first, end: first + o.length, text: n };
  }
  throw new Error(
    'old_string을 파일에서 찾지 못했습니다. read_file로 현재 내용을 다시 확인하세요(공백과 들여쓰기까지 같아야 합니다).',
  );
}

export function applyReplacement(source: string, r: Replacement): string {
  return source.slice(0, r.start) + r.text + source.slice(r.end);
}

/** read_file 결과: 줄 번호를 붙이고 offset/limit 범위만 돌려준다. */
export function numberLines(text: string, offset = 1, limit = 2000, maxLineChars = 2000): string {
  const lines = text.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const total = lines.length;
  if (total === 1 && lines[0] === '') return '(빈 파일)';

  const start = Math.max(1, Math.floor(offset));
  if (start > total) return `(파일은 ${total}줄입니다. offset ${start}은 범위를 벗어납니다.)`;
  const end = Math.min(total, start + Math.max(1, Math.floor(limit)) - 1);
  const width = String(end).length;

  const out: string[] = [];
  for (let n = start; n <= end; n++) {
    let line = lines[n - 1];
    if (line.length > maxLineChars) line = `${line.slice(0, maxLineChars)} …(줄이 길어 잘림)`;
    out.push(`${String(n).padStart(width)}\t${line}`);
  }
  if (start > 1 || end < total) {
    out.push(`\n(${total}줄 중 ${start}–${end}줄입니다. 나머지는 offset과 limit으로 읽으세요.)`);
  }
  return out.join('\n');
}
