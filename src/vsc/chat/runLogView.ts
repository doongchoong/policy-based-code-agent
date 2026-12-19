import type * as vscode from 'vscode';
import { errorText } from '../../core/async';
import type { MessageRouter } from '../../core/messageRouter';
import { rebuildRequest, RunLog, toListEvent, type RunEvent } from '../../core/runlog';
import type { PanelPort } from './panelPort';
import type { ChatFeature, ChatState, Conversation } from './state';

/** 실행 기록 탭. 화면이 보고 있는 동안만 새 기록을 바로 보낸다. */
export class RunLogView implements ChatFeature {
  /** 화면이 실행 기록을 보고 있는지 */
  private open = false;

  constructor(
    private readonly port: PanelPort,
    private readonly log: vscode.LogOutputChannel,
    private readonly state: ChatState,
    /** 저장해 둔 실행 기록 읽기(다시 연 대화) */
    private readonly readSaved: (id: string) => RunEvent[],
  ) {}

  register(router: MessageRouter): void {
    router
      .on('runLog', () => {
        this.open = true;
        this.postList();
      })
      .on('runLogClose', () => {
        this.open = false;
      })
      .on('runLogRequest', (m) => {
        if (typeof m.n === 'number' && m.id === this.state.convo.id) this.postRequest(m.n);
      });
  }

  /** 화면을 새로 만들면 실행 기록은 닫힌 채로 시작한다. */
  reset(): void {
    this.open = false;
  }

  /** 대화를 바꿨을 때 보고 있었으면 새 대화의 기록을 보낸다. */
  switched(): void {
    if (this.open) this.postList();
  }

  /** 대화의 실행 기록. 다시 연 대화면 저장해 둔 기록을 처음 쓸 때 읽는다. */
  of(convo: Conversation): RunLog {
    if (!convo.log) {
      let events: RunEvent[] = [];
      if (convo.restored) {
        try {
          events = this.readSaved(convo.id);
        } catch (e) {
          this.log.warn(`실행 기록을 읽지 못함: ${errorText(e)}`);
        }
      }
      convo.log = new RunLog(events);
      convo.logSaved = events.length;
      convo.log.onEvent = (e) => {
        if (this.open && this.state.convo === convo) this.port.postRaw({ type: 'runEvent', id: convo.id, event: toListEvent(e) });
      };
    }
    return convo.log;
  }

  private postList(): void {
    const convo = this.state.convo;
    const log = this.of(convo);
    this.port.postRaw({ type: 'runLog', id: convo.id, title: convo.title, events: log.events.map(toListEvent) });
  }

  /** 실행 기록에서 n번 요청에 실제로 보낸 프롬프트를 다시 만들어 보낸다. */
  private postRequest(n: number): void {
    const convo = this.state.convo;
    const r = rebuildRequest(this.of(convo).events, n);
    this.port.postRaw({ type: 'runLogRequest', id: convo.id, n, ...(r ?? { missing: true }) });
  }
}
