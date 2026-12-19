import * as vscode from 'vscode';
import type { EditorContext } from '../core/editorContext';
import { PathError, type PathGuard } from '../core/pathGuard';

/**
 * 사용자가 지금 보고 있는 파일 편집기. 채팅 패널에 포커스가 있어도 마지막 편집기를 가리킨다.
 * 출력 창처럼 파일이 아닌 편집기에 포커스가 있으면 활성 탭의 파일 편집기를 쓴다.
 */
export function currentEditor(): vscode.TextEditor | undefined {
  const active = vscode.window.activeTextEditor;
  if (active && active.document.uri.scheme === 'file') return active;
  const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
  if (tab?.input instanceof vscode.TabInputText && tab.input.uri.scheme === 'file') {
    const uri = tab.input.uri.toString();
    return vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === uri);
  }
  return undefined;
}

/**
 * 편집기 → 현재 정보. 디스크 파일이 아니거나, 워크스페이스 밖이거나, 막힌 경로면 null(이름도 보내지 않는다).
 * 선택한 글은 코어(formatEditorContext)가 50줄·4000자로 자른다.
 */
export function readEditorContext(editor: vscode.TextEditor | undefined, guard: PathGuard): EditorContext | null {
  if (!editor) return null;
  const doc = editor.document;
  if (doc.uri.scheme !== 'file' || doc.isClosed) return null;
  let rel: string;
  try {
    const r = guard.resolve(doc.uri.fsPath);
    if (!r.exists || r.rel === '.') return null;
    rel = r.rel;
  } catch (e) {
    if (e instanceof PathError) return null;
    throw e;
  }
  const sel = editor.selection;
  const ctx: EditorContext = {
    path: rel,
    language: doc.languageId,
    line: sel.active.line + 1,
    ...(doc.isDirty ? { dirty: true } : {}),
  };
  if (!sel.isEmpty) ctx.selection = { ...selectionLines(sel), text: doc.getText(sel) };
  return ctx;
}

/** 선택 → 줄 범위(1부터, 끝 포함). 줄 전체를 고르면 끝이 다음 줄 0번째 칸에 걸리는데, 그 줄은 넣지 않는다. */
export function selectionLines(sel: vscode.Selection): { start: number; end: number } {
  const end = sel.end.character === 0 && sel.end.line > sel.start.line ? sel.end.line : sel.end.line + 1;
  return { start: sel.start.line + 1, end };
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
