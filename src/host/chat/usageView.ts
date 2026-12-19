import type { PanelPort } from './panelPort';
import type { ChatState, Conversation } from './state';

/** 입력창 아래 "컨텍스트 N%". 크기와 한도는 대화의 UsageMeter가 갖고, 여기는 보여 주기만 한다. */
export class UsageView {
  constructor(
    private readonly port: PanelPort,
    private readonly state: ChatState,
  ) {}

  /** 크기를 모르면 보내지 않는다. 대화를 시작하기 전이면 저장해 둔 한도로 보인다. */
  post(convo: Conversation = this.state.convo): void {
    const view = convo.usage.view();
    if (view) this.port.post({ ...view });
  }
}
