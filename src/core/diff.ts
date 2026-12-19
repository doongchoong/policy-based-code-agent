// 두 글의 줄 단위 차이. 채팅 화면에 수정 내용을 보여 줄 때 쓴다.
// 형상관리 도구(git 등)를 쓰지 않고, 메모리에 있는 고치기 전·후 글만 비교한다. vscode에 의존하지 않는다.

/** ' ' 같음, '-' 지움, '+' 넣음 */
export type DiffKind = ' ' | '-' | '+';

export interface DiffLine {
  k: DiffKind;
  /** 줄 내용(줄바꿈 제외). 너무 길면 잘라 끝에 … 를 붙인다. */
  s: string;
  /** 고치기 전 줄 번호(1부터). '+' 줄에는 없다. */
  a?: number;
  /** 고친 뒤 줄 번호(1부터). '-' 줄에는 없다. */
  b?: number;
  /** 짝을 이룬 -/+ 줄에서 실제로 바뀐 글자 범위 [시작, 끝). 두 줄이 많이 다르면 없다. */
  m?: [number, number];
}

export interface DiffHunk {
  /** 고치기 전 시작 줄, 줄 수 */
  a: number;
  al: number;
  /** 고친 뒤 시작 줄, 줄 수 */
  b: number;
  bl: number;
  lines: DiffLine[];
}

export interface LineDiff {
  /** 전체에서 넣은 줄 수, 지운 줄 수(잘라 낸 부분 포함) */
  added: number;
  removed: number;
  hunks: DiffHunk[];
  /** maxLines를 넘어 뒤쪽을 잘랐는지 */
  truncated: boolean;
}

/** 화면에 보내는 파일 하나의 수정 내용 */
export interface FileDiff extends LineDiff {
  /** 워크스페이스 기준 상대 경로 */
  path: string;
  isNew?: boolean;
  /** 파일에는 반영하지 않고 제안으로 쌓았는지(체크아웃 전이거나 작업 모드가 '제안만') */
  pending?: boolean;
  /** 반영하고 저장까지 했는지(자동 모드) */
  saved?: boolean;
  /** 삭제 제안(줄은 지워질 내용) */
  deleted?: boolean;
}

export interface DiffOptions {
  /** 바뀐 줄 앞뒤로 보여 줄 같은 줄 수(기본 3) */
  context?: number;
  /** 화면에 보낼 최대 줄 수(기본 300) */
  maxLines?: number;
  /** 줄 하나의 최대 글자 수(기본 400) */
  maxLineChars?: number;
  /** 비교 표의 최대 칸 수. 넘으면 바뀐 구간을 통째로 지우고 넣은 것으로 본다(기본 400만). */
  maxCells?: number;
}

