import type * as vscode from 'vscode';
import { cutAtTurn } from '../../core/agent';
import type { MessageRouter } from '../../core/messageRouter';
import { saveAfterApply, type EditMode } from '../../core/policy/edit';
import type { ChangeSet } from '../changeSet';
import type { Conversations } from './conversations';
import type { PanelPort } from './panelPort';
import type { RunLogView } from './runLogView';
import { statusMessage, type ChatFeature, type ChatState } from './state';

/**
 * "이 질문 전으로 되돌리기": turn번째 질문부터 에이전트가 바꾼 파일(이 창에서 한 질문만)과 대화를 되돌리고,
 * 그 질문을 입력창에 다시 넣는다(고쳐서 다시 보낼 수 있게). 실행 기록은 남긴다.
 */
export class RewindFlow implements ChatFeature {
  constructor(
    private readonly port: PanelPort,
    private readonly log: vscode.LogOutputChannel,
    private readonly state: ChatState,
    private readonly changes: ChangeSet,
    private readonly conversations: Conversations,
    private readonly runLog: RunLogView,
    private readonly mode: () => EditMode,
  ) {}

  register(router: MessageRouter): void {
    router.on('rewind', (m) => (typeof m.turn === 'number' && Number.isInteger(m.turn) && m.turn >= 0 ? this.rewind(m.turn) : undefined));
  }

  private async rewind(turn: number): Promise<void> {
    if (this.state.turn.busy) {
      this.port.notice('답변 중에는 되돌릴 수 없습니다. 멈춘 뒤 다시 누르세요.');
      return;
    }
    const convo = this.state.convo;
    if (!convo.transcript.items.some((m) => m.type === 'user' && m.turn === turn)) {
      this.port.notice('그 질문을 찾지 못해 되돌리지 않았습니다.');
      return;
    }
    const files = await this.changes.rewind(convo.id, turn, { save: saveAfterApply(this.mode()) });
    if (this.state.session) this.state.session.agent.rewindTo(turn);
    else if (convo.restored) convo.restored = { ...convo.restored, history: cutAtTurn(convo.restored.history, turn) };
    // 줄어든 크기는 다음 요청에서 서버가 알려 준다. 그때까지 패널에는 보이지 않는다.
    convo.usage.rewound();
    const asked = convo.transcript.cutAtTurn(turn);
    const question = typeof asked?.text === 'string' ? asked.text : '';
    this.log.info(`되돌리기: ${turn + 1}번째 질문부터. 파일 ${files.reverted.length}개 되돌림, ${files.skipped.length}개 건너뜀`);

    // 화면을 남은 대화로 다시 그린다.
    this.port.post({ type: 'cleared' });
    const empty = !convo.transcript.items.some((m) => m.type === 'user');
    if (empty) {
      // 질문이 하나도 안 남으면 새 대화와 같다. 저장본은 지우고, 실행 기록은 메모리에 두었다가 다음 질문 때 다시 쓴다.
      this.runLog.of(convo);
      convo.title = '';
      this.conversations.dropSaved(convo);
    }
    this.conversations.postSession();
    this.conversations.postTranscript(false, convo);
    if (this.state.session) this.port.post(statusMessage(this.state.session));
    const parts = [`${turn + 1}번째 질문 전으로 되돌렸습니다. 질문은 입력창에 다시 넣었습니다.`];
    if (files.reverted.length) parts.push(`되돌린 파일 ${files.reverted.length}개: ${files.reverted.join(', ')}`);
    if (files.skipped.length) parts.push(`되돌리지 않은 파일:\n${files.skipped.join('\n')}`);
    if (!files.reverted.length && !files.skipped.length) parts.push('되돌릴 파일 수정은 없었습니다(이 창에서 한 질문의 수정만 되돌릴 수 있습니다).');
    this.port.notice(parts.join('\n'));
    this.port.postRaw({ type: 'restoreInput', text: question });
    if (!empty) this.conversations.save(convo, this.state.session);
  }
}
