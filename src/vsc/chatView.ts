import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { Agent, countTurns, cutAtTurn, pickTools, toolAllowed, type ChatFn, type Tool, type ToolPolicy } from '../core/agent';
import { createCodeNavTools } from '../core/codeNav';
import { createOpenFileTool } from '../core/openFile';
import { buildSubagentPrompt, createSubagentTool, SUBAGENT_TOOL, subagentTools } from '../core/subagent';
import { ATTACH_MAX_FILES, attachmentsNote, composeQuestion, formatAttachments, makeAttachment, type Attachment } from '../core/attachments';
import { editorContextNote, formatEditorContext, summarizeEditorContext, type EditorContext } from '../core/editorContext';
import { buildSystemPrompt, type SystemPromptParts } from '../core/harness';
import { errorText } from '../core/async';
import { chatUrl, LlmError, streamChat, tokenGetterFor, v1Url } from '../core/llm';
import { McpClient, toAgentTools, type HttpOptions } from '../core/mcp';
import { rebuildRequest, RunLog, toListEvent, type RunEvent } from '../core/runlog';
import { fetchSkillBody, fetchSkillIndex, loadSkillTool, type SkillIndex } from '../core/skills';
import { PathError, PathGuard } from '../core/pathGuard';
import { isSessionId, SessionStore, titleFrom, Transcript, type KeepPolicy } from '../core/sessions';
import {
  ContextLimitError,
  effectiveEditMode,
  thresholdsWithin,
  isEditMode,
  overContextLimit,
  resolveContextWindow,
  type ContextLimit,
  type EditMode,
  type EditPolicy,
} from '../core/settings';
import type { ChatMessage, ToolCall } from '../core/types';
import { ChangeSet } from './changeSet';
import { CheckoutPrompter, type CheckoutAnswer } from './checkout';
import { loadConfig, localKeepPolicy, localSettings, readEndpoints, settingId, SettingsError, type AgentConfig } from './config';
import { diagnose, formatDiagnosis } from './diagnose';
import { currentEditor, readEditorContext, recheckEditorContext } from './editorContext';
import { VscodeNavigator } from './codeNav';
import { VscodeEditorOpener } from './openFile';
import { createProblemsTool } from './problems';
import { createLocalTools, readTextForModel } from './tools';
import { todoTool } from '../core/todos';
import { abortError, isAbortError } from '../core/types';
import type { HostTokenSource } from './auth';

/** 저장 파일에서 읽은 토큰 수: 양의 정수만, 아니면 0 */
const countOf = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

/** 작업 모드의 화면 이름(패널 media/chat.js의 이름과 같게) */
const EDIT_MODE_NAME: Record<EditMode, string> = { suggest: '제안만', review: '검토', auto: '자동' };
/** 알림 문구용: 모드 이름에 맞는 조사를 붙인다('검토'로, '자동'으로 / '검토'를, '자동'을). */
const EDIT_MODE_TO: Record<EditMode, string> = { suggest: "'제안만'으로", review: "'검토'로", auto: "'자동'으로" };
const EDIT_MODE_OBJ: Record<EditMode, string> = { suggest: "'제안만'을", review: "'검토'를", auto: "'자동'을" };

const AGENTS_MD_MAX = 20000;
/** 화면에서 복사할 수 있는 글의 최대 길이 */
const COPY_MAX = 1_000_000;

/** 화면에 떠 있는 대화. 첫 질문 전에도 있다(Session은 첫 질문 때 설정을 받아 만든다). */
interface Conversation {
  /** 대화 ID. 저장 파일 이름이고, config.sessionHeader가 있으면 그 헤더로 보낸다. */
  id: string;
  /** 첫 질문으로 만든 제목(질문 전에는 빈 값) */
  title: string;
  createdAt: number;
  turns: number;
  /** 화면으로 보낸 메시지(다시 열 때 그대로 그린다) */
  transcript: Transcript;
  /** 저장해 둔 대화를 다시 열었을 때, 다음 질문에서 Agent에 이어 붙일 기록 */
  restored?: {
    history: ChatMessage[];
    summarized: boolean;
    /** 마지막 대화 크기와, 저장할 때의 세션 한도(질문해서 지금 한도를 알기 전까지 쓴다) */
    contextTokens?: number;
    contextLimit?: ContextLimit;
  };
  /** 실행 기록. 다시 연 대화는 필요할 때(실행 기록을 열거나 질문할 때) 파일에서 읽는다. */
  log?: RunLog;
  /** 실행 기록 중 파일에 쓴 이벤트 수 */
  logSaved: number;
}

function newConversation(): Conversation {
  return { id: `code-agent-${randomUUID()}`, title: '', createdAt: Date.now(), turns: 0, transcript: new Transcript(), logSaved: 0 };
}

interface Session {
  /** 대화 ID(Conversation.id와 같다) */
  id: string;
  agent: Agent;
  config: AgentConfig;
  guard: PathGuard;
  folder: vscode.WorkspaceFolder;
  /** 시스템 프롬프트 재료(대화 압축을 켜고 끌 때 다시 만든다) */
  prompt: SystemPromptParts;
  /** 이 대화에서 쓰는 툴(로컬 툴 + load_skill + MCP 툴). 대화 내내 같다(서버 캐시). */
  tools: Tool[];
  skillsVersion?: string;
  /** 화면에 보일 MCP 툴 이름(title) */
  toolLabels: Record<string, string>;
  /** 마지막 모델 요청에 실린 입력 토큰 수(서버가 알려 준 값) */
  lastPromptTokens: number;
  /** 세션 한도(토큰)와 출처(정책 > 로컬 설정 > 모델 크기). 크기 0이면 모름(대화를 시작한 뒤 찾아 채운다) */
  contextLimit: ContextLimit;
  /** 지금 대화의 크기(마지막 모델 요청의 입력 + 출력 토큰). 패널의 "컨텍스트 N%" */
  contextTokens: number;
  /** 세션 한도를 찾는 중이면 끝날 때까지(크기를 아는 대화가 한도를 넘었는지 보려면 기다려야 한다) */
  limitReady: Promise<void>;
  /** 새 대화를 이미 권했는지(대화마다 한 번) */
  suggestedNewChat: boolean;
  /** 하위 에이전트가 질문마다 이어 쓰는 것(모델 요청 함수, 진행 표시·실행 기록) */
  hooks: {
    chat?: ChatFn;
    subToolStart?(call: ToolCall): void;
    subToolEnd?(call: ToolCall, result: string, isError: boolean): void;
  };
}

/** 대화 압축 설정(패널 스위치와 같은 값) */
function compressionSetting(): boolean {
  return localSettings().conversationCompression;
}

/** 사이드바 채팅 패널. 에이전트 루프는 확장(Extension Host) 안에서 돌린다. */
export class ChatViewProvider implements vscode.WebviewViewProvider {
  static readonly viewId = 'codeAgent.chat';

  private view?: vscode.WebviewView;
  private session?: Session;
  /** 마지막으로 받은 원격 설정의 작업 모드 정책. 대화를 시작하기 전에는 모른다 */
  private editPolicy?: EditPolicy;
  /** 마지막 대화에서 모델이 파일을 고칠 수 있었는지(edit_file·write_file을 허용했는지). 모르면 undefined */
  private canEdit?: boolean;
  private convo: Conversation = newConversation();
  private abort?: AbortController;
  private busy = false;
  /** 답변 중이면 그 질문이 끝날 때 풀리는 약속(대화를 바꾸기 전에 기다린다) */
  private running?: Promise<void>;
  private storeCache?: SessionStore | null;
  private readonly suggestOnly = new Set<string>();
  /** 화면이 실행 기록을 보고 있는지(그동안만 새 기록을 바로 보낸다) */
  private runLogOpen = false;
  private readonly checkout: CheckoutPrompter;
  /** 화면의 "현재 파일" 칩 갱신(커서 이동이 잦아 잠깐 모았다가 보낸다) */
  private contextTimer?: ReturnType<typeof setTimeout>;
  private lastContext = '';
  private localGuard?: { key: string; guard: PathGuard };
  /** @첨부 고르기용 파일 목록(잠깐 동안 다시 쓴다) */
  private fileIndex?: { at: number; folder: string; files: string[] };

