import * as path from 'node:path';
import * as vscode from 'vscode';
import { errorText } from '../../core/async';
import type { MessageRouter } from '../../core/messageRouter';
import { PathError, type PathGuard } from '../../core/pathGuard';
import type { ChatFeature } from './state';

/** 화면에서 복사할 수 있는 글의 최대 길이 */
const COPY_MAX = 1_000_000;

/** 답변 속 링크·파일 참조 열기와 복사(패널 밖 VS Code에서 하는 일) */
export class ExternalActions implements ChatFeature {
  constructor(
    private readonly log: vscode.LogOutputChannel,
    private readonly folder: () => vscode.WorkspaceFolder | undefined,
    private readonly guardFor: (folder: vscode.WorkspaceFolder) => PathGuard,
  ) {}

  register(router: MessageRouter): void {
    router
      .on('openLink', (m) => this.openLink(String(m.url ?? '')))
      .on('openFile', (m) => this.openFile(String(m.path ?? ''), typeof m.line === 'number' ? m.line : undefined))
      .on('copy', (m) => (typeof m.text === 'string' ? vscode.env.clipboard.writeText(m.text.slice(0, COPY_MAX)) : undefined));
  }

  /** 답변 속 링크. http/https/mailto만 연다(VS Code가 외부 사이트면 한 번 더 묻는다). */
  private async openLink(url: string): Promise<void> {
    if (!/^(https?:\/\/|mailto:)/i.test(url)) {
      this.log.warn(`열지 않은 링크: ${url.slice(0, 200)}`);
      return;
    }
    await vscode.env.openExternal(vscode.Uri.parse(url, true));
  }

  /**
   * 답변 속 파일 참조(`src/A.java:12`). 워크스페이스 안, 막힌 경로가 아닌 파일만 연다.
   * 경로 없이 파일 이름만 오면 워크스페이스에서 찾아 하나일 때 연다.
   */
  private async openFile(input: string, line?: number): Promise<void> {
    const folder = this.folder();
    if (!folder || !input) return;
    const guard = this.guardFor(folder);
    try {
      let target = guard.resolve(input);
      if (!target.exists && !input.includes('/')) {
        const found = await vscode.workspace.findFiles(
          new vscode.RelativePattern(folder, `**/${input}`),
          '**/{node_modules,.git,target,build,out,dist,bin}/**',
          2,
        );
        if (found.length === 1) target = guard.resolve(path.relative(folder.uri.fsPath, found[0].fsPath));
        else if (found.length > 1) {
          void vscode.window.showInformationMessage(`${input} 파일이 여러 개입니다. 경로를 포함해 물어보세요.`);
          return;
        }
      }
      if (!target.exists) {
        void vscode.window.showWarningMessage(`파일이 없습니다: ${input}`);
        return;
      }
      const pos = line && line > 0 ? new vscode.Position(line - 1, 0) : undefined;
      await vscode.window.showTextDocument(vscode.Uri.file(target.abs), {
        preview: true,
        selection: pos ? new vscode.Range(pos, pos) : undefined,
      });
    } catch (e) {
      if (e instanceof PathError) void vscode.window.showWarningMessage(e.message);
      else this.log.error(`파일 열기 실패 ${input}: ${errorText(e)}`);
    }
  }
}
