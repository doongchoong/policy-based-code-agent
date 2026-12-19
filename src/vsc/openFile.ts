// open_file의 VS Code 쪽: 경로를 검사하고 편집기에 연다. 툴 형식은 src/core/openFile.ts가 정한다.
import * as fs from 'node:fs';
import * as vscode from 'vscode';
import type { EditorOpener, OpenedFile } from '../core/openFile';
import type { PathGuard } from '../core/pathGuard';
import { looksBinary } from './tools';

export class VscodeEditorOpener implements EditorOpener {
  constructor(private readonly guard: PathGuard) {}

  async open(path: string, line: number | undefined): Promise<OpenedFile> {
    // 워크스페이스 밖·막힌 경로는 여기서 PathError로 거절된다.
    const r = this.guard.resolve(path);
    if (!r.exists) throw new Error(`파일이 없습니다: ${r.rel}`);
    if (fs.statSync(r.abs).isDirectory()) throw new Error(`디렉터리입니다: ${r.rel}`);
    if (looksBinary(r.abs)) throw new Error(`바이너리 파일이라 열지 않습니다: ${r.rel}`);
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(r.abs));
    const ln = line === undefined ? undefined : Math.min(Math.max(line, 1), doc.lineCount);
    const pos = new vscode.Position(ln === undefined ? 0 : ln - 1, 0);
    const range = new vscode.Range(pos, pos);
    // 채팅 입력창의 포커스는 그대로 두고 편집기만 보여 준다.
    const editor = await vscode.window.showTextDocument(doc, { preview: true, preserveFocus: true, selection: range });
    if (ln !== undefined) editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    return {
      path: r.rel,
      lineCount: doc.lineCount,
      ...(ln !== undefined ? { line: ln, text: doc.lineAt(ln - 1).text } : {}),
    };
  }
}
