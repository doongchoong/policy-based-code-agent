import * as vscode from 'vscode';
import type { ChatHost } from '../host/chatHost';
import { panelHtml } from './webview';

/**
 * 사이드바 채팅 패널(웹뷰). 에이전트는 확장(Extension Host) 안의 ChatHost가 돌리고,
 * 여기는 웹뷰를 만들어 ChatHost에 붙이기만 한다.
 */
export class ChatViewProvider implements vscode.WebviewViewProvider {
  static readonly viewId = 'codeAgent.chat';

  constructor(
    private readonly context: vscode.ExtensionContext,
    readonly host: ChatHost,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    const sink = (m: Record<string, unknown>) => void view.webview.postMessage(m);
    this.host.connect(sink);
    view.onDidDispose(() => this.host.disconnect(sink));
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = panelHtml(view.webview, media);
    view.webview.onDidReceiveMessage((m) => void this.host.onMessage(m));
  }
}
