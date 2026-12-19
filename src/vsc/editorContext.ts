import * as vscode from 'vscode';
import type { EditorInfo } from '../host/ide';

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

/** 선택 → 줄 범위(1부터, 끝 포함). 줄 전체를 고르면 끝이 다음 줄 0번째 칸에 걸리는데, 그 줄은 넣지 않는다. */
export function selectionLines(sel: vscode.Selection): { start: number; end: number } {
  const end = sel.end.character === 0 && sel.end.line > sel.start.line ? sel.end.line : sel.end.line + 1;
  return { start: sel.start.line + 1, end };
}

/** 지금 보고 있는 파일 편집기 → 호스트가 아는 모양. 디스크 파일이 아니면 undefined */
export function currentEditorInfo(): EditorInfo | undefined {
  const editor = currentEditor();
  if (!editor) return undefined;
  const doc = editor.document;
  if (doc.uri.scheme !== 'file' || doc.isClosed) return undefined;
  const sel = editor.selection;
  return {
    abs: doc.uri.fsPath,
    languageId: doc.languageId,
    line: sel.active.line + 1,
    dirty: doc.isDirty,
    ...(sel.isEmpty ? {} : { selection: { ...selectionLines(sel), text: doc.getText(sel) } }),
    selections: editor.selections.filter((s) => !s.isEmpty).map(selectionLines),
  };
}
