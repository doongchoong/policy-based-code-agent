/**
 * 질문에 붙이는 "지금 보고 있는 편집기" 정보. IDE에 의존하지 않는다.
 * VS Code는 activeTextEditor, 이클립스는 ITextEditor·ITextSelection에서 값을 채워 쓴다.
 */
export interface EditorContext {
  /** 워크스페이스 기준 경로(슬래시 구분). 경로 검사를 통과한 파일만 담는다. */
  path: string;
  /** 언어 이름(java 등). 모르면 생략 */
  language?: string;
  /** 커서 줄(1부터) */
  line: number;
  /** 선택이 있으면 선택한 줄 범위(1부터, 끝 포함)와 글. attached면 같은 줄을 첨부로도 붙여서 글은 보내지 않는다. */
  selection?: { start: number; end: number; text: string; attached?: boolean };
  /** 저장하지 않은 수정이 있는지 */
  dirty?: boolean;
}

/** 화면 칩·말풍선에 보여 줄 요약(선택한 글은 보내지 않는다) */
export interface EditorContextSummary {
  path: string;
  /** 커서 줄, 선택이 있으면 선택 시작 줄 */
  line: number;
  /** 선택이 여러 줄이면 끝 줄 */
  endLine?: number;
  selected: boolean;
}

export const SELECTION_MAX_LINES = 50;
export const SELECTION_MAX_CHARS = 4000;

/** 선택한 글을 줄·글자 상한으로 자른다. 줄 중간에서 자르지 않도록 글자 상한은 줄 단위로 맞춘다. */
export function clipSelection(
  text: string,
  maxLines = SELECTION_MAX_LINES,
  maxChars = SELECTION_MAX_CHARS,
): { text: string; lines: number; truncated: boolean } {
  const all = text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');
  const kept: string[] = [];
  let size = 0;
  for (const line of all) {
    if (kept.length >= maxLines) break;
    if (size + line.length + 1 > maxChars) {
      // 첫 줄부터 너무 길면 그 줄만 잘라서라도 넣는다.
      if (!kept.length) kept.push(line.slice(0, maxChars));
      break;
    }
    kept.push(line);
    size += line.length + 1;
  }
  const truncated = kept.length < all.length || (kept.length === 1 && kept[0].length < all[0].length);
  return { text: kept.join('\n'), lines: kept.length, truncated };
}

const LANG_NAMES: Record<string, string> = { plaintext: '', typescriptreact: 'tsx', javascriptreact: 'jsx' };

/** 선택이 있는지(공백만 고른 것은 선택으로 보지 않는다) */
function hasSelection(c: EditorContext): c is EditorContext & { selection: NonNullable<EditorContext['selection']> } {
  return !!c.selection && c.selection.text.trim() !== '';
}

function range(start: number, end: number): string {
  return end > start ? `${start}–${end}줄` : `${start}줄`;
}

/** 코드 펜스. 선택한 글 안의 ``` 보다 길게 만든다. */
function fence(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  return '`'.repeat(Math.max(3, longest + 1));
}

/** 모델에게 보낼 "현재 정보" 문단 */
export function formatEditorContext(c: EditorContext): string {
  const lang = c.language === undefined ? '' : (LANG_NAMES[c.language] ?? c.language);
  const lines = [
    '[IDE 현재 정보] 사용자가 질문할 때 보고 있던 편집기입니다. "이 파일", "여기", "선택한 부분"은 이것을 가리킵니다. 질문과 관계없으면 무시하세요.',
    `- 파일: ${c.path}${lang ? ` (${lang})` : ''}`,
  ];
  if (hasSelection(c)) {
    lines.push(`- 선택: ${range(c.selection.start, c.selection.end)}${c.selection.attached ? ' (내용은 아래 [첨부 파일]에 있습니다)' : ''}`);
  } else {
    lines.push(`- 커서: ${c.line}줄`);
  }
  if (c.dirty) lines.push('- 저장하지 않은 수정이 있습니다.');
  if (hasSelection(c) && !c.selection.attached) {
    const clip = clipSelection(c.selection.text);
    const f = fence(clip.text);
    lines.push('', `선택한 부분:`, `${f}${lang}`, clip.text, f);
    if (clip.truncated) {
      lines.push(`(선택이 길어 앞 ${clip.lines}줄만 넣었습니다. 나머지는 read_file로 읽으세요.)`);
    }
  }
  return lines.join('\n');
}

/** 질문 앞에 현재 정보를 붙인다. 정보가 없으면 질문 그대로. */
export function withEditorContext(question: string, c?: EditorContext | null): string {
  if (!c) return question;
  return `${formatEditorContext(c)}\n\n[질문]\n${question}`;
}

/** 대화 압축 때 기록에 남길 한 줄(선택한 글은 남기지 않는다) */
export function editorContextNote(c: EditorContext): string {
  const where = hasSelection(c) ? `${range(c.selection.start, c.selection.end)} 선택` : `${c.line}줄`;
  return `(질문할 때 보고 있던 파일: ${c.path} ${where})`;
}

export function summarizeEditorContext(c: EditorContext): EditorContextSummary {
  if (hasSelection(c)) {
    const { start, end } = c.selection;
    return { path: c.path, line: start, ...(end > start ? { endLine: end } : {}), selected: true };
  }
  return { path: c.path, line: c.line, selected: false };
}
