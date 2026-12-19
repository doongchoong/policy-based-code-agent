import * as vscode from 'vscode';
import { errorText } from '../../core/async';
import { summarizeEditorContext, type EditorContext } from '../../core/editorContext';
import { PathGuard } from '../../core/pathGuard';
import { localSettings } from '../config';
import { currentEditor, readEditorContext } from '../editorContext';
import type { PanelPort } from './panelPort';
import type { ChatState } from './state';

/**
 * "현재 파일" 칩과 경로 검사기. 지금 보고 있는 파일(경로·커서·선택)을 읽어 화면에 보이고 질문에 붙인다.
 * 워크스페이스 밖·막힌 경로·파일이 아닌 편집기는 이름도 보내지 않는다.
 */
export class ContextChip implements vscode.Disposable {
  /** 커서 이동이 잦아 잠깐 모았다가 보낸다 */
  private timer?: ReturnType<typeof setTimeout>;
  private last = '';
  private localGuard?: { key: string; guard: PathGuard };

  constructor(
    private readonly port: PanelPort,
    private readonly log: vscode.LogOutputChannel,
    private readonly state: ChatState,
  ) {}

  /** 칩을 다시 볼 때(편집기·선택·탭이 바뀜) */
  watch(): vscode.Disposable[] {
    const refresh = () => this.schedule();
    return [
      vscode.window.onDidChangeActiveTextEditor(refresh),
      vscode.window.onDidChangeTextEditorSelection(refresh),
      vscode.window.tabGroups.onDidChangeTabs(refresh),
    ];
  }

  /** 지금 대화의 작업 폴더(대화 전이면 첫 워크스페이스 폴더) */
  folder(): vscode.WorkspaceFolder | undefined {
    return this.state.session?.folder ?? vscode.workspace.workspaceFolders?.[0];
  }

  /** 경로 검사기. 대화 중이면 그 세션 것(원격 설정 반영), 아니면 로컬 설정으로 만든다. */
  guardFor(folder: vscode.WorkspaceFolder): PathGuard {
    if (this.state.session) return this.state.session.guard;
    const blocked = localSettings().blockedPaths;
    const key = `${folder.uri.fsPath}\n${JSON.stringify(blocked)}`;
    if (this.localGuard?.key !== key) this.localGuard = { key, guard: new PathGuard(folder.uri.fsPath, blocked) };
    return this.localGuard.guard;
  }

  /** 지금 보고 있는 파일. 워크스페이스 밖·막힌 경로·파일이 아닌 편집기면 null */
  read(): EditorContext | null {
    const folder = this.folder();
    if (!folder) return null;
    try {
      return readEditorContext(currentEditor(), this.guardFor(folder));
    } catch (e) {
      this.log.warn(`현재 파일 정보를 읽지 못함: ${errorText(e)}`);
      return null;
    }
  }

  schedule(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.post(), 150);
  }

  /** 화면의 "현재 파일" 칩. 바뀐 것이 없으면 보내지 않는다. */
  post(force = false): void {
    const ctx = this.read();
    const file = ctx ? summarizeEditorContext(ctx) : null;
    const key = JSON.stringify(file);
    if (!force && key === this.last) return;
    this.last = key;
    this.port.post({ type: 'context', file });
  }

  dispose(): void {
    clearTimeout(this.timer);
  }
}
