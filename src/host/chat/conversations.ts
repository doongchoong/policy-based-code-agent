import * as path from 'node:path';
import { errorText } from '../../core/async';
import type { MessageRouter } from '../../core/messageRouter';
import { isSessionId, SessionStore, type KeepPolicy } from '../../core/sessions';
import type { ChangeSet } from '../changeSet';
import type { LocalConfig } from '../config';
import type { Log } from '../ide';
import type { PanelPort } from './panelPort';
import { newConversation, restoredConversation, type ChatFeature, type ChatState, type Conversation, type Session } from './state';

/** 대화 저장·목록·열기·지우기. 저장소는 워크스페이스 저장 폴더 아래 sessions/ */
export class Conversations implements ChatFeature {
  private storeCache?: SessionStore | null;

  constructor(
    private readonly port: PanelPort,
    private readonly log: Log,
    private readonly config: LocalConfig,
    private readonly state: ChatState,
    private readonly changes: ChangeSet,
    private readonly storageDir: string | undefined,
    /** 화면의 대화를 바꾼다(ChatViewProvider.switchTo) */
    private readonly switchTo: (convo: Conversation) => void,
  ) {}

  register(router: MessageRouter): void {
    router
      .on('listSessions', () => this.postList())
      .on('openSession', (m) => (isSessionId(m.id) ? this.open(m.id) : undefined))
      .on('deleteSession', (m) => (isSessionId(m.id) ? this.delete(m.id) : undefined));
  }

  /** 대화 저장소. 워크스페이스가 없으면(저장 폴더가 없으면) null */
  get store(): SessionStore | null {
    if (this.storeCache === undefined) {
      this.storeCache = this.storageDir ? new SessionStore(path.join(this.storageDir, 'sessions')) : null;
    }
    return this.storeCache;
  }

  private keepPolicy(): KeepPolicy {
    return this.state.session?.config.keep ?? this.config.keepPolicy();
  }

  /** 패널 위쪽의 대화 제목 */
  postSession(): void {
    this.port.post({ type: 'session', id: this.state.convo.id, title: this.state.convo.title });
  }

  /** 지금 대화의 말풍선을 다시 그린다(past: 다시 연 대화라 지난 기록으로 보인다). */
  postTranscript(past: boolean, convo: Conversation = this.state.convo): void {
    if (convo.transcript.length) this.port.post({ type: 'sessionOpened', id: convo.id, title: convo.title, transcript: convo.transcript.items, past });
  }

  /** 질문이 끝날 때마다 저장한다. 모델에 보낸 질문이 없으면(설정 오류 등) 저장하지 않는다. */
  save(convo: Conversation, session: Session | undefined): void {
    const store = this.store;
    if (!store) return;
    const policy = session?.config.keep ?? this.config.keepPolicy();
    try {
      const history = session ? session.agent.history() : (convo.restored?.history ?? []);
      let saved = false;
      if (policy.maxCount > 0 && history.some((m) => m.role === 'user')) {
        store.save({
          version: 1,
          id: convo.id,
          title: convo.title,
          createdAt: convo.createdAt,
          updatedAt: Date.now(),
          turns: convo.turns,
          history,
          summarized: session ? session.agent.hasSummaries : convo.restored?.summarized === true,
          ...convo.usage.toSaved(),
          ...(convo.profile !== undefined ? { profile: convo.profile } : {}),
          transcript: convo.transcript.items,
        });
        saved = true;
      }
      // 실행 기록은 대화를 저장할 때만 쓴다(보관 기준 0이면 쓰지 않음).
      if (saved && convo.log && convo.logSaved < convo.log.events.length) {
        store.appendLog(convo.id, convo.log.events.slice(convo.logSaved));
        convo.logSaved = convo.log.events.length;
      }
      const removed = store.prune(policy, Date.now(), convo.id);
      if (removed.length) this.log.info(`보관 기준(${policy.maxCount}개, ${policy.maxDays}일)을 넘은 대화 ${removed.length}개를 지움`);
    } catch (e) {
      this.log.error(`대화 저장 실패: ${errorText(e)}`);
    }
  }

  /** 저장본을 지운다(되돌리기로 질문이 하나도 안 남았을 때). 실행 기록은 메모리에 남겨 다음 질문 때 다시 쓴다. */
  dropSaved(convo: Conversation): void {
    try {
      this.store?.delete(convo.id);
      convo.logSaved = 0;
    } catch (e) {
      this.log.warn(`저장해 둔 대화를 지우지 못함: ${errorText(e)}`);
    }
  }

  private postList(): void {
    const store = this.store;
    let items: unknown[] = [];
    if (store) {
      try {
        store.prune(this.keepPolicy(), Date.now(), this.state.convo.id);
        items = store.list();
      } catch (e) {
        this.log.error(`대화 목록을 읽지 못함: ${errorText(e)}`);
      }
    }
    const keep = this.keepPolicy();
    this.port.post({ type: 'sessionList', items, current: this.state.convo.id, enabled: !!store && keep.maxCount > 0, keep });
  }

  /** 저장해 둔 대화를 연다. 답변 중이면 멈추고 끝나기를 기다린다(화면이 먼저 확인을 받는다). */
  private async open(id: string): Promise<void> {
    if (id === this.state.convo.id) return;
    const r = this.store?.load(id);
    if (!r) {
      this.port.notice('그 대화를 찾지 못했습니다. 보관 기간이 지나 지워졌을 수 있습니다.');
      this.postList();
      return;
    }
    await this.state.turn.stop();
    this.log.info(`대화 열기: ${r.title} (${r.turns}턴)`);
    this.switchTo(restoredConversation(r));
  }

  /** 저장해 둔 대화를 지운다(되돌릴 수 없음). 지금 대화면 새 대화로 바꾼다. */
  private async delete(id: string): Promise<void> {
    const store = this.store;
    if (!store) return;
    const current = id === this.state.convo.id;
    if (current) await this.state.turn.stop();
    this.changes.dropCheckpoints(id);
    try {
      store.delete(id);
      this.log.info(`대화 삭제: ${id}`);
    } catch (e) {
      this.log.error(`대화 삭제 실패: ${errorText(e)}`);
    }
    if (current) this.switchTo(newConversation());
    this.postList();
  }
}
