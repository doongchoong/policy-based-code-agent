// API 키 방식: 개발자가 명령(codeAgent.setToken)으로 넣은 토큰을 OS 키체인(SecretStorage)에 두고 쓴다.
import * as vscode from 'vscode';
import { withTimeout } from '../../core/async';
import type { Event } from '../../host/event';
import type { VscodeTokenSource } from './index';

export const TOKEN_KEY = 'codeAgent.token';
/** 키체인은 접근을 묻는 창이 뜨면 응답이 없을 수 있다. */
const READ_TIMEOUT_MS = 10_000;

export class ApiKeyTokenSource implements VscodeTokenSource {
  readonly name = 'API 토큰';
  readonly signInLabel = 'API 토큰 설정';
  readonly onDidChange: Event<void> = (listener) =>
    this.context.secrets.onDidChange((e) => {
      if (e.key === TOKEN_KEY) listener();
    });

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly log: vscode.LogOutputChannel,
  ) {}

  async get(signal?: AbortSignal): Promise<string | undefined> {
    const v = await withTimeout(
      this.context.secrets.get(TOKEN_KEY),
      READ_TIMEOUT_MS,
      'OS 키체인에서 API 토큰을 읽지 못했습니다(10초 안에 응답 없음). 키체인 접근을 묻는 창이 떠 있는지 확인하거나 VS Code를 다시 시작하세요.',
      signal,
    );
    return v || undefined;
  }

  // API 키는 사람이 바꿔야 하므로 refresh가 없다(401이면 바로 오류와 "API 토큰 설정" 버튼).

  async signIn(): Promise<void> {
    await vscode.commands.executeCommand('codeAgent.setToken');
  }

  register(): vscode.Disposable[] {
    return [
      // 인자로 토큰을 넘기면 입력창 없이 저장한다(통합 테스트·스크립트용).
      vscode.commands.registerCommand('codeAgent.setToken', async (given?: unknown) => {
        const value =
          typeof given === 'string'
            ? given
            : await vscode.window.showInputBox({
                title: 'API 토큰',
                prompt: 'LLM API에 보낼 토큰(Bearer)입니다. OS 키체인에 저장되고, LLM API와 같은 출처인 주소에만 보냅니다.',
                password: true,
                ignoreFocusOut: true,
              });
        if (value === undefined) return;
        await this.context.secrets.store(TOKEN_KEY, value.trim());
        this.log.info(value.trim() ? 'API 토큰을 저장했습니다.' : 'API 토큰을 빈 값으로 저장했습니다.');
        if (typeof given !== 'string') void vscode.window.showInformationMessage('토큰을 저장했습니다. 다음 질문부터 적용됩니다.');
      }),
      vscode.commands.registerCommand('codeAgent.clearToken', async () => {
        await this.context.secrets.delete(TOKEN_KEY);
        this.log.info('API 토큰을 삭제했습니다.');
        void vscode.window.showInformationMessage('토큰을 삭제했습니다.');
      }),
    ];
  }
}