/** 줄로 나눈다. 끝의 줄바꿈 하나는 빈 줄로 치지 않는다. CRLF도 받는다. */
export function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split(/\r\n|\r|\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

interface Op {
  k: DiffKind;
  /** 0부터. 없으면 -1 */
  ai: number;
  bi: number;
}

export function diffLines(before: string, after: string, opts: DiffOptions = {}): LineDiff {
  const context = opts.context ?? 3;
  const maxLines = opts.maxLines ?? 300;
  const maxLineChars = opts.maxLineChars ?? 400;
  const A = splitLines(before);
  const B = splitLines(after);
  const ops = lineOps(A, B, opts.maxCells ?? 4_000_000);

  let added = 0;
  let removed = 0;
  for (const o of ops) {
    if (o.k === '+') added++;
    else if (o.k === '-') removed++;
  }

  const hunks: DiffHunk[] = [];
  let truncated = false;
  let budget = maxLines;
  for (const [s, e] of groupChanges(ops, context)) {
    if (budget <= 0) {
      truncated = true;
      break;
    }
    let slice = ops.slice(s, e);
    if (slice.length > budget) {
      slice = slice.slice(0, budget);
      truncated = true;
    }
    budget -= slice.length;
    const lines = slice.map((o): DiffLine => {
      const line: DiffLine = { k: o.k, s: o.k === '+' ? B[o.bi] : A[o.ai] };
      if (o.ai >= 0) line.a = o.ai + 1;
      if (o.bi >= 0) line.b = o.bi + 1;
      return line;
    });
    markPairs(lines);
    for (const l of lines) clip(l, maxLineChars);
    hunks.push(hunkOf(ops, s, lines));
    if (truncated) break;
  }
  return { added, removed, hunks, truncated };
}

/** 같은 앞부분·뒷부분을 떼고 가운데만 최장 공통 부분열로 비교한다. */
function lineOps(A: string[], B: string[], maxCells: number): Op[] {
  let pre = 0;
  while (pre < A.length && pre < B.length && A[pre] === B[pre]) pre++;
  let suf = 0;
  while (suf < A.length - pre && suf < B.length - pre && A[A.length - 1 - suf] === B[B.length - 1 - suf]) suf++;

  const ops: Op[] = [];
  for (let i = 0; i < pre; i++) ops.push({ k: ' ', ai: i, bi: i });
  middle(A, B, pre, A.length - suf, pre, B.length - suf, maxCells, ops);
  for (let i = suf; i > 0; i--) ops.push({ k: ' ', ai: A.length - i, bi: B.length - i });
  return deletionsFirst(ops);
}

function middle(A: string[], B: string[], a0: number, a1: number, b0: number, b1: number, maxCells: number, ops: Op[]): void {
  const n = a1 - a0;
  const m = b1 - b0;
  if (n === 0 || m === 0 || (n + 1) * (m + 1) > maxCells) {
    for (let i = a0; i < a1; i++) ops.push({ k: '-', ai: i, bi: -1 });
    for (let j = b0; j < b1; j++) ops.push({ k: '+', ai: -1, bi: j });
    return;
  }
  // L[i][j] = A[a0+i..], B[b0+j..]의 최장 공통 부분열 길이
  const W = m + 1;
  const L = Math.min(n, m) < 65535 ? new Uint16Array((n + 1) * W) : new Uint32Array((n + 1) * W);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      L[i * W + j] = A[a0 + i] === B[b0 + j] ? L[(i + 1) * W + j + 1] + 1 : Math.max(L[(i + 1) * W + j], L[i * W + j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (A[a0 + i] === B[b0 + j]) {
      ops.push({ k: ' ', ai: a0 + i, bi: b0 + j });
      i++;
      j++;
    } else if (L[(i + 1) * W + j] >= L[i * W + j + 1]) {
      ops.push({ k: '-', ai: a0 + i, bi: -1 });
      i++;
    } else {
      ops.push({ k: '+', ai: -1, bi: b0 + j });
      j++;
    }
  }
  for (; i < n; i++) ops.push({ k: '-', ai: a0 + i, bi: -1 });
  for (; j < m; j++) ops.push({ k: '+', ai: -1, bi: b0 + j });
}

/** 바뀐 구간마다 지운 줄을 넣은 줄보다 앞에 둔다(읽기 쉬운 순서). */
function deletionsFirst(ops: Op[]): Op[] {
  const out: Op[] = [];
  let i = 0;
  while (i < ops.length) {
    if (ops[i].k === ' ') {
      out.push(ops[i++]);
      continue;
    }
    const run: Op[] = [];
    while (i < ops.length && ops[i].k !== ' ') run.push(ops[i++]);
    out.push(...run.filter((o) => o.k === '-'), ...run.filter((o) => o.k === '+'));
  }
  return out;
}

/** 바뀐 줄을 앞뒤 context 줄과 묶는다. 묶음끼리 겹치거나 맞닿으면 합친다. */
function groupChanges(ops: Op[], context: number): Array<[number, number]> {
  const groups: Array<[number, number]> = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].k === ' ') continue;
    const s = Math.max(0, i - context);
    const e = Math.min(ops.length, i + context + 1);
    const last = groups[groups.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else groups.push([s, e]);
  }
  return groups;
}

function hunkOf(ops: Op[], start: number, lines: DiffLine[]): DiffHunk {
  let aBefore = 0;
  let bBefore = 0;
  for (let i = 0; i < start; i++) {
    if (ops[i].k !== '+') aBefore++;
    if (ops[i].k !== '-') bBefore++;
  }
  const al = lines.filter((l) => l.k !== '+').length;
  const bl = lines.filter((l) => l.k !== '-').length;
  return { a: al ? aBefore + 1 : aBefore, al, b: bl ? bBefore + 1 : bBefore, bl, lines };
}

/** 이어진 '-' 줄들 바로 뒤의 '+' 줄들을 차례로 짝지어, 실제로 바뀐 글자 범위를 표시한다. */
function markPairs(lines: DiffLine[]): void {
  let i = 0;
  while (i < lines.length) {
    if (lines[i].k !== '-') {
      i++;
      continue;
    }
    const del: DiffLine[] = [];
    while (i < lines.length && lines[i].k === '-') del.push(lines[i++]);
    const add: DiffLine[] = [];
    while (i < lines.length && lines[i].k === '+') add.push(lines[i++]);
    for (let k = 0; k < Math.min(del.length, add.length); k++) markPair(del[k], add[k]);
  }
}

function markPair(x: DiffLine, y: DiffLine): void {
  const xs = x.s;
  const ys = y.s;
  const max = Math.max(xs.length, ys.length);
  let p = 0;
  while (p < xs.length && p < ys.length && xs[p] === ys[p]) p++;
  let q = 0;
  while (q < xs.length - p && q < ys.length - p && xs[xs.length - 1 - q] === ys[ys.length - 1 - q]) q++;
  // 같은 부분이 적으면 줄 전체가 바뀐 것으로 본다(표시하지 않음).
  if (max === 0 || p + q === 0 || (p + q) / max < 0.3) return;
  x.m = [p, xs.length - q];
  y.m = [p, ys.length - q];
}

function clip(l: DiffLine, max: number): void {
  if (l.s.length <= max) return;
  l.s = `${l.s.slice(0, max)}…`;
  if (l.m) l.m = [Math.min(l.m[0], max), Math.min(l.m[1], max)];
}
