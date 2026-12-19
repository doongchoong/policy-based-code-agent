// 질문에 붙인 파일(@첨부)과 현재 파일 정보를 질문 앞에 붙인다. IDE에 의존하지 않는다.

import type { EditorContext } from './editorContext';
import { numberLines } from './textEdit';

export const ATTACH_MAX_FILES = 10;

/** 붙일 것: 파일 전체, 또는 줄 범위(from–to, 1부터, 끝 포함) */
export interface AttachRef {
  /** 워크스페이스 기준 경로(화면이 보낸 값은 호스트가 경로 검사로 바꾼다) */
  path: string;
  from?: number;
  to?: number;
}

export interface Attachment {
  /** 워크스페이스 기준 경로 */
  path: string;
  /** 줄 범위로 붙였으면 실제로 붙인 범위(파일 끝에 맞춘 값) */
  from?: number;
  to?: number;
  /** 줄 번호를 붙인 내용(read_file과 같은 형식) */
  body: string;
  /** 길어서 앞부분만 넣었는지 */
  truncated: boolean;
}

/** 줄 번호 상한. 이보다 큰 값은 잘못 보낸 것으로 본다. */
const MAX_LINE = 10_000_000;
const isLine = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_LINE;

/**
 * 화면이 보낸 첨부 하나 → AttachRef. 경로 글이면 파일 전체, {path, from, to}면 줄 범위.
 * 모양이 틀리면(빈 경로, 줄 번호가 정수가 아님, from > to) undefined. 경로 검사는 하지 않는다.
 */
export function parseAttachRef(v: unknown): AttachRef | undefined {
  if (typeof v === 'string') return v ? { path: v } : undefined;
  if (!v || typeof v !== 'object') return undefined;
  const { path, from, to } = v as Record<string, unknown>;
  if (typeof path !== 'string' || !path) return undefined;
  if (from === undefined && to === undefined) return { path };
  if (!isLine(from) || !isLine(to) || from > to) return undefined;
  return { path, from, to };
}

/** 같은 첨부인지 가리는 키(같은 파일이라도 범위가 다르면 다른 첨부) */
export function attachKey(r: AttachRef): string {
  return r.from === undefined ? r.path : `${r.path}:${r.from}-${r.to}`;
}

/** 화면 말풍선에 보낼 값: 파일 전체는 경로 글, 줄 범위는 {path, from, to} */
export function attachForPanel(r: AttachRef): string | { path: string; from: number; to: number } {
  return r.from === undefined || r.to === undefined ? r.path : { path: r.path, from: r.from, to: r.to };
}

/**
 * 파일 내용 → 첨부. read_file과 같은 줄 번호 형식으로, maxChars를 넘으면 줄 단위로 앞부분만 넣는다.
 * range가 있으면 그 줄만 넣는다(파일이 그보다 짧으면 파일 끝까지).
 */
export function makeAttachment(path: string, text: string, maxChars: number, range?: { from: number; to: number }): Attachment {
  let numbered: string;
  let span: { from: number; to: number } | undefined;
  if (range) {
    const total = text === '' ? 0 : text.replace(/\r?\n$/, '').split(/\r?\n/).length;
    if (range.from > total) {
      return {
        path,
        ...range,
        body: `(지금 파일은 ${total}줄이라, 붙일 때 고른 ${range.from}–${range.to}줄이 없습니다. 파일이 바뀌었으면 read_file로 다시 읽으세요.)`,
        truncated: false,
      };
    }
    span = { from: range.from, to: Math.min(range.to, total) };
    numbered = numberLines(text, span.from, span.to - span.from + 1);
  } else {
    numbered = numberLines(text, 1, Number.MAX_SAFE_INTEGER);
  }
  if (numbered.length <= maxChars) return { path, ...span, body: numbered, truncated: false };
  const cut = numbered.lastIndexOf('\n', maxChars);
  const head = numbered.slice(0, cut > 0 ? cut : maxChars);
  const shown = head.split('\n').length;
  return {
    path,
    ...span,
    body: `${head}\n(${span ? '고른 부분이' : '파일이'} 길어 앞 ${shown}줄만 붙였습니다. 나머지는 read_file의 offset으로 읽으세요.)`,
    truncated: true,
  };
}

/** 첨부 이름: 파일 전체는 경로, 줄 범위는 경로:시작-끝 */
export function attachmentLabel(a: { path: string; from?: number; to?: number }): string {
  return a.from === undefined ? a.path : `${a.path}:${a.from}-${a.to}`;
}

/**
 * 현재 파일 정보의 선택이 첨부에 이미 들어 있으면 표시해, 선택한 글은 첨부로만 보낸다(같은 글을 두 번 보내지 않게).
 * 같은 파일 전체를 붙였거나, 선택을 감싸는 줄 범위를 붙였으면 들어 있는 것으로 본다. 첨부가 잘렸으면 표시하지 않는다.
 */
export function markAttachedSelection(ctx: EditorContext, attached: Attachment[]): EditorContext {
  const sel = ctx.selection;
  if (!sel) return ctx;
  const covered = attached.some(
    (a) => a.path === ctx.path && !a.truncated && (a.from === undefined || (a.to !== undefined && a.from <= sel.start && sel.end <= a.to)),
  );
  return covered ? { ...ctx, selection: { ...sel, attached: true } } : ctx;
}

/** 모델에게 보낼 "첨부 파일" 문단 */
export function formatAttachments(files: Attachment[]): string {
  const lines = ['[첨부 파일] 사용자가 질문에 직접 붙인 파일입니다. 줄 번호는 read_file과 같으니, 이미 붙은 내용은 다시 읽지 않아도 됩니다.'];
  for (const f of files) lines.push('', f.from === undefined ? `### ${f.path}` : `### ${f.path} (${f.from}–${f.to}줄만 붙임)`, f.body);
  return lines.join('\n');
}

/** 질문 앞에 문단들(현재 파일 정보, 첨부 파일)을 붙인다. 붙일 것이 없으면 질문 그대로. */
export function composeQuestion(question: string, parts: Array<string | undefined | null | false>): string {
  const blocks = parts.filter((p): p is string => typeof p === 'string' && p.length > 0);
  return blocks.length ? `${blocks.join('\n\n')}\n\n[질문]\n${question}` : question;
}

/** 대화 압축 때 기록에 남길 한 줄(파일 내용은 남기지 않는다). 이름은 attachmentLabel */
export function attachmentsNote(labels: string[]): string {
  return `(질문에 붙인 파일: ${labels.join(', ')})`;
}
