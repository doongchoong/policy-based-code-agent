import * as vscode from 'vscode';
import { MessageRouter } from '../core/messageRouter';
import type { HostTokenSource } from './auth';
import type { ChangeSet } from './changeSet';
import { ChangesView } from './chat/changesView';
import { CheckoutView } from './chat/checkoutView';
import { ContextChip } from './chat/contextChip';
import { Conversations } from './chat/conversations';
import { EditModeView } from './chat/editModeView';
import { ExternalActions } from './chat/externalActions';
import { FileAttach } from './chat/fileAttach';
import { PanelPort, panelHtml } from './chat/panelPort';
import { PanelSettings } from './chat/panelSettings';
import { RewindFlow } from './chat/rewindFlow';
import { RunLogView } from './chat/runLogView';
import { SessionFactory } from './chat/sessionFactory';
import { ChatState, newConversation, type ChatFeature, type Conversation } from './chat/state';
import { TurnRunner } from './chat/turnRunner';
import { UsageView } from './chat/usageView';

/**
 * 사이드바 채팅 패널. 에이전트 루프는 확장(Extension Host) 안에서 돌린다.
 *
 * 여기는 조립만 한다: 기능(chat/*)을 만들어 서로 이어 주고, 각 기능이 맡은 패널 메시지를 등록하고,
 * 화면을 새로 그릴 때·대화를 바꿀 때의 순서를 정한다. 상태는 ChatState가, 판단은 core/policy가 갖는다.
 */
export class ChatViewProvider implements vscode.WebviewViewProvider {
  static readonly viewId = 'codeAgent.chat';

  private readonly state = new ChatState();
  private readonly port: PanelPort;
  private readonly editMode: EditModeView;
  private readonly settings: PanelSettings;
  private readonly chip: ContextChip;
  private readonly changesView: ChangesView;
  private readonly checkout: CheckoutView;
  private readonly usage: UsageView;
  private readonly conversations: Conversations;
  private readonly runLog: RunLogView;
  private readonly turns: TurnRunner;
  private readonly attach: FileAttach;
  /** 패널 메시지 이름 → 처리(기능마다 자기 메시지를 등록한다) */
  private readonly router: MessageRouter;

  /** 체크아웃 요청과 패널로 보내는 메시지를 알린다(통합 테스트용). */
  readonly onDidRequestCheckout: vscode.Event<{ id: string; paths: string[] }>;
  readonly onDidPost: vscode.Event<Record<string, unknown>>;

  constructor(
    private readonly context: vscode.ExtensionContext,
    readonly changes: ChangeSet,
    log: vscode.LogOutputChannel,
    /** 서버에 보낼 토큰을 주는 곳(API 키, SSO 등). 요청할 때마다 받는다. */
    tokens: HostTokenSource,
  ) {
    const state = this.state;
    const port = (this.port = new PanelPort(() => state.convo.transcript));
    const hasSession = () => state.session !== undefined;
    const userAgent = `policy-based-code-agent/${String(context.extension.packageJSON.version ?? '0')}`;

    this.editMode = new EditModeView(port, hasSession);
    const mode = () => this.editMode.current();
    this.settings = new PanelSettings(port, log, tokens, hasSession);
    this.chip = new ContextChip(port, log, state);
    const guardFor = (folder: vscode.WorkspaceFolder) => this.chip.guardFor(folder);
    this.changesView = new ChangesView(port, changes, mode);
    this.checkout = new CheckoutView(port, () => state.session?.config.checkoutTimeoutSec ?? 600);
    this.usage = new UsageView(port, state);
    this.conversations = new Conversations(port, log, state, changes, context.storageUri?.fsPath, (c) => this.switchTo(c));
    this.runLog = new RunLogView(port, log, state, (id) => this.conversations.store?.readLog(id) ?? []);
    const attach = (this.attach = new FileAttach(port, log, changes, guardFor));
    const sessions = new SessionFactory({
      port,
      log,
      state,
      changes,
      tokens,
      checkout: this.checkout.prompter,
      editMode: this.editMode,
      usage: this.usage,
      userAgent,
    });
    this.turns = new TurnRunner({
      port,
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
      this.changesView,
      this.editMode,
      this.settings,
      this.conversations,
      new RewindFlow(port, log, state, changes, this.conversations, this.runLog, mode),
      this.runLog,
      attach,
      new ExternalActions(log, () => this.chip.folder(), guardFor),
    ];
    this.router = new MessageRouter().on('ready', () => this.redraw()).on('newChat', () => this.newChat());
    for (const f of features) f.register(this.router);

    this.onDidRequestCheckout = this.checkout.onDidRequest;
    this.onDidPost = port.onDidPost;
    context.subscriptions.push(
      this.changesView.watch(),
      this.checkout,
      port,
      ...this.chip.watch(),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('codeAgent.blockedPaths')) this.chip.schedule();
        if (e.affectsConfiguration('codeAgent.agentName') || e.affectsConfiguration('codeAgent.agentAvatar')) this.settings.postAgent();
        if (e.affectsConfiguration('codeAgent.editMode')) this.editMode.settingChanged();
        if (e.affectsConfiguration('codeAgent.conversationCompression')) this.settings.compressionChanged();
      }),
      this.chip,
    );
  }

  /** 지금 대화(통합 테스트가 읽는다) */
  get convo(): Conversation {
    return this.state.convo;
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.port.attach(view);
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = panelHtml(view.webview, media);
    view.webview.onDidReceiveMessage((m) => void this.onMessage(m));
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

  /** 답변 중이면 멈추고 그 질문이 끝나(저장까지) 기다린 뒤 새 대화로 바꾼다. 답변 중이 아니면 바로 바꾼다. */
  newChat(): Promise<void> {
    // 답변 중이 아니면 기다리지 않고 바로 바꾼다. 바로 뒤에 온 질문이 이전 대화에 붙지 않게.
    if (!this.state.turn.busy) {
      this.switchTo(newConversation());
      return Promise.resolve();
    }
    return this.state.turn.stop().then(() => this.switchTo(newConversation()));
  }

  /** 패널에서 온 메시지. 화면이 보낸 값은 믿지 않고 각 기능이 모양을 확인한다. */
  private onMessage(m: unknown): Promise<void> {
    return this.router.dispatch(m);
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
    this.runLog.switched();
    this.chip.schedule();
  }
}
