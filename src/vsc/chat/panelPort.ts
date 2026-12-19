import * as vscode from 'vscode';
import type { Transcript } from '../../core/sessions';

export type PanelMsg = Record<string, unknown>;

/**
 * 패널로 보내는 길. post는 지금 대화 기록(transcript)에도 남기고(다시 열 때 그린다), postRaw는 화면으로만 보낸다.
 * 보낸 메시지는 onDidPost로도 알린다(통합 테스트용).
 */
export class PanelPort implements vscode.Disposable {
  private view?: vscode.WebviewView;
  /** 화면 스크립트가 실려 ready를 보냈는지. 그 전에 보낸 메시지는 화면이 받지 못한다. */
  private ready = false;
  /** 화면이 준비되면 보낼 메시지(편집기에서 붙인 첨부처럼 패널을 처음 여는 동안 생긴 것) */
  private queued: PanelMsg[] = [];
  private readonly emitter = new vscode.EventEmitter<PanelMsg>();
  readonly onDidPost = this.emitter.event;

  constructor(private readonly transcript: () => Transcript) {}

  attach(view: vscode.WebviewView): void {
    this.view = view;
    this.ready = false;
    view.onDidDispose(() => {
      if (this.view === view) {
        this.view = undefined;
        this.ready = false;
      }
    });
  }

  /** 화면이 ready를 보내 지금 상태를 다 그린 뒤 부른다. 기다리던 메시지를 보낸다. */
  markReady(): void {
    this.ready = true;
    const queued = this.queued;
    this.queued = [];
    for (const m of queued) this.postRaw(m);
  }

  /** 화면이 준비됐으면 바로, 아니면 준비된 뒤에 보낸다(대화 기록에는 남기지 않는다). */
  postWhenReady(msg: PanelMsg): void {
    if (this.ready && this.view) this.postRaw(msg);
    else this.queued.push(msg);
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

/**
 * 패널 스크립트와 싣는 순서(앞의 것을 뒤의 것이 쓴다). 이클립스 껍데기·미리보기·규격 문서도 이 순서를 따른다(시험으로 맞춘다).
 * highlight.js만 빠져도 된다(코드를 칠하지 않을 뿐).
 */
export const PANEL_SCRIPTS = ['markdown.js', 'highlight.js', 'panel-kit.js', 'diff-view.js', 'run-log.js', 'chat.js'] as const;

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
${PANEL_SCRIPTS.map((f) => `<script nonce="${nonce}" src="${uri(f)}"></script>`).join('\n')}
</body>
</html>`;
}
