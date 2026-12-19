import * as vscode from 'vscode';
import { ChangeSet } from './host/changeSet';
import { ChatHost } from './host/chatHost';
import { createTokenSource } from './vsc/auth';
import { ChatViewProvider } from './vsc/chatView';
import { createVscodeIde, registerChangeContent } from './vsc/ide';

export function activate(context: vscode.ExtensionContext) {
  // 출력 패널 → "정책 기반 코드 에이전트". 단계별 진행과 오류를 남긴다(토큰 값은 남기지 않는다).
  const log = vscode.window.createOutputChannel('정책 기반 코드 에이전트', { log: true });
  // 인증 방식(지금은 API 키). SSO로 바꿀 때는 src/vsc/auth/index.ts만 고친다.
  const tokens = createTokenSource(context, log);
  const subs: vscode.Disposable[] = [];
  // 채팅 호스트는 IDE를 모른다. VS Code 기능은 ide가 채운다(이클립스는 사이드카가 같은 호스트를 돌린다).
  const ide = createVscodeIde(context, log, tokens, subs);
  const changes = new ChangeSet(ide.docs, ide.workbench);
  const host = new ChatHost(ide, changes);
  const provider = new ChatViewProvider(context, host);

  context.subscriptions.push(
    log,
    ...subs,
    changes,
    host,
    ...registerChangeContent(changes),
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewId, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('codeAgent.newChat', () => host.newChat()),
    vscode.commands.registerCommand('codeAgent.attachSelection', () => host.attachFromEditor()),
    ...tokens.register(),
  );

  // 통합 테스트에서 쓴다.
  return { provider: host, changes };
}

export function deactivate() {}
