import { MessageRouter } from '../core/messageRouter';
import type { ChangeSet } from './changeSet';
import { ChangesView } from './chat/changesView';
import { CheckoutView } from './chat/checkoutView';
import { ContextChip } from './chat/contextChip';
import { Conversations } from './chat/conversations';
import { EditModeView } from './chat/editModeView';
import { ExternalActions } from './chat/externalActions';
import { FileAttach } from './chat/fileAttach';
import { PanelPort, type PanelMsg, type PanelSink } from './chat/panelPort';
import { PanelSettings } from './chat/panelSettings';
import { ProfileView } from './chat/profileView';
import { RewindFlow } from './chat/rewindFlow';
import { RunConfirmView } from './chat/runConfirmView';
import { RunLogView } from './chat/runLogView';
import { SessionFactory } from './chat/sessionFactory';
import { ChatState, newConversation, type ChatFeature, type Conversation } from './chat/state';
import { TurnRunner } from './chat/turnRunner';
import { UsageView } from './chat/usageView';
import { LocalConfig } from './config';
import type { Disposable, Event } from './event';
import type { Folder, Ide } from './ide';

/**
 * 채팅 호스트: 패널 메시지를 받아 대화·툴·변경 세트를 돌린다. IDE는 Ide 인터페이스로만 안다
 * (VS Code는 같은 프로세스에서, 이클립스는 Node 사이드카에서 같은 것을 돌린다).
 *
 * 여기는 조립만 한다: 기능(chat/*)을 만들어 서로 이어 주고, 각 기능이 맡은 패널 메시지를 등록하고,
 * 화면을 새로 그릴 때·대화를 바꿀 때의 순서를 정한다. 상태는 ChatState가, 판단은 core/policy가 갖는다.
 */
export class ChatHost implements Disposable {
  private readonly state = new ChatState();
  private readonly port: PanelPort;
  private readonly editMode: EditModeView;
  private readonly profiles: ProfileView;
  private readonly settings: PanelSettings;
  private readonly chip: ContextChip;
  private readonly changesView: ChangesView;
  private readonly checkout: CheckoutView;
  private readonly runConfirm: RunConfirmView;
  private readonly usage: UsageView;
  private readonly conversations: Conversations;
  private readonly runLog: RunLogView;
  private readonly turns: TurnRunner;
  private readonly attach: FileAttach;
  /** 패널 메시지 이름 → 처리(기능마다 자기 메시지를 등록한다) */
  private readonly router: MessageRouter;
  private readonly subscriptions: Disposable[];

  /** 체크아웃 요청과 패널로 보내는 메시지를 알린다(통합 테스트용). */
  readonly onDidRequestCheckout: Event<{ id: string; paths: string[] }>;
  /** 실행 확인 요청(통합 테스트용) */
  readonly onDidRequestRun: Event<{ id: string; title: string; command: string }>;
  readonly onDidPost: Event<PanelMsg>;

  constructor(
    private readonly ide: Ide,
    readonly changes: ChangeSet,
  ) {
    const state = this.state;
    const config = new LocalConfig(ide.settings);
    const port = (this.port = new PanelPort(() => state.convo.transcript));
    const hasSession = () => state.session !== undefined;
    const { log, tokens, userAgent } = ide;

    this.editMode = new EditModeView(port, config, hasSession);
    const mode = () => this.editMode.current();
    // 업무 프로필: 첫 질문 전에도 고를 수 있게, 받은 적 없으면 패널을 열 때 목록만 미리 받는다.
    // 질문한 대화에서 다른 프로필을 고르면 그 프로필로 새 대화를 연다.
    const chat = { convo: () => state.convo, busy: () => state.turn.busy, newChat: () => void this.newChat() };
    this.profiles = new ProfileView(port, log, ide.storageDir, chat, async () =>
      config.profiles(await tokens.get(), { log: (line) => log.info(line) }),
    );
    this.settings = new PanelSettings(port, ide, config, hasSession);
    this.chip = new ContextChip(port, ide, config, state);
    const guardFor = (folder: Folder) => this.chip.guardFor(folder);
    this.changesView = new ChangesView(port, changes, ide.workbench, mode);
    this.checkout = new CheckoutView(port, ide.workbench, () => state.session?.config.checkoutTimeoutSec ?? 600);
    // 실행 확인도 개발자의 답을 기다리는 일이라 체크아웃과 같은 시간만큼 기다린다.
    this.runConfirm = new RunConfirmView(port, ide.workbench, () => state.session?.config.checkoutTimeoutSec ?? 600);
    this.usage = new UsageView(port, state);
    this.conversations = new Conversations(port, log, config, state, changes, ide.storageDir, (c) => this.switchTo(c));
    this.runLog = new RunLogView(port, log, state, (id) => this.conversations.store?.readLog(id) ?? []);
    const attach = (this.attach = new FileAttach(port, ide, changes, guardFor));
    const sessions = new SessionFactory({
      port,
      ide,
      config,
      state,
      changes,
      checkout: this.checkout.prompter,
      runConfirm: this.runConfirm.prompter,
      editMode: this.editMode,
      profiles: this.profiles,
      usage: this.usage,
    });
    this.turns = new TurnRunner({
      port,
      ide,
      config,
      log,
      state,
      changes,
      tokens,
      sessions,
      attach,
      chip: this.chip,
      runLog: this.runLog,
      conversations: this.conversations,
      usage: this.usage,
      userAgent,
    });

    const features: ChatFeature[] = [
      this.turns,
      this.checkout,
      this.runConfirm,
      this.changesView,
      this.editMode,
      this.profiles,
      this.settings,
      this.conversations,
      new RewindFlow(port, log, state, changes, this.conversations, this.runLog, mode),
      this.runLog,
      attach,
      new ExternalActions(ide, () => this.chip.folder(), guardFor),
    ];
    this.router = new MessageRouter().on('ready', () => this.redraw()).on('newChat', () => this.newChat());
    for (const f of features) f.register(this.router);

    this.onDidRequestCheckout = this.checkout.onDidRequest;
    this.onDidRequestRun = this.runConfirm.onDidRequest;
    this.onDidPost = port.onDidPost;
    this.subscriptions = [
      this.changesView.watch(),
      this.checkout,
      this.runConfirm,
      port,
      this.chip.watch(),
      ide.settings.onDidChange((keys) => {
        if (keys.includes('blockedPaths')) this.chip.schedule();
        if (keys.includes('agentName') || keys.includes('agentAvatar')) this.settings.postAgent();
        if (keys.includes('editMode')) this.editMode.settingChanged();
        if (keys.includes('conversationCompression')) this.settings.compressionChanged();
        // 원격 설정을 받는 곳이 바뀌면 업무 프로필 목록도 다시 받는다(첫 질문 전에 예전 서버의 목록이 보이지 않게).
        if (keys.includes('configUrl') || keys.includes('llmUrl')) this.profiles.sourceChanged();
      }),
      ...(ide.tokens.onDidChange ? [ide.tokens.onDidChange(() => this.profiles.sourceChanged())] : []),
      this.chip,
    ];
  }

