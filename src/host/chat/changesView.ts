import type { MessageRouter, PanelMessage } from '../../core/messageRouter';
import { saveAfterApply, type EditMode } from '../../core/policy/edit';
import type { ChangeSet } from '../changeSet';
import type { Disposable } from '../event';
import type { Workbench } from '../ide';
import type { PanelPort } from './panelPort';
import type { ChatFeature } from './state';

/** 패널의 변경 세트 목록: 비교·열기·적용·버리기. 목록은 변경 세트가 바뀔 때마다 다시 보낸다. */
export class ChangesView implements ChatFeature {
  constructor(
    private readonly port: PanelPort,
    private readonly changes: ChangeSet,
    private readonly workbench: Workbench,
    private readonly mode: () => EditMode,
  ) {}

  register(router: MessageRouter): void {
    const relOf = (m: PanelMessage) => (typeof m.rel === 'string' ? m.rel : '');
    router
      .on('diff', async (m) => {
        const rel = relOf(m);
        if (!(await this.changes.showDiff(rel))) {
          this.port.notice(`${rel}은(는) 변경 세트에 없습니다. 이미 버렸거나 대화를 새로 시작했습니다.`);
        }
      })
      .on('open', async (m) => {
        const target = this.changes.openTarget(relOf(m));
        if (target) await this.workbench.open(target, { preview: false });
      })
      .on('apply', async (m) => {
        this.port.notice(await this.changes.apply(relOf(m), { save: saveAfterApply(this.mode()) }));
      })
      .on('applyAll', async () => {
        // 삭제·이름 바꾸기 제안은 하나씩 확인하고 적용하도록 모두 적용에서 뺀다.
        const save = saveAfterApply(this.mode());
        for (const c of this.changes.pendingEdits()) {
          this.port.notice(await this.changes.apply(c.rel, { save }));
        }
      })
      .on('discard', (m) => this.changes.discard(relOf(m)));
  }

  watch(): Disposable {
    return this.changes.onDidUpdate(() => this.post());
  }

  post(): void {
    this.port.post({ type: 'changes', items: this.changes.list() });
  }
}