  /** 체크아웃 요청과 패널로 보내는 메시지를 알린다(통합 테스트용). */
  private readonly checkoutEmitter = new vscode.EventEmitter<{ id: string; paths: string[] }>();
  readonly onDidRequestCheckout = this.checkoutEmitter.event;
  private readonly postEmitter = new vscode.EventEmitter<Record<string, unknown>>();
  readonly onDidPost = this.postEmitter.event;

  constructor(
    private readonly context: vscode.ExtensionContext,
    readonly changes: ChangeSet,
    private readonly log: vscode.LogOutputChannel,
    /** 서버에 보낼 토큰을 주는 곳(API 키, SSO 등). 요청할 때마다 받는다. */
    private readonly tokens: HostTokenSource,
  ) {
    this.checkout = new CheckoutPrompter(
      {
        show: (id, paths, retry, watching) => {
          this.post({ type: 'checkout', id, paths, retry, watching });
          this.checkoutEmitter.fire({ id, paths });
        },
        resolved: (id, answer: CheckoutAnswer) => this.post({ type: 'checkoutResolved', id, answer }),
      },
      () => this.session?.config.checkoutTimeoutSec ?? 600,
    );
    const refreshContext = () => this.scheduleContext();
    context.subscriptions.push(
      changes.onDidUpdate(() => this.postChanges()),
      this.checkoutEmitter,
      this.postEmitter,
      vscode.window.onDidChangeActiveTextEditor(refreshContext),
      vscode.window.onDidChangeTextEditorSelection(refreshContext),
      vscode.window.tabGroups.onDidChangeTabs(refreshContext),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('codeAgent.blockedPaths')) refreshContext();
        if (e.affectsConfiguration('codeAgent.agentName') || e.affectsConfiguration('codeAgent.agentAvatar')) this.postAgent();
        if (e.affectsConfiguration('codeAgent.editMode')) {
          this.postEditMode();
          if (this.session) {
            const mode = this.editMode();
            const chosen = localSettings().editMode;
            this.post({
              type: 'notice',
              text:
                mode === chosen
                  ? `작업 모드를 ${EDIT_MODE_TO[mode]} 바꿨습니다. 다음 편집부터 적용됩니다.`
                  : `작업 모드로 ${EDIT_MODE_OBJ[chosen]} 골랐지만 정책에 따라 ${EDIT_MODE_TO[mode]} 동작합니다.`,
            });
          }
        }
        if (e.affectsConfiguration('codeAgent.conversationCompression')) {
          const on = compressionSetting();
          this.post({ type: 'compression', on });
          if (this.session) {
            this.post({
              type: 'notice',
              text: on
                ? '대화 압축을 켰습니다. 다음 질문부터 지난 턴은 질문과 요약만 보냅니다.'
                : '대화 압축을 껐습니다. 다음 질문부터 지난 대화를 모두 보냅니다(이미 요약한 턴은 요약 그대로).',
            });
          }
        }
      }),
      { dispose: () => clearTimeout(this.contextTimer) },
    );
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview, media);
    view.webview.onDidReceiveMessage((m) => void this.onMessage(m));
    view.onDidDispose(() => {
      this.view = undefined;
    });
  }

  /** 입력창 아래 "컨텍스트 N%" */
  private postContextUsage(session: Session): void {
    const { size, source } = session.contextLimit;
    this.post({ type: 'contextUsage', tokens: session.contextTokens, window: size, source });
  }

  /**
   * 다시 연 대화가 저장할 때의 한도로는 넘었을 때, 말풍선을 그리기 전에 지금 한도를 찾는다(대화를 시작할 때 하는 확인과 같다).
   * 그동안은 답변 중처럼 다른 질문을 받지 않고, 멈추거나 다른 대화로 바꾸면 'stopped'. 찾지 못하면 undefined.
   */
  private async recheckRestoredLimit(convo: Conversation): Promise<ContextLimit | undefined | 'stopped'> {
    this.busy = true;
    let release!: () => void;
    this.running = new Promise<void>((r) => (release = r));
    const abort = (this.abort = new AbortController());
    const log = (line: string) => this.log.info(line);
    this.post({ type: 'busy', busy: true });
    this.post({ type: 'phase', text: '세션 한도 확인 중…' });
    try {
      const token = await this.tokens.get(abort.signal);
      const config = await loadConfig(token, { signal: abort.signal, log });
      const limit = await resolveContextWindow(config, token, { signal: abort.signal, log });
      if (abort.signal.aborted || this.convo !== convo) return 'stopped';
      this.log.info(`다시 연 대화의 세션 한도 다시 확인: ${limit.size ? `${limit.size}토큰` : '모름'}`);
      if (!limit.size) return undefined;
      if (convo.restored) convo.restored = { ...convo.restored, contextLimit: limit };
      this.postRestoredUsage(convo);
      return limit;
    } catch (e) {
      if (abort.signal.aborted || this.convo !== convo) return 'stopped';
      this.log.warn(`다시 연 대화의 세션 한도를 확인하지 못함: ${errorText(e)}`);
      return undefined;
    } finally {
      this.busy = false;
      if (this.abort === abort) this.abort = undefined;
      this.post({ type: 'phase', text: '' });
      this.post({ type: 'busy', busy: false });
      this.running = undefined;
      release();
    }
  }

  /** 다시 연 대화: 저장해 둔 크기와 그때의 한도를 보여 준다(질문하면 지금 한도로 다시 보낸다). */
  private postRestoredUsage(convo: Conversation): void {
    const tokens = convo.restored?.contextTokens;
    const limit = convo.restored?.contextLimit;
    if (tokens) this.post({ type: 'contextUsage', tokens, window: limit?.size ?? 0, source: limit?.source ?? 'none' });
  }

  /** 답변 머리의 이름·그림(설정 agentName, agentAvatar) */
  private postAgent(): void {
    const { agentName, agentAvatar } = localSettings();
    this.post({ type: 'agent', name: agentName, avatar: agentAvatar });
  }

  /** 지금 작업 모드(개발자가 고른 모드에 마지막으로 받은 정책을 씌운 값) */
  private editMode(): EditMode {
    return effectiveEditMode(localSettings().editMode, this.editPolicy);
  }

  /** 패널의 작업 모드 표시. forced·max가 있으면 정책이 정한 것이라 그 밖의 모드는 고를 수 없게 보여 준다. */
  private postEditMode(): void {
    const p = this.editPolicy;
    this.post({
      type: 'editMode',
      mode: this.editMode(),
      chosen: localSettings().editMode,
      ...(p?.forced ? { forced: p.forced } : {}),
      ...(p?.max ? { max: p.max } : {}),
      ...(this.canEdit === false ? { editable: false } : {}),
    });
  }

  /** 패널에서 작업 모드를 고르면: 설정이 워크스페이스에 들어 있으면 거기를, 아니면 사용자 설정을 바꾼다. */
  private async setEditMode(mode: EditMode): Promise<void> {
    const s = vscode.workspace.getConfiguration('codeAgent');
    const target =
      s.inspect<string>('editMode')?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
    await s.update('editMode', mode, target);
  }

  answerCheckout(id: string, answer: 'continue' | 'suggest'): void {
    this.checkout.answer(id, answer);
  }

  /** 답변 중이면 멈추고 그 질문이 끝나(저장까지) 기다린 뒤 새 대화로 바꾼다. 답변 중이 아니면 바로 바꾼다. */
  newChat(): Promise<void> {
    // 답변 중이 아니면 기다리지 않고 바로 바꾼다. 바로 뒤에 온 질문이 이전 대화에 붙지 않게.
    if (!this.running) {
      this.switchTo(newConversation());
      return Promise.resolve();
    }
    return this.stopRunning().then(() => this.switchTo(newConversation()));
  }

  private async stopRunning(): Promise<void> {
    if (!this.running) return;
    this.abort?.abort();
    await this.running;
  }

  /** 화면의 대화를 바꾼다. 변경 세트는 대화와 상관없이 남는다. */
  private switchTo(convo: Conversation): void {
    this.convo = convo;
    this.session = undefined;
    this.suggestOnly.clear();
    this.post({ type: 'cleared' });
    this.postSession();
    if (convo.transcript.length) this.post({ type: 'sessionOpened', id: convo.id, title: convo.title, transcript: convo.transcript.items, past: true });
    this.postRestoredUsage(convo);
    if (this.runLogOpen) this.postRunLog();
    this.scheduleContext();
  }

  /**
   * "이 질문 전으로 되돌리기": turn번째 질문부터 에이전트가 바꾼 파일(이 창에서 한 질문만)과 대화를 되돌리고,
   * 그 질문을 입력창에 다시 넣는다(고쳐서 다시 보낼 수 있게). 실행 기록은 남긴다.
   */
  private async rewind(turn: number): Promise<void> {
    if (this.busy) {
      this.post({ type: 'notice', text: '답변 중에는 되돌릴 수 없습니다. 멈춘 뒤 다시 누르세요.' });
      return;
    }
    const convo = this.convo;
    if (!convo.transcript.items.some((m) => m.type === 'user' && m.turn === turn)) {
      this.post({ type: 'notice', text: '그 질문을 찾지 못해 되돌리지 않았습니다.' });
      return;
    }
    const files = await this.changes.rewind(convo.id, turn, { save: this.editMode() === 'auto' });
    if (this.session) {
      this.session.agent.rewindTo(turn);
      // 줄어든 크기는 다음 요청에서 서버가 알려 준다. 그때까지 패널에는 보이지 않는다.
      this.session.contextTokens = 0;
    }
    else if (convo.restored) convo.restored = { ...convo.restored, history: cutAtTurn(convo.restored.history, turn), contextTokens: 0 };
    const asked = convo.transcript.cutAtTurn(turn);
    const question = typeof asked?.text === 'string' ? asked.text : '';
    this.log.info(`되돌리기: ${turn + 1}번째 질문부터. 파일 ${files.reverted.length}개 되돌림, ${files.skipped.length}개 건너뜀`);

    // 화면을 남은 대화로 다시 그린다.
    this.post({ type: 'cleared' });
    const empty = !convo.transcript.items.some((m) => m.type === 'user');
    if (empty) {
      // 질문이 하나도 안 남으면 새 대화와 같다. 저장본은 지우고, 실행 기록은 메모리에 두었다가 다음 질문 때 다시 쓴다.
      this.runLogOf(convo);
      convo.title = '';
      try {
        this.store?.delete(convo.id);
        convo.logSaved = 0;
      } catch (e) {
        this.log.warn(`저장해 둔 대화를 지우지 못함: ${errorText(e)}`);
      }
    }
    this.postSession();
    if (convo.transcript.length) {
      this.post({ type: 'sessionOpened', id: convo.id, title: convo.title, transcript: convo.transcript.items, past: false });
    }
    if (this.session) this.postStatus(this.session);
    const parts = [`${turn + 1}번째 질문 전으로 되돌렸습니다. 질문은 입력창에 다시 넣었습니다.`];
    if (files.reverted.length) parts.push(`되돌린 파일 ${files.reverted.length}개: ${files.reverted.join(', ')}`);
    if (files.skipped.length) parts.push(`되돌리지 않은 파일:\n${files.skipped.join('\n')}`);
    if (!files.reverted.length && !files.skipped.length) parts.push('되돌릴 파일 수정은 없었습니다(이 창에서 한 질문의 수정만 되돌릴 수 있습니다).');
    this.post({ type: 'notice', text: parts.join('\n') });
    this.postRaw({ type: 'restoreInput', text: question });
    if (!empty) this.saveConversation(convo, this.session);
  }

  /** 대화의 실행 기록. 다시 연 대화면 저장해 둔 기록을 처음 쓸 때 읽는다. */
  private runLogOf(convo: Conversation): RunLog {
    if (!convo.log) {
      let events: RunEvent[] = [];
      if (convo.restored) {
        try {
          events = this.store?.readLog(convo.id) ?? [];
        } catch (e) {
          this.log.warn(`실행 기록을 읽지 못함: ${errorText(e)}`);
        }
      }
      convo.log = new RunLog(events);
      convo.logSaved = events.length;
      convo.log.onEvent = (e) => {
        if (this.runLogOpen && this.convo === convo) this.postRaw({ type: 'runEvent', id: convo.id, event: toListEvent(e) });
      };
    }
    return convo.log;
  }

  private postRunLog(): void {
    const log = this.runLogOf(this.convo);
    this.postRaw({ type: 'runLog', id: this.convo.id, title: this.convo.title, events: log.events.map(toListEvent) });
  }

  /** 실행 기록에서 n번 요청에 실제로 보낸 프롬프트를 다시 만들어 보낸다. */
  private postRunRequest(n: number): void {
    const r = rebuildRequest(this.runLogOf(this.convo).events, n);
    this.postRaw({ type: 'runLogRequest', id: this.convo.id, n, ...(r ?? { missing: true }) });
  }

  private postSession(): void {
    this.post({ type: 'session', id: this.convo.id, title: this.convo.title });
  }

  /** 대화 저장소. 워크스페이스가 없으면(저장 폴더가 없으면) null */
  private get store(): SessionStore | null {
    if (this.storeCache === undefined) {
      const base = this.context.storageUri?.fsPath;
      this.storeCache = base ? new SessionStore(path.join(base, 'sessions')) : null;
    }
    return this.storeCache;
  }

  private keepPolicy(): KeepPolicy {
    return this.session?.config.keep ?? localKeepPolicy();
  }

  /** 질문이 끝날 때마다 저장한다. 모델에 보낸 질문이 없으면(설정 오류 등) 저장하지 않는다. */
  private saveConversation(convo: Conversation, session: Session | undefined): void {
    const store = this.store;
    if (!store) return;
    const policy = session?.config.keep ?? localKeepPolicy();
    try {
      const history = session ? session.agent.history() : (convo.restored?.history ?? []);
      const lastSize = session ? session.contextTokens : (convo.restored?.contextTokens ?? 0);
      const lastLimit = session?.contextLimit.size ? session.contextLimit : convo.restored?.contextLimit;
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
          ...(lastSize ? { contextTokens: lastSize } : {}),
          ...(lastLimit?.size && lastLimit.source !== 'none' ? { contextWindow: lastLimit.size, contextSource: lastLimit.source } : {}),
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

  private postSessionList(): void {
    const store = this.store;
    let items: unknown[] = [];
    if (store) {
      try {
        store.prune(this.keepPolicy(), Date.now(), this.convo.id);
        items = store.list();
      } catch (e) {
        this.log.error(`대화 목록을 읽지 못함: ${errorText(e)}`);
      }
    }
    const keep = this.keepPolicy();
    this.post({ type: 'sessionList', items, current: this.convo.id, enabled: !!store && keep.maxCount > 0, keep });
  }

  /** 저장해 둔 대화를 연다. 답변 중이면 멈추고 끝나기를 기다린다(화면이 먼저 확인을 받는다). */
  private async openSession(id: string): Promise<void> {
    if (id === this.convo.id) return;
    const store = this.store;
    const r = store?.load(id);
    if (!r) {
      this.post({ type: 'notice', text: '그 대화를 찾지 못했습니다. 보관 기간이 지나 지워졌을 수 있습니다.' });
      this.postSessionList();
      return;
    }
    await this.stopRunning();
    this.log.info(`대화 열기: ${r.title} (${r.turns}턴)`);
    this.switchTo({
      id: r.id,
      title: r.title,
      createdAt: r.createdAt,
      turns: r.turns,
      transcript: new Transcript(r.transcript),
      restored: {
        history: r.history,
        summarized: r.summarized,
        contextTokens: countOf(r.contextTokens),
        ...(countOf(r.contextWindow) && (r.contextSource === 'policy' || r.contextSource === 'setting' || r.contextSource === 'model')
          ? { contextLimit: { size: countOf(r.contextWindow), source: r.contextSource, modelSize: 0 } }
          : {}),
      },
      logSaved: 0,
    });
  }

  /** 저장해 둔 대화를 지운다(되돌릴 수 없음). 지금 대화면 새 대화로 바꾼다. */
  private async deleteSession(id: string): Promise<void> {
    const store = this.store;
    if (!store) return;
    const current = id === this.convo.id;
    if (current) await this.stopRunning();
    this.changes.dropCheckpoints(id);
    try {
      store.delete(id);
      this.log.info(`대화 삭제: ${id}`);
    } catch (e) {
      this.log.error(`대화 삭제 실패: ${errorText(e)}`);
    }
    if (current) this.switchTo(newConversation());
    this.postSessionList();
  }

  /**
   * 질문 하나를 처리한다. 대화의 첫 질문이면 설정과 하네스를 먼저 받는다.
   * includeContext면 지금 보고 있는 파일(경로·커서·선택)을 질문 앞에 붙인다. 화면 말풍선에는 질문만 보인다.
   */
  async send(rawText: string, includeContext = true, attachPaths: unknown = []): Promise<void> {
    const text = rawText.trim();
    if (!text || this.busy) return;
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      this.post({ type: 'error', text: '먼저 작업 폴더를 여세요.' });
      return;
    }
    // 화면이 보낸 첨부 경로: 글자열만, 개수 상한까지. 워크스페이스 밖·막힌 경로는 이름도 쓰지 않고 뺀다.
    // (원격 설정의 blockedPaths와 파일 읽기는 세션을 연 뒤 readAttachments가 한 번 더 확인한다.)
    const attachList: string[] = [];
    let attachRejected = 0;
    if (Array.isArray(attachPaths)) {
      const guard = this.guardFor(folder);
      for (const p of attachPaths.slice(0, ATTACH_MAX_FILES)) {
        try {
          if (typeof p !== 'string') throw new PathError('경로가 아닙니다.');
          const rel = guard.resolve(p).rel;
          if (rel !== '.' && !attachList.includes(rel)) attachList.push(rel);
        } catch {
          attachRejected++;
        }
      }
    }

    // 세션 한도에 닿은 대화는 더 보내지 않는다(질문은 입력창에 그대로 두고 새 대화를 권한다).
    const full = this.session
      ? { tokens: this.session.contextTokens, limit: this.session.contextLimit as ContextLimit | undefined }
      : { tokens: this.convo.restored?.contextTokens ?? 0, limit: this.convo.restored?.contextLimit };
    if (!this.session && full.limit && overContextLimit(full.tokens, full.limit.size)) {
      // 다시 연 대화가 저장할 때의 한도로는 넘었다. 그 뒤 한도가 늘었을 수 있으니(설정·정책·모델) 지금 한도로 다시 본다.
      const now = await this.recheckRestoredLimit(this.convo);
      if (now === 'stopped') {
        this.postRaw({ type: 'restoreInput', text });
        return;
      }
      // 지금 한도를 찾지 못했으면 옛 한도로 막지 않는다(평소처럼 대화를 시작해 보고, 거기서 다시 확인한다).
      full.limit = now;
    }
    if (full.limit && overContextLimit(full.tokens, full.limit.size)) {
      const e = new ContextLimitError(full.tokens, full.limit.size, full.limit.source);
      this.log.info(`세션 한도라 보내지 않음: ${full.tokens} ≥ ${full.limit.size}`);
      this.post({ type: 'error', text: e.message, action: 'newChat' });
      this.postRaw({ type: 'restoreInput', text });
      return;
    }

    this.busy = true;
    let release!: () => void;
    this.running = new Promise<void>((r) => (release = r));
    const convo = this.convo;
    if (!convo.title) {
      convo.title = titleFrom(text);
      this.postSession();
    }
    convo.turns++;
    const abort = (this.abort = new AbortController());
    const t0 = Date.now();
    let log: RunLog | undefined;
    let outcome = 'error';
    /** 이번 질문에서 모델 요청을 한 번이라도 보냈는지(못 보내고 한도에 막혔으면 질문을 입력창에 되돌린다) */
    let requested = false;
    const elapsed = () => `${Date.now() - t0}ms`;
    let ctx = includeContext ? this.editorContext() : null;
    // 이 질문이 기록에서 몇 번째 질문이 되는지(0부터). 화면 말풍선에 붙여 두고 "이 질문 전으로 되돌리기"에 쓴다.
    const historyTurn = this.session ? this.session.agent.turns : countTurns(convo.restored?.history ?? []);
    this.post({ type: 'busy', busy: true });
    this.post({
      type: 'user',
      text,
      turn: historyTurn,
      ...(ctx ? { context: summarizeEditorContext(ctx) } : {}),
      ...(attachList.length ? { attachments: attachList } : {}),
    });
    this.log.info(`질문 받음 (${text.length}자${ctx ? ', 현재 파일 포함' : ''}${attachList.length ? `, 첨부 ${attachList.length}개` : ''})`);
    if (attachRejected) {
      this.post({ type: 'notice', text: `워크스페이스 밖이거나 막힌 경로인 첨부 ${attachRejected}개는 빼고 보냅니다.` });
    }
    try {
      this.post({ type: 'phase', text: '설정 확인 중…' });
      const token = await this.tokens.get(abort.signal);
      this.log.info(`${this.tokens.name} ${token ? '있음' : '없음'} (${elapsed()})`);
      if (!this.session) {
        this.session = await this.startSession(folder, token, abort.signal, convo);
        const c = this.session.config;
        this.log.info(`설정: ${c.llmUrl}, 모델 ${c.model}, ${c.source} (${elapsed()})`);
      }
      const session = this.session;
      const { config } = session;
      // 패널 스위치·설정으로 대화 중에 압축을 바꿨으면 이번 질문부터 적용한다.
      const compress = compressionSetting();
      if (compress !== session.agent.compress) {
        session.agent.setCompression(
          compress,
          buildSystemPrompt({ ...session.prompt, compression: compress, compressedHistory: session.agent.hasSummaries }),
        );
        this.log.info(`대화 압축 ${compress ? '켬' : '끔'} (이번 질문부터)`);
      }
      if (ctx) {
        // 첫 질문이면 방금 원격 설정의 blockedPaths가 더해졌을 수 있다.
        const checked = recheckEditorContext(ctx, session.guard);
        if (!checked) {
          this.log.warn('현재 파일이 원격 설정에서 막힌 경로라 질문에 붙이지 않음');
          this.post({ type: 'notice', text: '지금 보고 있는 파일은 막힌 경로라 질문에 붙이지 않았습니다.' });
          this.scheduleContext();
        }
        ctx = checked;
      }
      // 첨부는 세션의 경로 검사(원격 설정의 blockedPaths 포함)로 읽는다. 못 읽은 것은 알리고 뺀다.
      const attached = await this.readAttachments(attachList, session, config.maxToolResultChars);
      // 긴 대화 자동 정리: 지난 요청이 기준을 넘었으면 이번 질문 전에 지난 턴의 툴 결과를 줄인다.
      // 세션 한도가 작으면 기준도 한도 안으로 낮춘다(한도에 막히기 전에 정리하도록).
      const trimAt = this.thresholds(session).trim;
      if (trimAt && session.lastPromptTokens >= trimAt) {
        const r = session.agent.trimOldToolResults(1);
        this.log.info(`긴 대화 정리: 입력 ${session.lastPromptTokens}토큰 ≥ ${trimAt}, 툴 결과 ${r.count}개(${r.saved}자) 줄임`);
        if (r.count) {
          this.post({
            type: 'notice',
            text: `대화가 길어져 지난 턴의 툴 결과 ${r.count}개(약 ${r.saved.toLocaleString('ko-KR')}자)를 짧게 줄여 보냅니다. 필요하면 모델이 파일을 다시 읽습니다.`,
          });
        }
      }
      let calls = 0;
      const headers = config.sessionHeader ? { [config.sessionHeader]: session.id } : undefined;
      const userAgent = this.userAgent;
      const tokens = this.tokens;
      const sent = composeQuestion(text, [ctx && formatEditorContext(ctx), attached.length > 0 && formatAttachments(attached)]);
      log = this.runLogOf(convo);
      log.startTurn(convo.turns, text, sent, {
        model: config.model,
        harnessVersion: config.harnessVersion,
        skillsVersion: session.skillsVersion,
      });
      const runLog = log;
      const toolStarted = new Map<string, number>();

      // 모델 요청 하나. 하위 에이전트도 같은 함수를 써서 로그·실행 기록에 같이 남는다.
      const chat: ChatFn = async (messages, tools, cb, signal) => {
      // 질문 도중에 세션 한도에 닿으면 다음 요청(하위 에이전트 포함)을 하지 않고 멈춘다.
      // 다시 연 대화처럼 크기를 이미 알면 한도를 찾을 때까지 기다렸다가 본다.
      if (session.contextTokens > 0) await session.limitReady;
      if (overContextLimit(session.contextTokens, session.contextLimit.size)) {
        throw new ContextLimitError(session.contextTokens, session.contextLimit.size, session.contextLimit.source);
      }
      requested = true;
      const n = ++calls;
      const t = Date.now();
      const rn = runLog.request(messages, tools);
      this.log.info(`모델 요청 #${n}: 메시지 ${messages.length}개 → POST ${chatUrl(config.llmUrl)}`);
      this.post({ type: 'phase', text: '모델 응답 기다리는 중…' });
      try {
        // 토큰은 요청마다 받는다(만료되는 토큰). 401이면 인증 방식이 갱신할 수 있을 때 한 번만 다시 시도한다.
        const request = async () =>
          streamChat(
            {
              baseUrl: config.llmUrl,
              model: config.model,
              token: await tokens.get(signal),
              idleTimeoutMs: config.requestTimeoutSec * 1000,
              headers,
              userAgent,
              signal,
            },
            messages,
            tools,
            cb,
          );
        let r;
        try {
          r = await request();
        } catch (e) {
          if (!(e instanceof LlmError && e.status === 401 && tokens.refresh && (await tokens.refresh(signal)))) throw e;
          this.log.info(`모델 요청 #${n}: 401 → ${tokens.name} 갱신 후 다시 시도`);
          r = await request();
        }
        const called = r.toolCalls.map((c) => c.function.name).join(', ') || '없음';
        const u = r.usage;
        const cached = u?.prompt_tokens_details?.cached_tokens;
        const input = u?.prompt_tokens !== undefined ? `, 입력 ${u.prompt_tokens}${cached !== undefined ? `(캐시 ${cached})` : ''}` : '';
        this.log.info(
          `모델 응답 #${n}: ${Date.now() - t}ms, 글자 ${r.content.length}, 툴 호출 ${called}, 토큰 ${u?.total_tokens ?? '?'}${input}`,
        );
        runLog.response(rn, Date.now() - t, r);
        return r;
      } catch (e) {
        if (!isAbortError(e)) this.log.error(`모델 요청 #${n} 실패 (${Date.now() - t}ms): ${errorText(e)}`);
        runLog.response(rn, Date.now() - t, { error: isAbortError(e) ? '중단했습니다.' : errorText(e) });
        throw e;
      }
      };
      session.hooks.chat = chat;
      // 하위 에이전트의 진행: 화면은 subTool로 툴 이름·인자를 받아 "하위 에이전트 · 읽기 a.java"처럼 보인다.
      session.hooks.subToolStart = (c) =>
        this.post({ type: 'phase', text: `하위 에이전트: ${c.function.name}`, subTool: c.function.name, subArgs: c.function.arguments });
      session.hooks.subToolEnd = (c, result, isError) => {
        this.log.info(`하위 에이전트 툴 ${c.function.name} ${isError ? '오류' : '완료'}: ${c.function.arguments.slice(0, 200)}`);
        runLog.tool(c.id, c.function.name, 0, isError, result);
      };

      // 이번 질문이 처음 손대는 파일마다 손대기 전 상태를 남긴다(턴 단위 되돌리기).
      this.changes.beginTurn(convo.id, historyTurn);
      outcome = await session.agent.run(sent, {
        historyText: [text, ctx && editorContextNote(ctx), attached.length > 0 && attachmentsNote(attached.map((a) => a.path))]
          .filter(Boolean)
          .join('\n'),
        chat,
        tools: session.tools,
        maxIterations: config.maxIterations,
        maxToolResultChars: config.maxToolResultChars,
        signal: abort.signal,
        events: {
          onTurnStart: () => this.post({ type: 'assistantStart' }),
          onDelta: (t) => this.post({ type: 'delta', text: t }),
          onTurnEnd: (_content, usage) => {
            const prompt = usage?.prompt_tokens ?? usage?.total_tokens;
            if (prompt) session.lastPromptTokens = prompt;
            // 다음 요청에는 이번 입력과 출력이 모두 실리므로 둘을 더한 것이 지금 대화의 크기다.
            const used = (usage?.prompt_tokens ?? 0) + (usage?.completion_tokens ?? 0) || (usage?.total_tokens ?? 0);
            if (used) {
              session.contextTokens = used;
              this.postContextUsage(session);
            }
            this.post({ type: 'assistantEnd', usage });
          },
          onSummary: (s) => {
            this.log.info(`대화 압축: 이번 턴을 요약으로 바꿈(${s.generated ? '자동 요약' : '모델 요약'}, ${s.input.length + s.output.length}자)`);
            this.post({ type: 'memory', input: s.input, output: s.output, generated: s.generated });
          },
          onToolStart: (c) => {
            toolStarted.set(c.id, Date.now());
            this.post({ type: 'phase', text: `${session.toolLabels[c.function.name] ?? c.function.name} 실행 중…` });
            this.post({ type: 'toolStart', id: c.id, name: c.function.name, args: c.function.arguments });
          },
          onToolEnd: (c, result, isError, display) => {
            this.log.info(`툴 ${c.function.name} ${isError ? '오류' : '완료'}: ${c.function.arguments.slice(0, 200)}`);
            runLog.tool(c.id, c.function.name, Date.now() - (toolStarted.get(c.id) ?? Date.now()), isError, result);
            this.post({ type: 'toolEnd', id: c.id, result: result.slice(0, 4000), isError, diff: display?.diff });
          },
          onRateLimit: (info) => this.post({ type: 'rateLimit', info }),
          onWait: (sec, reason) => this.post({ type: 'notice', text: `${reason}. ${sec}초 기다렸다가 다시 시도합니다.` }),
        },
      });
      if (outcome === 'max_iterations') {
        this.post({
          type: 'notice',
          text: `반복 횟수 상한(${config.maxIterations}회)에 닿아 멈췄습니다. 이어서 하려면 "계속"이라고 보내세요.`,
        });
      } else if (outcome === 'aborted') {
        this.post({ type: 'notice', text: '중단했습니다.' });
      }
      this.maybeSuggestNewChat(session);
    } catch (e) {
      if (isAbortError(e)) {
        outcome = 'aborted';
        this.post({ type: 'notice', text: '중단했습니다.' });
      } else {
        this.log.error(`실패 (${elapsed()}): ${errorText(e)}`);
        // 서버(프록시)가 권한 밖 요청이라고 막은 것. 대화 중에 권한이 바뀌었을 수 있으니 새 대화를 권한다.
        const limited = e instanceof ContextLimitError;
        // 한 번도 보내지 못하고 한도에 막혔으면(한도를 넘은 대화를 다시 열어 물은 경우) 질문을 입력창에 되돌린다.
        if (limited && !requested) this.postRaw({ type: 'restoreInput', text });
        const blocked = e instanceof LlmError && e.status === 403 && e.type === 'policy';
        const authFailed = !blocked && e instanceof LlmError && (e.status === 401 || e.status === 403);
        this.post({
          type: 'error',
          text: blocked
            ? `서버가 권한 밖 요청이라 막았습니다: ${(e as LlmError).serverMessage ?? '사유 없음'}. 할 수 있는 일이 바뀌었을 수 있으니 새 대화로 다시 시작하세요.`
            : authFailed
              ? `서버가 인증을 거부했습니다(${(e as LlmError).status}). ${this.tokens.name}을(를) 확인하세요.`
              : errorText(e),
          ...(e instanceof SettingsError
            ? { action: 'openSettings', ...(e.key ? { query: settingId(e.key) } : {}) }
            : blocked || limited
              ? { action: 'newChat' }
              : authFailed
                ? { action: 'setToken', label: this.tokens.signInLabel }
                : {}),
        });
      }
    } finally {
      this.changes.endTurn();
      this.busy = false;
      if (this.abort === abort) this.abort = undefined;
      this.post({ type: 'phase', text: '' });
      this.post({ type: 'turnEnd', ms: Date.now() - t0 });
      this.post({ type: 'busy', busy: false });
      log?.end(outcome, Date.now() - t0);
      this.saveConversation(convo, this.session);
      this.log.info(`끝 (${elapsed()})`);
      this.running = undefined;
      release();
    }
  }

  /** 패널의 "연결 확인" 버튼. 설정한 주소마다 DNS → TCP → https → fetch 순서로 확인한다(빈 주소는 건너뜀). */
  private async runDiagnosis(): Promise<void> {
    let e;
    try {
      e = readEndpoints();
    } catch (err) {
      this.post({ type: 'diag', text: errorText(err) });
      return;
    }
    if (!e.llmUrl) {
      this.post({ type: 'diag', text: 'LLM API 주소(codeAgent.llmUrl)가 비어 있어 확인할 곳이 없습니다.' });
      return;
    }
    const targets: Array<[string, string]> = [['LLM API', v1Url(e.llmUrl, 'models')]];
    if (e.configUrl) targets.push(['원격 설정', e.configUrl]);
    if (e.skillsUrl) targets.push(['스킬', e.skillsUrl]);
    if (e.mcpUrl) targets.push(['MCP', e.mcpUrl]);
    const parts: string[] = [];
    for (const [name, url] of targets) {
      this.log.info(`연결 확인 시작: ${name} ${url}`);
      parts.push(`연결 확인(${name}): ${url}\n${formatDiagnosis(await diagnose(url))}`);
    }
    const text = parts.join('\n\n');
    for (const line of text.split('\n')) this.log.info(line);
    this.post({ type: 'diag', text });
  }

  private async startSession(
    folder: vscode.WorkspaceFolder,
    token: string | undefined,
    signal: AbortSignal,
    convo: Conversation,
  ): Promise<Session> {
    const config = await loadConfig(token, { signal, log: (line) => this.log.info(line) });
    const guard = new PathGuard(folder.uri.fsPath, config.blockedPaths);
    // 할 수 있는 일: 원격 설정이 목록을 주면 그것만, 없으면 전부(끈 툴은 빼고).
    const policy: ToolPolicy = { allowed: config.allowedTools, disabled: config.disabledTools };
    const has = (name: string) => toolAllowed(name, policy);
    // 작업 모드: 이 대화의 정책을 씌워, 고칠 때마다 지금 로컬 설정을 읽는다(대화 중에 바꾸면 다음 편집부터).
    const modeBefore = this.editMode();
    this.editPolicy = config.editPolicy;
    const local = createLocalTools({
      guard,
      root: folder.uri,
      changes: this.changes,
      checkout: this.checkout,
      suggestOnly: this.suggestOnly,
      has,
      mode: () => effectiveEditMode(localSettings().editMode, config.editPolicy),
    });
    local.push(
      createProblemsTool(guard),
      // 할 일 목록은 화면에 바로 보이고 대화 기록에도 남는다(다시 열면 마지막 목록이 보인다).
      todoTool((items) => this.post({ type: 'todos', items })),
      // 코드 탐색: 툴 형식은 core, 조회는 VS Code 언어 지원
      ...createCodeNavTools(new VscodeNavigator(guard), has),
      // 개발자가 열어 달라고 한 파일·위치를 편집기에 띄운다(화면만 바꿈).
      createOpenFileTool(new VscodeEditorOpener(guard)),
    );
    // 끈 로컬 툴과 하위 에이전트 툴의 이름도 MCP 툴이 쓰지 못하게 잡아 둔다.
    const ext = await this.loadServerTools(config, signal, convo.id, new Set([...local.map((t) => t.name), SUBAGENT_TOOL]), policy);
    // 허용하지 않은 툴은 모델에게 주지 않는다(툴 목록에 없으면 모델은 그런 기능이 있는 줄 모른다).
    const { tools, dropped } = pickTools([...local, ...ext.tools], policy);
    // 작업 모드 칩: 고칠 수 있는 툴이 없으면 숨기고, 정책 때문에 고른 모드와 다르게 동작하게 됐으면 알린다.
    this.canEdit = tools.some((t) => t.name === 'edit_file' || t.name === 'write_file');
    this.postEditMode();
    const modeNow = this.editMode();
    const chosen = localSettings().editMode;
    if (this.canEdit && modeNow !== modeBefore && modeNow !== chosen) {
      this.post({
        type: 'notice',
        text: `정책에 따라 작업 모드가 ${EDIT_MODE_TO[modeNow]} 동작합니다(고른 모드: '${EDIT_MODE_NAME[chosen]}').`,
      });
    }
    const agentsMd = readAgentsMd(guard);
    const hooks: Session['hooks'] = {};
    // 하위 에이전트: 이 대화에서 쓸 수 있는 읽기 전용 툴만 준다.
    const subTools = subagentTools(tools);
    if (has(SUBAGENT_TOOL) && subTools.length) {
      tools.push(
        createSubagentTool({
          chat: () => {
            if (!hooks.chat) throw new Error('하위 에이전트를 부를 수 없습니다(진행 중인 질문이 없음).');
            return hooks.chat;
          },
          tools: subTools,
          systemPrompt: buildSubagentPrompt(folder.name, agentsMd),
          maxIterations: config.maxIterations,
          maxToolResultChars: config.maxToolResultChars,
          onToolStart: (c) => hooks.subToolStart?.(c),
          onToolEnd: (c, r, e) => hooks.subToolEnd?.(c, r, e),
        }),
      );
    }
    if (config.allowedTools) this.log.info(`할 수 있는 일(원격 설정): ${config.allowedTools.join(', ') || '없음'}`);
    if (dropped.length) this.log.info(`모델에게 주지 않는 툴: ${dropped.join(', ')}`);
    const prompt: SystemPromptParts = {
      workspaceName: folder.name,
      harness: config.harness,
      agentsMd,
      skills: ext.skills?.skills,
    };
    // 다시 연 대화면 저장해 둔 기록을 잇는다. 시스템 프롬프트는 지금 설정(하네스·AGENTS.md·압축)으로 만든다.
    const restored = convo.restored;
    const agent = new Agent(
      buildSystemPrompt({ ...prompt, compression: config.compression, compressedHistory: restored?.summarized }),
      { compress: config.compression, history: restored?.history, summarized: restored?.summarized },
    );
    if (restored) this.log.info(`저장해 둔 대화를 이어감: 메시지 ${restored.history.length}개`);
    const session: Session = {
      id: convo.id,
      agent,
      config,
      guard,
      folder,
      prompt,
      tools,
      skillsVersion: ext.skills?.version,
      toolLabels: ext.labels,
      lastPromptTokens: 0,
      contextLimit: { size: 0, source: 'none', modelSize: 0 },
      // 다시 연 대화면 저장해 둔 크기에서 시작한다(한도를 넘은 대화면 첫 요청부터 막는다).
      contextTokens: restored?.contextTokens ?? 0,
      limitReady: Promise.resolve(),
      suggestedNewChat: false,
      hooks,
    };
    this.postStatus(session);
    // 컨텍스트 크기는 기다리지 않고 찾는다(못 찾으면 패널은 토큰 수만 보여 줌). 크기를 아는 대화는 첫 요청 전에 기다린다.
    session.limitReady = resolveContextWindow(config, token, { log: (line) => this.log.info(line) })
      .then((limit) => {
        session.contextLimit = limit;
        this.log.info(
          `세션 한도: ${limit.size ? `${limit.size}토큰(${{ policy: '정책', setting: '로컬 설정', model: '모델 크기', none: '' }[limit.source]})` : '모름'}` +
            (limit.modelSize ? `, 모델 크기 ${limit.modelSize}토큰` : ''),
        );
        if (this.session === session && session.contextTokens) this.postContextUsage(session);
      })
      .catch(() => undefined);
    return session;
  }

  private get userAgent(): string {
    return `policy-based-code-agent/${String(this.context.extension.packageJSON.version ?? '0')}`;
  }

  /**
   * 스킬 목록(skillsUrl)과 MCP 툴 목록(mcpUrl의 tools/list)을 함께 받는다. 대화마다 첫 질문 때 한 번.
   * 받지 못하면 알리고 그것 없이 진행한다(로컬 툴은 그대로).
   */
  private async loadServerTools(
    config: AgentConfig,
    signal: AbortSignal,
    sessionId: string,
    reserved: Set<string>,
    policy: ToolPolicy,
  ): Promise<{ skills?: SkillIndex; tools: Tool[]; labels: Record<string, string> }> {
    const out: { skills?: SkillIndex; tools: Tool[]; labels: Record<string, string> } = { tools: [], labels: {} };
    // load_skill을 허용하지 않으면 스킬 목록도 받지 않는다(목록만 있고 읽을 툴이 없으면 모델이 헛걸음한다).
    const skillsUrl = toolAllowed('load_skill', policy) ? config.skillsUrl : '';
    if (!skillsUrl && !config.mcpUrl) return out;
    this.post({ type: 'phase', text: '스킬·MCP 툴 목록 받는 중…' });
    // 토큰은 LLM API와 같은 출처인 주소에만, 요청할 때마다 받아 보낸다(대화 중에 토큰이 바뀌어도 따라간다).
    const httpFor = (url: string): HttpOptions => ({ ...http, token: tokenGetterFor(config.llmUrl, () => this.tokens.get(), url) });
    const http: HttpOptions = {
      headers: config.sessionHeader ? { [config.sessionHeader]: sessionId } : undefined,
      userAgent: this.userAgent,
      timeoutMs: config.requestTimeoutSec * 1000,
    };
    const mcp = config.mcpUrl ? new McpClient(config.mcpUrl, httpFor(config.mcpUrl)) : undefined;
    const skillsHttp = httpFor(skillsUrl);
    const t = Date.now();
    const [skills, mcpTools] = await Promise.allSettled([
      skillsUrl ? fetchSkillIndex(skillsUrl, skillsHttp, signal) : Promise.resolve(undefined),
      mcp ? mcp.listTools(signal) : Promise.resolve(undefined),
    ]);
    if (signal.aborted) throw abortError();

    if (skills.status === 'fulfilled' && skills.value) {
      out.skills = skills.value;
      if (skills.value.skills.length) {
        out.tools.push(
          loadSkillTool(skills.value.skills, (name, s) => fetchSkillBody(skillsUrl, name, skillsHttp, s)),
        );
        reserved.add('load_skill');
        out.labels.load_skill = '스킬 읽기';
      }
      this.log.info(`스킬 ${skills.value.skills.length}개 (버전 ${skills.value.version ?? '없음'})`);
    } else if (skills.status === 'rejected') {
      this.log.warn(`스킬 목록 실패: ${errorText(skills.reason)}`);
      this.post({ type: 'notice', text: '스킬 목록을 받지 못해 스킬 없이 진행합니다.' });
    }

    if (mcp && mcpTools.status === 'fulfilled' && mcpTools.value) {
      const { tools, skipped } = toAgentTools(mcp, mcpTools.value, reserved);
      out.tools.push(...tools);
      for (const info of mcpTools.value) if (info.title && !skipped.includes(info.name)) out.labels[info.name] = info.title;
      this.log.info(`MCP 툴 ${tools.length}개: ${tools.map((x) => x.name).join(', ') || '없음'}`);
      if (skipped.length) this.log.warn(`이름이 겹치거나 규격에 맞지 않아 뺀 MCP 툴: ${skipped.join(', ')}`);
    } else if (mcpTools.status === 'rejected') {
      this.log.warn(`MCP 툴 목록 실패: ${errorText(mcpTools.reason)}`);
      this.post({ type: 'notice', text: 'MCP 툴 목록을 받지 못해 로컬 툴만으로 진행합니다.' });
    }
    this.log.info(`스킬·MCP 목록 받음 (${Date.now() - t}ms)`);
    return out;
  }

  private postStatus(s: Session): void {
    const c = s.config;
    this.post({ type: 'status', model: c.model, source: c.source, harnessVersion: c.harnessVersion, toolLabels: s.toolLabels });
  }

  /** 패널 스위치. 설정이 워크스페이스에 들어 있으면 거기를, 아니면 사용자 설정을 바꾼다. */
  private async setCompression(on: boolean): Promise<void> {
    const s = vscode.workspace.getConfiguration('codeAgent');
    const target =
      s.inspect<boolean>('conversationCompression')?.workspaceValue !== undefined
        ? vscode.ConfigurationTarget.Workspace
        : vscode.ConfigurationTarget.Global;
    await s.update('conversationCompression', on, target);
  }

  /** 보낸 대화가 기준을 넘으면 새 대화를 권한다(대화마다 한 번). */
  /** 긴 대화 정리·새 대화 권유 기준. 세션 한도가 있으면 그 안으로 낮춘다. */
  private thresholds(session: Session): { trim: number; suggest: number } {
    return thresholdsWithin(session.contextLimit.size, session.config.contextTrimTokens, session.config.newChatSuggestTokens);
  }

  private maybeSuggestNewChat(session: Session): void {
    const limit = this.thresholds(session).suggest;
    if (!limit || session.suggestedNewChat || session.lastPromptTokens < limit || this.session !== session) return;
    session.suggestedNewChat = true;
    this.log.info(`새 대화 권유: 마지막 요청 입력 ${session.lastPromptTokens}토큰 ≥ ${limit}`);
    this.post({ type: 'suggestNewChat', tokens: session.lastPromptTokens, compression: session.agent.compress });
  }

  private async onMessage(m: { type: string; [k: string]: unknown }): Promise<void> {
    const rel = typeof m.rel === 'string' ? m.rel : '';
    switch (m.type) {
      case 'ready':
        // 화면을 새로 만들었으면(웹뷰 다시 불러오기 등) 지금 대화를 다시 그린다.
        this.postSession();
        if (this.convo.transcript.length) {
          this.post({ type: 'sessionOpened', id: this.convo.id, title: this.convo.title, transcript: this.convo.transcript.items, past: false });
        }
        this.postChanges();
        if (this.session) this.postStatus(this.session);
        this.runLogOpen = false;
        this.post({ type: 'busy', busy: this.busy });
        this.post({ type: 'compression', on: compressionSetting() });
        this.postAgent();
        this.postEditMode();
        if (this.session?.contextTokens) this.postContextUsage(this.session);
        else if (!this.session) this.postRestoredUsage(this.convo);
        this.postContext(true);
        break;
      case 'setCompression':
        if (typeof m.on === 'boolean') await this.setCompression(m.on);
        break;
      case 'send':
        await this.send(String(m.text ?? ''), m.context !== false, m.attachments);
        break;
      case 'fileSearch':
        await this.searchFiles(String(m.query ?? ''), m.id);
        break;
      case 'stop':
        this.abort?.abort();
        break;
      case 'diagnose':
        await this.runDiagnosis();
        break;
      case 'checkout':
        if (m.answer === 'continue' || m.answer === 'suggest') this.checkout.answer(String(m.id), m.answer);
        break;
      case 'diff':
        if (!(await this.changes.showDiff(rel))) {
          this.post({ type: 'notice', text: `${rel}은(는) 변경 세트에 없습니다. 이미 버렸거나 대화를 새로 시작했습니다.` });
        }
        break;
      case 'open': {
        const target = this.changes.openTarget(rel);
        if (target) await vscode.window.showTextDocument(target, { preview: false });
        break;
      }
      case 'apply':
        this.post({ type: 'notice', text: await this.changes.apply(rel, { save: this.editMode() === 'auto' }) });
        break;
      case 'applyAll': {
        // 삭제·이름 바꾸기 제안은 하나씩 확인하고 적용하도록 모두 적용에서 뺀다.
        const save = this.editMode() === 'auto';
        for (const c of this.changes.pendingEdits()) {
          this.post({ type: 'notice', text: await this.changes.apply(c.rel, { save }) });
        }
        break;
      }
      case 'setEditMode':
        if (isEditMode(m.mode)) await this.setEditMode(m.mode);
        break;
      case 'discard':
        this.changes.discard(rel);
        break;
      case 'setToken':
        await this.tokens.signIn();
        break;
      case 'openSettings': {
        // 화면이 특정 설정을 가리키면 그 설정을 연다(우리 확장 설정만).
        const query = typeof m.query === 'string' && /^codeAgent\.[A-Za-z]+$/.test(m.query) ? m.query : 'codeAgent';
        await vscode.commands.executeCommand('workbench.action.openSettings', query);
        break;
      }
      case 'newChat':
        await this.newChat();
        break;
      case 'listSessions':
        this.postSessionList();
        break;
      case 'openSession':
        if (isSessionId(m.id)) await this.openSession(m.id);
        break;
      case 'deleteSession':
        if (isSessionId(m.id)) await this.deleteSession(m.id);
        break;
      case 'rewind':
        if (typeof m.turn === 'number' && Number.isInteger(m.turn) && m.turn >= 0) await this.rewind(m.turn);
        break;
      case 'runLog':
        this.runLogOpen = true;
        this.postRunLog();
        break;
      case 'runLogClose':
        this.runLogOpen = false;
        break;
      case 'runLogRequest':
        if (typeof m.n === 'number' && m.id === this.convo.id) this.postRunRequest(m.n);
        break;
      case 'openLink':
        await this.openLink(String(m.url ?? ''));
        break;
      case 'openFile':
        await this.openFile(String(m.path ?? ''), typeof m.line === 'number' ? m.line : undefined);
        break;
      case 'copy':
        if (typeof m.text === 'string') await vscode.env.clipboard.writeText(m.text.slice(0, COPY_MAX));
        break;
    }
  }

  /** 답변 속 링크. http/https/mailto만 연다(VS Code가 외부 사이트면 한 번 더 묻는다). */
  private async openLink(url: string): Promise<void> {
    if (!/^(https?:\/\/|mailto:)/i.test(url)) {
      this.log.warn(`열지 않은 링크: ${url.slice(0, 200)}`);
      return;
    }
    await vscode.env.openExternal(vscode.Uri.parse(url, true));
  }

  /**
   * 답변 속 파일 참조(`src/A.java:12`). 워크스페이스 안, 막힌 경로가 아닌 파일만 연다.
   * 경로 없이 파일 이름만 오면 워크스페이스에서 찾아 하나일 때 연다.
   */
  private async openFile(input: string, line?: number): Promise<void> {
    const folder = this.session?.folder ?? vscode.workspace.workspaceFolders?.[0];
    if (!folder || !input) return;
    const guard = this.guardFor(folder);
    try {
      let target = guard.resolve(input);
      if (!target.exists && !input.includes('/')) {
        const found = await vscode.workspace.findFiles(
          new vscode.RelativePattern(folder, `**/${input}`),
          '**/{node_modules,.git,target,build,out,dist,bin}/**',
          2,
        );
        if (found.length === 1) target = guard.resolve(path.relative(folder.uri.fsPath, found[0].fsPath));
        else if (found.length > 1) {
          void vscode.window.showInformationMessage(`${input} 파일이 여러 개입니다. 경로를 포함해 물어보세요.`);
          return;
        }
      }
      if (!target.exists) {
        void vscode.window.showWarningMessage(`파일이 없습니다: ${input}`);
        return;
      }
      const pos = line && line > 0 ? new vscode.Position(line - 1, 0) : undefined;
      await vscode.window.showTextDocument(vscode.Uri.file(target.abs), {
        preview: true,
        selection: pos ? new vscode.Range(pos, pos) : undefined,
      });
    } catch (e) {
      if (e instanceof PathError) void vscode.window.showWarningMessage(e.message);
      else this.log.error(`파일 열기 실패 ${input}: ${errorText(e)}`);
    }
  }

  /** 질문에 붙인 파일을 읽는다. 못 읽은 파일(밖·막힘·없음·바이너리)은 알리고 뺀다. */
  private async readAttachments(paths: string[], session: Session, maxChars: number): Promise<Attachment[]> {
    const out: Attachment[] = [];
    for (const p of paths) {
      try {
        const { rel, text } = await readTextForModel(session.guard, this.changes, p);
        out.push(makeAttachment(rel, text, maxChars));
      } catch (e) {
        this.log.warn(`첨부를 읽지 못함: ${p}: ${errorText(e)}`);
        this.post({ type: 'notice', text: `첨부한 ${p}을(를) 읽지 못해 빼고 보냅니다: ${errorText(e)}` });
      }
    }
    return out;
  }

  /**
   * @첨부 고르기: 경로에 query가 들어간 파일을 찾는다(파일 이름 일치를 앞에). 빈 query면 열려 있는 탭의 파일.
   * 워크스페이스 밖·막힌 경로는 넣지 않는다.
   */
  private async searchFiles(query: string, id: unknown): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) return this.postRaw({ type: 'fileResults', id, items: [] });
    const guard = this.guardFor(folder);
    const relOf = (fsPath: string): string | undefined => {
      try {
        const r = guard.resolve(fsPath);
        return r.exists && r.rel !== '.' ? r.rel : undefined;
      } catch {
        return undefined;
      }
    };
    const q = query.trim().toLowerCase().slice(0, 200);
    let items: string[];
    if (!q) {
      const open = vscode.window.tabGroups.all
        .flatMap((g) => g.tabs)
        .map((t) => (t.input instanceof vscode.TabInputText && t.input.uri.scheme === 'file' ? relOf(t.input.uri.fsPath) : undefined));
      items = [...new Set(open.filter((p): p is string => !!p))];
    } else {
      const now = Date.now();
      if (!this.fileIndex || this.fileIndex.folder !== folder.uri.fsPath || now - this.fileIndex.at > 30_000) {
        const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, '**/*'), undefined, 20000);
        const files = uris.map((u) => relOf(u.fsPath)).filter((p): p is string => !!p);
        this.fileIndex = { at: now, folder: folder.uri.fsPath, files };
      }
      const score = (p: string): number => {
        const lower = p.toLowerCase();
        const name = lower.slice(lower.lastIndexOf('/') + 1);
        if (name === q) return 0;
        if (name.startsWith(q)) return 1;
        if (name.includes(q)) return 2;
        return lower.includes(q) ? 3 : -1;
      };
      items = this.fileIndex.files
        .map((p) => ({ p, s: score(p) }))
        .filter((x) => x.s >= 0)
        .sort((a, b) => a.s - b.s || a.p.length - b.p.length || a.p.localeCompare(b.p))
        .map((x) => x.p);
    }
    this.postRaw({ type: 'fileResults', id, query, items: items.slice(0, 30).map((p) => ({ path: p })) });
  }

  /** 경로 검사기. 대화 중이면 그 세션 것(원격 설정 반영), 아니면 로컬 설정으로 만든다. */
  private guardFor(folder: vscode.WorkspaceFolder): PathGuard {
    if (this.session) return this.session.guard;
    const blocked = localSettings().blockedPaths;
    const key = `${folder.uri.fsPath}\n${JSON.stringify(blocked)}`;
    if (this.localGuard?.key !== key) this.localGuard = { key, guard: new PathGuard(folder.uri.fsPath, blocked) };
    return this.localGuard.guard;
  }

  /** 지금 보고 있는 파일. 워크스페이스 밖·막힌 경로·파일이 아닌 편집기면 null */
  private editorContext(): EditorContext | null {
    const folder = this.session?.folder ?? vscode.workspace.workspaceFolders?.[0];
    if (!folder) return null;
    try {
      return readEditorContext(currentEditor(), this.guardFor(folder));
    } catch (e) {
      this.log.warn(`현재 파일 정보를 읽지 못함: ${errorText(e)}`);
      return null;
    }
  }

  private scheduleContext(): void {
    clearTimeout(this.contextTimer);
    this.contextTimer = setTimeout(() => this.postContext(), 150);
  }

  /** 화면의 "현재 파일" 칩. 바뀐 것이 없으면 보내지 않는다. */
  private postContext(force = false): void {
    const ctx = this.editorContext();
    const file = ctx ? summarizeEditorContext(ctx) : null;
    const key = JSON.stringify(file);
    if (!force && key === this.lastContext) return;
    this.lastContext = key;
    this.post({ type: 'context', file });
  }

  private post(msg: Record<string, unknown>): void {
    this.convo.transcript.record(msg);
    this.postRaw(msg);
  }

  /** 대화 기록(transcript)에 남기지 않고 화면으로만 보낸다. */
  private postRaw(msg: Record<string, unknown>): void {
    this.postEmitter.fire(msg);
    void this.view?.webview.postMessage(msg);
  }

  private postChanges(): void {
    this.post({ type: 'changes', items: this.changes.list() });
  }

  /** 화면은 media/chat.js가 #app 안에 만든다. 이클립스도 같은 껍데기에 같은 파일을 싣는다. */
  private html(webview: vscode.Webview, media: vscode.Uri): string {
    const nonce = [...Array(32)].map(() => Math.floor(Math.random() * 36).toString(36)).join('');
    const uri = (f: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, f));
    return `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${uri('chat.css')}">
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${uri('markdown.js')}"></script>
<script nonce="${nonce}" src="${uri('highlight.js')}"></script>
<script nonce="${nonce}" src="${uri('chat.js')}"></script>
</body>
</html>`;
  }
}

function readAgentsMd(guard: PathGuard): string | undefined {
  try {
    const r = guard.resolve('AGENTS.md');
    if (!r.exists) return undefined;
    return fs.readFileSync(r.abs, 'utf8').slice(0, AGENTS_MD_MAX);
  } catch {
    return undefined;
  }
}