  /** 지금 대화(통합 테스트가 읽는다) */
  get convo(): Conversation {
    return this.state.convo;
  }

  /** 화면을 붙인다(웹뷰를 만들 때마다). 화면은 ready를 보낸 뒤 지금 상태를 받는다. */
  connect(sink: PanelSink): void {
    this.port.connect(sink);
  }

  /** 화면이 사라졌을 때. sink를 주면 그 화면이 아직 붙어 있을 때만 뗀다. */
  disconnect(sink?: PanelSink): void {
    this.port.disconnect(sink);
  }

  /** 패널에서 온 메시지. 화면이 보낸 값은 믿지 않고 각 기능이 모양을 확인한다. */
  onMessage(m: unknown): Promise<void> {
    return this.router.dispatch(m);
  }

  /** 질문 하나를 처리한다(패널의 send와 같다). */
  send(rawText: string, includeContext = true, attachPaths: unknown = []): Promise<void> {
    return this.turns.send(rawText, includeContext, attachPaths);
  }

  /** 편집기의 선택(없으면 파일 전체)을 질문 입력의 @첨부로 붙이고 패널을 연다. */
  attachFromEditor(): Promise<void> {
    return this.attach.fromEditor();
  }

  answerCheckout(id: string, answer: 'continue' | 'suggest'): void {
    this.checkout.answer(id, answer);
  }

  answerRun(id: string, answer: 'run' | 'skip'): void {
    this.runConfirm.answer(id, answer);
  }

  /** 답변 중이면 멈추고 그 질문이 끝나(저장까지) 기다린 뒤 새 대화로 바꾼다. 답변 중이 아니면 바로 바꾼다. */
  newChat(): Promise<void> {
    // 답변 중이 아니면 기다리지 않고 바로 바꾼다. 바로 뒤에 온 질문이 이전 대화에 붙지 않게.
    if (!this.state.turn.busy) {
      this.switchTo(newConversation());
      return Promise.resolve();
    }
    return this.state.turn.stop().then(() => this.switchTo(newConversation()));
  }

  dispose(): void {
    this.state.turn.abort();
    for (const s of this.subscriptions) s.dispose();
  }

  /** 화면을 새로 만들었으면(웹뷰 다시 불러오기 등) 지금 상태를 다시 보낸다. */
  private redraw(): void {
    this.conversations.postSession();
    this.conversations.postTranscript(false);
    this.changesView.post();
    this.runLog.reset();
    this.turns.postState();
    this.settings.postCompression();
    this.settings.postAgent();
    this.editMode.post();
    this.profiles.ready();
    this.usage.post();
    this.chip.post(true);
    this.port.markReady();
  }

  /** 화면의 대화를 바꾼다. 변경 세트는 대화와 상관없이 남는다. */
  private switchTo(convo: Conversation): void {
    this.state.switchTo(convo);
    this.port.post({ type: 'cleared' });
    this.conversations.postSession();
    this.conversations.postTranscript(true);
    this.usage.post(convo);
    this.profiles.post();
    this.runLog.switched();
    this.chip.schedule();
  }
}
