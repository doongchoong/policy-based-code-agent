import type { TokenSource } from '../core/auth';

/** 화면(오류 상자 버튼)까지 갖춘 TokenSource. 토큰을 어디서 얻는지는 IDE가 정한다(VS Code: src/vsc/auth). */
export interface HostTokenSource extends TokenSource {
  /** 서버가 인증을 거부했을 때 오류 상자에 보일 버튼 이름. 예: "API 토큰 설정", "다시 로그인" */
  readonly signInLabel: string;
  /** 그 버튼을 누르면: 토큰 입력 창, SSO 로그인 창 등 */
  signIn(): Promise<void>;
}
