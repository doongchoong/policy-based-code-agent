import * as vscode from 'vscode';
import type { MessageRouter } from '../../core/messageRouter';
import { CheckoutPrompter, type CheckoutAnswer } from '../checkout';
import type { PanelPort } from './panelPort';
import type { ChatFeature } from './state';

/** 체크아웃 요청: 패널에 묻고 답(계속·제안으로 받기)을 툴에 돌려준다. 요청은 onDidRequestCheckout으로도 알린다(통합 테스트용). */
export class CheckoutView implements ChatFeature, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<{ id: string; paths: string[] }>();
  readonly onDidRequest = this.emitter.event;
  readonly prompter: CheckoutPrompter;

  constructor(port: PanelPort, timeoutSec: () => number) {
    this.prompter = new CheckoutPrompter(
      {
        show: (id, paths, retry, watching) => {
          port.post({ type: 'checkout', id, paths, retry, watching });
          this.emitter.fire({ id, paths });
        },
        resolved: (id, answer: CheckoutAnswer) => port.post({ type: 'checkoutResolved', id, answer }),
      },
      timeoutSec,
    );
  }

  register(router: MessageRouter): void {
    router.on('checkout', (m) => {
      if (m.answer === 'continue' || m.answer === 'suggest') this.answer(String(m.id), m.answer);
    });
  }

  answer(id: string, answer: 'continue' | 'suggest'): void {
    this.prompter.answer(id, answer);
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
