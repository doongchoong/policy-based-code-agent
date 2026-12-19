// VS Code 쪽 인증. 어떤 방식으로 토큰을 얻을지는 createTokenSource 한 곳에서 정한다.
//
// SSO로 바꾸려면:
//   1. 이 폴더에 HostTokenSource를 구현한 파일을 하나 더 만든다(예: sso.ts).
//      vscode.authentication.getSession(제공자 ID, 범위)로 받으면 로그인 창·토큰 갱신·로그아웃을 VS Code가 맡는다.
//      조직 IdP용 인증 제공자가 따로 있으면 그 제공자 ID를 쓴다(README "인증 바꾸기" 참고).
//   2. createTokenSource가 그 구현을 돌려주게 한다.
// 나머지(채팅, 원격 설정, 스킬, MCP)는 TokenSource.get()으로만 토큰을 받으므로 고칠 것이 없다.
import type * as vscode from 'vscode';
import type { HostTokenSource } from '../../host/auth';
import { ApiKeyTokenSource } from './apiKey';

/** 호스트의 TokenSource(화면 버튼 포함)에 VS Code 명령까지 갖춘 것 */
export interface VscodeTokenSource extends HostTokenSource {
  /** 이 방식의 명령(토큰 넣기·지우기, 로그인·로그아웃 등)을 등록한다. */
  register(): vscode.Disposable[];
}

export function createTokenSource(context: vscode.ExtensionContext, log: vscode.LogOutputChannel): VscodeTokenSource {
  return new ApiKeyTokenSource(context, log);
}
