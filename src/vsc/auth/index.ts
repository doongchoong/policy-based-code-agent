// VS Code 쪽 인증. 어떤 방식으로 토큰을 얻을지는 createTokenSource 한 곳에서 정한다.
//
// SSO로 바꾸려면:
//   1. 이 폴더에 HostTokenSource를 구현한 파일을 하나 더 만든다(예: sso.ts).
//      vscode.authentication.getSession(제공자 ID, 범위)로 받으면 로그인 창·토큰 갱신·로그아웃을 VS Code가 맡는다.
//      조직 IdP용 인증 제공자가 따로 있으면 그 제공자 ID를 쓴다(README "인증 바꾸기" 참고).
//   2. createTokenSource가 그 구현을 돌려주게 한다.
// 나머지(채팅, 원격 설정, 스킬, MCP)는 TokenSource.get()으로만 토큰을 받으므로 고칠 것이 없다.
import type * as vscode from 'vscode';
import type { TokenSource } from '../../core/auth';
import { ApiKeyTokenSource } from './apiKey';

/** 화면(오류 상자 버튼)과 명령까지 갖춘 TokenSource */
export interface HostTokenSource extends TokenSource {
  /** 서버가 인증을 거부했을 때 오류 상자에 보일 버튼 이름. 예: "API 토큰 설정", "다시 로그인" */
  readonly signInLabel: string;
  /** 그 버튼을 누르면: 토큰 입력 창, SSO 로그인 창 등 */
  signIn(): Promise<void>;
  /** 이 방식의 명령(토큰 넣기·지우기, 로그인·로그아웃 등)을 등록한다. */
  register(): vscode.Disposable[];
}

export function createTokenSource(context: vscode.ExtensionContext, log: vscode.LogOutputChannel): HostTokenSource {
  return new ApiKeyTokenSource(context, log);
}
