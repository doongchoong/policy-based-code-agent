import type { MessageRouter } from '../../core/messageRouter';
import { Emitter, type Disposable } from '../event';
import type { Workbench } from '../ide';
import { RunConfirmPrompter, type RunAnswer, type RunRequest } from '../runConfirm';
import type { PanelPort } from './panelPort';
import type { ChatFeature } from './state';

/** 실행 확인: 패널에 묻고 답(실행·건너뛰기)을 툴에 돌려준다. 요청은 onDidRequest로도 알린다(통합 테스트용). */
export class RunConfirmView implements ChatFeature, Disposable {
  private readonly emitter = new Emitter<{ id: string } & RunRequest>();
  readonly onDidRequest = this.emitter.event;
  readonly prompter: RunConfirmPrompter;

  constructor(port: PanelPort, workbench: Workbench, timeoutSec: () => number) {
    this.prompter = new RunConfirmPrompter(
      {
        show: (id, req) => {
          port.post({ type: 'runConfirm', id, ...req });
          this.emitter.fire({ id, ...req });
        },
        resolved: (id, answer: RunAnswer) => port.post({ type: 'runConfirmResolved', id, answer }),
      },
      workbench,
      timeoutSec,
    );
  }

  register(router: MessageRouter): void {
    router.on('runConfirm', (m) => {
      if (m.answer === 'run' || m.answer === 'skip') this.answer(String(m.id), m.answer);
    });
  }

  answer(id: string, answer: 'run' | 'skip'): void {
    this.prompter.answer(id, answer);
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
