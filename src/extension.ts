import * as vscode from 'vscode';
import { createTokenSource } from './vsc/auth';
import { ChangeSet, SCHEME } from './vsc/changeSet';
import { ChatViewProvider } from './vsc/chatView';

export function activate(context: vscode.ExtensionContext) {
  const changes = new ChangeSet();
  // 출력 패널 → "정책 기반 코드 에이전트". 단계별 진행과 오류를 남긴다(토큰 값은 남기지 않는다).
  const log = vscode.window.createOutputChannel('정책 기반 코드 에이전트', { log: true });
  // 인증 방식(지금은 API 키). SSO로 바꿀 때는 src/vsc/auth/index.ts만 고친다.
  const tokens = createTokenSource(context, log);
  const provider = new ChatViewProvider(context, changes, log, tokens);

  context.subscriptions.push(
    log,
    changes,
    vscode.workspace.registerTextDocumentContentProvider(SCHEME, changes),
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewId, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('codeAgent.newChat', () => provider.newChat()),
    vscode.commands.registerCommand('codeAgent.attachSelection', () => provider.attachFromEditor()),
    ...tokens.register(),
  );

  // 통합 테스트에서 쓴다.
  return { provider, changes };
}

export function deactivate() {}
