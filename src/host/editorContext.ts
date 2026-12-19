import type { EditorContext } from '../core/editorContext';
import { PathError, type PathGuard } from '../core/pathGuard';
import type { EditorInfo } from './ide';

/**
 * 편집기 → 현재 정보. 워크스페이스 밖이거나 막힌 경로면 null(이름도 보내지 않는다).
 * 선택한 글은 코어(formatEditorContext)가 50줄·4000자로 자른다.
 */
export function readEditorContext(editor: EditorInfo | undefined, guard: PathGuard): EditorContext | null {
  if (!editor) return null;
  let rel: string;
  try {
    const r = guard.resolve(editor.abs);
    if (!r.exists || r.rel === '.') return null;
    rel = r.rel;
  } catch (e) {
    if (e instanceof PathError) return null;
    throw e;
  }
  const ctx: EditorContext = {
    path: rel,
    language: editor.languageId,
    line: editor.line,
    ...(editor.dirty ? { dirty: true } : {}),
  };
  if (editor.selection) ctx.selection = { start: editor.selection.start, end: editor.selection.end, text: editor.selection.text };
  return ctx;
}

/** 이미 만든 현재 정보를 다른 경로 검사(원격 설정의 blockedPaths 반영)로 다시 확인한다. */
export function recheckEditorContext(ctx: EditorContext | null, guard: PathGuard): EditorContext | null {
  if (!ctx) return null;
  try {
    guard.resolve(ctx.path);
    return ctx;
  } catch (e) {
    if (e instanceof PathError) return null;
    throw e;
  }
}
