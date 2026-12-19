import * as vscode from 'vscode';
import { PANEL_SCRIPTS } from '../host/chat/panelPort';

/** 화면은 media/chat.js가 #app 안에 만든다. 이클립스도 같은 껍데기에 같은 파일을 싣는다(scripts/eclipse-media.mjs). */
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
