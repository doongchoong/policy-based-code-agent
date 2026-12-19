// 패널(화면)에서 온 메시지를 이름별 처리 함수로 보낸다. 기능마다 자기 메시지만 등록한다.
// 모르는 메시지·모양이 틀린 메시지는 버린다(화면은 신뢰하지 않는 입력으로 본다). IDE에 의존하지 않는다.

export type PanelMessage = { type: string; [k: string]: unknown };
export type MessageHandler = (m: PanelMessage) => unknown;

export class MessageRouter {
  private readonly handlers = new Map<string, MessageHandler>();

  /** type 메시지를 처리할 함수를 등록한다. 같은 이름을 두 번 등록하면 기능이 겹친 것이라 오류. */
  on(type: string, handler: MessageHandler): this {
    if (this.handlers.has(type)) throw new Error(`메시지 처리가 겹칩니다: ${type}`);
    this.handlers.set(type, handler);
    return this;
  }

  /** 등록된 메시지 이름(테스트·문서 확인용) */
  types(): string[] {
    return [...this.handlers.keys()];
  }

  async dispatch(m: unknown): Promise<void> {
    if (!m || typeof m !== 'object' || typeof (m as PanelMessage).type !== 'string') return;
    const handler = this.handlers.get((m as PanelMessage).type);
    if (handler) await handler(m as PanelMessage);
  }
}
