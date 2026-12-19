// 인증. 서버에 보낼 토큰을 어디서 얻는지는 이 인터페이스 뒤로 숨긴다. IDE에 의존하지 않는다.
//
// 지금은 개발자가 넣은 API 키를 쓴다(VS Code: src/vsc/auth/apiKey.ts). SSO로 바꿀 때는 TokenSource를
// 하나 더 만들어(로그인 창, 토큰 갱신) 호스트의 createTokenSource가 그것을 돌려주게 하면 된다.
// 에이전트·설정·스킬·MCP 코드는 토큰을 직접 들고 있지 않고 요청할 때마다 get()으로 받으므로 고칠 것이 없다.

/** 서버에 보낼 토큰을 주는 곳 */
export interface TokenSource {
  /** 오류 안내에 쓸 이름. 예: "API 토큰", "SSO 로그인" */
  readonly name: string;
  /**
   * 지금 쓸 토큰. 없으면 undefined(토큰 없이 보낸다). 만료가 있는 방식이면 여기서 갱신해 돌려준다.
   * 요청마다 부르므로 오래 걸리면 안 된다(캐시해 두고 만료가 가까울 때만 갱신).
   */
  get(signal?: AbortSignal): Promise<string | undefined>;
  /**
   * 서버가 401(인증 실패)을 주었을 때 부른다. 새 토큰을 얻었으면 true를 돌려주고, 부른 쪽은 한 번만 다시 시도한다.
   * 없거나 false면 다시 시도하지 않고 오류를 보여 준다(API 키는 사람이 바꿔야 하므로 없음).
   */
  refresh?(signal?: AbortSignal): Promise<boolean>;
}

/** 토큰 값 또는 요청할 때 토큰을 주는 함수. 함수면 요청마다 불러 만료된 토큰을 보내지 않게 한다. */
export type TokenInput = string | (() => Promise<string | undefined>) | undefined;

export async function resolveToken(t: TokenInput): Promise<string | undefined> {
  return typeof t === 'function' ? t() : t;
}

/** 토큰이 없는 곳(로컬 개발, 인증 없는 서버) */
export const NO_TOKEN: TokenSource = { name: '토큰', get: async () => undefined };
