import * as vscode from 'vscode';
import type { Transcript } from '../../core/sessions';

export type PanelMsg = Record<string, unknown>;

/**
 * 패널로 보내는 길. post는 지금 대화 기록(transcript)에도 남기고(다시 열 때 그린다), postRaw는 화면으로만 보낸다.
 * 보낸 메시지는 onDidPost로도 알린다(통합 테스트용).
 */
export class PanelPort implements vscode.Disposable {
  private view?: vscode.WebviewView;
  private readonly emitter = new vscode.EventEmitter<PanelMsg>();
  readonly onDidPost = this.emitter.event;

  constructor(private readonly transcript: () => Transcript) {}

  attach(view: vscode.WebviewView): void {
    this.view = view;
    view.onDidDispose(() => {
      this.view = undefined;
    });
  }

  post(msg: PanelMsg): void {
    this.transcript().record(msg);
    this.postRaw(msg);
  }

  /** 대화 기록(transcript)에 남기지 않고 화면으로만 보낸다. */
  postRaw(msg: PanelMsg): void {
    this.emitter.fire(msg);
    void this.view?.webview.postMessage(msg);
  }

  notice(text: string): void {
    this.post({ type: 'notice', text });
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

/** 화면은 media/chat.js가 #app 안에 만든다. 이클립스도 같은 껍데기에 같은 파일을 싣는다. */
export function panelHtml(webview: vscode.Webview, media: vscode.Uri): string {
  const nonce = [...Array(32)].map(() => Math.floor(Math.random() * 36).toString(36)).join('');
  const uri = (f: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, f));
  return `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${uri('chat.css')}">
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${uri('markdown.js')}"></script>
<script nonce="${nonce}" src="${uri('highlight.js')}"></script>
<script nonce="${nonce}" src="${uri('chat.js')}"></script>
</body>
</html>`;
}
