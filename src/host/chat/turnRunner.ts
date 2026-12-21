import { countTurns } from '../../core/agent';
import {
  attachForPanel,
  attachmentLabel,
  attachmentsNote,
  composeQuestion,
  formatAttachments,
  markAttachedSelection,
  type AttachRef,
  type Attachment,
} from '../../core/attachments';
import { errorText } from '../../core/async';
import { editorContextNote, formatEditorContext, summarizeEditorContext, type EditorContext } from '../../core/editorContext';
import { buildSystemPrompt } from '../../core/harness';
import { LlmError } from '../../core/llm';
import type { MessageRouter } from '../../core/messageRouter';
import { ContextLimitError, type ContextLimit } from '../../core/policy/limit';
import type { RunLog } from '../../core/runlog';
import { titleFrom } from '../../core/sessions';
import { resolveContextWindow } from '../../core/settings';
import type { TurnHandle } from '../../core/turnLock';
import { isAbortError } from '../../core/types';
import type { HostTokenSource } from '../auth';
import type { ChangeSet } from '../changeSet';
import { settingId, SettingsError, type LocalConfig } from '../config';
import { recheckEditorContext } from '../editorContext';
import type { Folder, Ide, Log } from '../ide';
import type { ContextChip } from './contextChip';
import type { Conversations } from './conversations';
import type { FileAttach } from './fileAttach';
import { createModelRequest } from './modelRequest';
import type { PanelMsg, PanelPort } from './panelPort';
import type { RunLogView } from './runLogView';
import type { SessionFactory } from './sessionFactory';
import { statusMessage, type ChatFeature, type ChatState, type Conversation, type Session } from './state';
import type { UsageView } from './usageView';

export interface TurnRunnerDeps {
  port: PanelPort;
  ide: Ide;
  config: LocalConfig;
  log: Log;
  state: ChatState;
  changes: ChangeSet;
  tokens: HostTokenSource;
  sessions: SessionFactory;
  attach: FileAttach;
  chip: ContextChip;
  runLog: RunLogView;
  conversations: Conversations;
  usage: UsageView;
  userAgent: string;
}

/** 질문 하나가 지나가며 쌓는 것 */
interface Turn {
  readonly convo: Conversation;
  readonly text: string;
  readonly handle: TurnHandle;
  readonly t0: number;
  /** 이 질문이 기록에서 몇 번째 질문이 되는지(0부터). 화면 말풍선에 붙여 두고 "이 질문 전으로 되돌리기"에 쓴다 */
  readonly historyTurn: number;
  ctx: EditorContext | null;
  outcome: string;
  /** 모델 요청을 한 번이라도 보냈는지(못 보내고 한도에 막혔으면 질문을 입력창에 되돌린다) */
  requested: boolean;
  log?: RunLog;
}

/**
 * 질문 하나를 처리하는 단계: 받기 전 확인(폴더·첨부·세션 한도) → 시작(말풍선) → 준비(세션·현재 파일·첨부·정리)
 * → 실행(모델·툴 반복) → 마무리(알림·저장). 각 단계는 메서드 하나다.
 */
export class TurnRunner implements ChatFeature {
  constructor(private readonly d: TurnRunnerDeps) {}

  register(router: MessageRouter): void {
    router
      .on('send', (m) => this.send(String(m.text ?? ''), m.context !== false, m.attachments))
      .on('stop', () => this.d.state.turn.abort());
  }

  /** 화면을 새로 만들었을 때: 모델 표시와 답변 중인지 */
  postState(): void {
    if (this.d.state.session) this.d.port.post(statusMessage(this.d.state.session));
    this.d.port.post({ type: 'busy', busy: this.d.state.turn.busy });
  }

  /**
   * 질문 하나를 처리한다. 대화의 첫 질문이면 설정과 하네스를 먼저 받는다.
   * includeContext면 지금 보고 있는 파일(경로·커서·선택)을 질문 앞에 붙인다. 화면 말풍선에는 질문만 보인다.
   */
  async send(rawText: string, includeContext = true, attachPaths: unknown = []): Promise<void> {
    const { port, state } = this.d;
    const text = rawText.trim();
    if (!text || state.turn.busy) return;
    const folder = this.d.ide.folder();
    if (!folder) {
      port.post({ type: 'error', text: '먼저 작업 폴더를 여세요.' });
      return;
    }
    const attach = this.d.attach.pick(attachPaths, folder);
    if (!(await this.underLimit(text))) return;
    const handle = state.turn.tryBegin();
    if (!handle) return;
    const turn = this.begin(handle, text, includeContext, attach);
    try {
      const { session, sent, historyText } = await this.prepare(turn, folder, attach.list);
      await this.run(turn, session, sent, historyText);
    } catch (e) {
      this.fail(turn, e);
    } finally {
      this.finish(turn);
    }
  }

  /** 세션 한도에 닿은 대화는 더 보내지 않는다(질문은 입력창에 그대로 두고 새 대화를 권한다). */
  private async underLimit(text: string): Promise<boolean> {
    const { port, log, state } = this.d;
    const usage = state.convo.usage;
    let limit = usage.limit;
    if (usage.overSavedLimit) {
      // 다시 연 대화가 저장할 때의 한도로는 넘었다. 그 뒤 한도가 늘었을 수 있으니(설정·정책·모델) 지금 한도로 다시 본다.
      const now = await this.recheckRestoredLimit(state.convo);
      if (now === 'stopped') {
        port.postRaw({ type: 'restoreInput', text });
        return false;
      }
      // 지금 한도를 찾지 못했으면 옛 한도로 막지 않는다(평소처럼 대화를 시작해 보고, 거기서 다시 확인한다).
      limit = now;
    }
    const blocked = usage.gate(limit);
    if (!blocked) return true;
    log.info(`세션 한도라 보내지 않음: ${blocked.tokens} ≥ ${blocked.limit}`);
    port.post({ type: 'error', text: blocked.message, action: 'newChat' });
    port.postRaw({ type: 'restoreInput', text });
    return false;
  }

  /**
   * 다시 연 대화가 저장할 때의 한도로는 넘었을 때, 말풍선을 그리기 전에 지금 한도를 찾는다(대화를 시작할 때 하는 확인과 같다).
   * 그동안은 답변 중처럼 다른 질문을 받지 않고, 멈추거나 다른 대화로 바꾸면 'stopped'. 찾지 못하면 undefined.
   */
  private async recheckRestoredLimit(convo: Conversation): Promise<ContextLimit | undefined | 'stopped'> {
    const { port, state, tokens } = this.d;
    const handle = state.turn.tryBegin();
    if (!handle) return 'stopped';
    const signal = handle.signal;
    const log = (line: string) => this.d.log.info(line);
    port.post({ type: 'busy', busy: true });
    port.post({ type: 'phase', text: '세션 한도 확인 중…' });
    try {
      const token = await tokens.get(signal);
      const config = await this.d.config.load(token, { signal, log });
      const limit = await resolveContextWindow(config, token, { signal, log });
      if (signal.aborted || state.convo !== convo) return 'stopped';
      this.d.log.info(`다시 연 대화의 세션 한도 다시 확인: ${limit.size ? `${limit.size}토큰` : '모름'}`);
      if (!limit.size) return undefined;
      convo.usage.savedLimit = limit;
      this.d.usage.post(convo);
      return limit;
    } catch (e) {
      if (signal.aborted || state.convo !== convo) return 'stopped';
      this.d.log.warn(`다시 연 대화의 세션 한도를 확인하지 못함: ${errorText(e)}`);
      return undefined;
    } finally {
      port.post({ type: 'phase', text: '' });
      port.post({ type: 'busy', busy: false });
      handle.end();
    }
  }

  /** 시작: 제목·질문 수를 정하고 질문 말풍선을 그린다. */
  private begin(handle: TurnHandle, text: string, includeContext: boolean, attach: { list: AttachRef[]; rejected: number }): Turn {
    const { port, state } = this.d;
    const convo = state.convo;
    if (!convo.title) {
      convo.title = titleFrom(text);
      this.d.conversations.postSession();
    }
    convo.turns++;
    const turn: Turn = {
      convo,
      text,
      handle,
      t0: Date.now(),
      historyTurn: state.session ? state.session.agent.turns : countTurns(convo.restored?.history ?? []),
      ctx: includeContext ? this.d.chip.read() : null,
      outcome: 'error',
      requested: false,
    };
    const { ctx } = turn;
    port.post({ type: 'busy', busy: true });
    port.post({
      type: 'user',
      text,
      turn: turn.historyTurn,
      ...(ctx ? { context: summarizeEditorContext(ctx) } : {}),
      ...(attach.list.length ? { attachments: attach.list.map(attachForPanel) } : {}),
    });
    this.d.log.info(`질문 받음 (${text.length}자${ctx ? ', 현재 파일 포함' : ''}${attach.list.length ? `, 첨부 ${attach.list.length}개` : ''})`);
    if (attach.rejected) port.notice(`워크스페이스 밖이거나 막힌 경로인 첨부 ${attach.rejected}개는 빼고 보냅니다.`);
    return turn;
  }

  /** 준비: 세션(첫 질문이면 만든다)·압축 설정·현재 파일 다시 확인·첨부 읽기·긴 대화 정리. 모델에 보낼 글을 돌려준다. */
  private async prepare(turn: Turn, folder: Folder, attachList: AttachRef[]): Promise<{ session: Session; sent: string; historyText: string }> {
    const { port, log, state, tokens } = this.d;
    const elapsed = () => `${Date.now() - turn.t0}ms`;
    port.post({ type: 'phase', text: '설정 확인 중…' });
    const token = await tokens.get(turn.handle.signal);
    log.info(`${tokens.name} ${token ? '있음' : '없음'} (${elapsed()})`);
    if (!state.session) {
      state.session = await this.d.sessions.start(folder, token, turn.handle.signal, turn.convo);
      const c = state.session.config;
      log.info(`설정: ${c.llmUrl}, 모델 ${c.model}, ${c.source} (${elapsed()})`);
    }
    const session = state.session;
    const { config } = session;
    // 패널 스위치·설정으로 대화 중에 압축을 바꿨으면 이번 질문부터 적용한다.
    const compress = this.d.config.settings().conversationCompression;
    if (compress !== session.agent.compress) {
      session.agent.setCompression(compress, buildSystemPrompt({ ...session.prompt, compression: compress, compressedHistory: session.agent.hasSummaries }));
      log.info(`대화 압축 ${compress ? '켬' : '끔'} (이번 질문부터)`);
    }
    if (turn.ctx) {
      // 첫 질문이면 방금 원격 설정의 blockedPaths가 더해졌을 수 있다.
      const checked = recheckEditorContext(turn.ctx, session.guard);
      if (!checked) {
        log.warn('현재 파일이 원격 설정에서 막힌 경로라 질문에 붙이지 않음');
        port.notice('지금 보고 있는 파일은 막힌 경로라 질문에 붙이지 않았습니다.');
        this.d.chip.schedule();
      }
      turn.ctx = checked;
    }
    // 첨부는 세션의 경로 검사(원격 설정의 blockedPaths 포함)로 읽는다. 못 읽은 것은 알리고 뺀다.
    const attached: Attachment[] = await this.d.attach.read(attachList, session, config.maxToolResultChars);
    // 긴 대화 자동 정리: 지난 요청이 기준을 넘었으면 이번 질문 전에 지난 턴의 툴 결과를 줄인다.
    // 세션 한도가 작으면 기준도 한도 안으로 낮춘다(한도에 막히기 전에 정리하도록).
    const trimAt = session.usage.trimAt(config.contextTrimTokens, config.newChatSuggestTokens);
    if (trimAt) {
      const r = session.agent.trimOldToolResults(1);
      log.info(`긴 대화 정리: 입력 ${session.usage.lastPromptTokens}토큰 ≥ ${trimAt}, 툴 결과 ${r.count}개(${r.saved}자) 줄임`);
      if (r.count) {
        port.notice(
          `대화가 길어져 지난 턴의 툴 결과 ${r.count}개(약 ${r.saved.toLocaleString('ko-KR')}자)를 짧게 줄여 보냅니다. 필요하면 모델이 파일을 다시 읽습니다.`,
        );
      }
    }
    // 편집기에서 붙인 선택이 아직 선택되어 있으면, 현재 파일 정보에는 범위만 적고 글은 첨부로만 보낸다(두 번 보내지 않게).
    const ctx = turn.ctx && markAttachedSelection(turn.ctx, attached);
    return {
      session,
      sent: composeQuestion(turn.text, [ctx && formatEditorContext(ctx), attached.length > 0 && formatAttachments(attached)]),
      historyText: [turn.text, ctx && editorContextNote(ctx), attached.length > 0 && attachmentsNote(attached.map(attachmentLabel))]
        .filter(Boolean)
        .join('\n'),
    };
  }

  /** 실행: 모델·툴을 반복한다. 화면에는 글·툴 진행을, 실행 기록에는 요청·응답·툴 결과를 남긴다. */
  private async run(turn: Turn, session: Session, sent: string, historyText: string): Promise<void> {
    const { port, log, changes } = this.d;
    const { config } = session;
    const { convo } = turn;
    const runLog = this.d.runLog.of(convo);
    turn.log = runLog;
    runLog.startTurn(convo.turns, turn.text, sent, {
      model: config.model,
      harnessVersion: config.harnessVersion,
      skillsVersion: session.skillsVersion,
      ...(session.profile ? { profile: session.profile } : {}),
    });
    const toolStarted = new Map<string, number>();
    const chat = createModelRequest({
      session,
      runLog,
      tokens: this.d.tokens,
      log,
      port,
      userAgent: this.d.userAgent,
      onSend: () => {
        turn.requested = true;
      },
    });
    session.hooks.chat = chat;
    // 하위 에이전트의 진행: 화면은 subTool로 툴 이름·인자를 받아 "하위 에이전트 · 읽기 a.java"처럼 보인다.
    session.hooks.subToolStart = (c) =>
      port.post({ type: 'phase', text: `하위 에이전트: ${c.function.name}`, subTool: c.function.name, subArgs: c.function.arguments });
    session.hooks.subToolEnd = (c, result, isError) => {
      log.info(`하위 에이전트 툴 ${c.function.name} ${isError ? '오류' : '완료'}: ${c.function.arguments.slice(0, 200)}`);
      runLog.tool(c.id, c.function.name, 0, isError, result);
    };

    // 이번 질문이 처음 손대는 파일마다 손대기 전 상태를 남긴다(턴 단위 되돌리기).
    changes.beginTurn(convo.id, turn.historyTurn);
    turn.outcome = await session.agent.run(sent, {
      historyText,
      chat,
      tools: session.tools,
      maxIterations: config.maxIterations,
      maxToolResultChars: config.maxToolResultChars,
      signal: turn.handle.signal,
      events: {
        onTurnStart: () => port.post({ type: 'assistantStart' }),
        onDelta: (t) => port.post({ type: 'delta', text: t }),
        onTurnEnd: (_content, usage) => {
          if (session.usage.record(usage)) this.d.usage.post(convo);
          port.post({ type: 'assistantEnd', usage });
        },
        onSummary: (s) => {
          log.info(`대화 압축: 이번 턴을 요약으로 바꿈(${s.generated ? '자동 요약' : '모델 요약'}, ${s.input.length + s.output.length}자)`);
          port.post({ type: 'memory', input: s.input, output: s.output, generated: s.generated });
        },
        onToolStart: (c) => {
          toolStarted.set(c.id, Date.now());
          port.post({ type: 'phase', text: `${session.toolLabels[c.function.name] ?? c.function.name} 실행 중…` });
          port.post({ type: 'toolStart', id: c.id, name: c.function.name, args: c.function.arguments });
        },
        onToolEnd: (c, result, isError, display) => {
          log.info(`툴 ${c.function.name} ${isError ? '오류' : '완료'}: ${c.function.arguments.slice(0, 200)}`);
          runLog.tool(c.id, c.function.name, Date.now() - (toolStarted.get(c.id) ?? Date.now()), isError, result);
          port.post({ type: 'toolEnd', id: c.id, result: result.slice(0, 4000), isError, diff: display?.diff });
        },
        onRateLimit: (info) => port.post({ type: 'rateLimit', info }),
        onWait: (sec, reason) => port.notice(`${reason}. ${sec}초 기다렸다가 다시 시도합니다.`),
      },
    });
    if (turn.outcome === 'max_iterations') {
      port.notice(`반복 횟수 상한(${config.maxIterations}회)에 닿아 멈췄습니다. 이어서 하려면 "계속"이라고 보내세요.`);
    } else if (turn.outcome === 'aborted') {
      port.notice('중단했습니다.');
    }
    this.maybeSuggestNewChat(session);
  }

  /** 보낸 대화가 기준을 넘으면 새 대화를 권한다(대화마다 한 번). 기준은 세션 한도 안으로 낮춘다. */
  private maybeSuggestNewChat(session: Session): void {
    if (!this.d.state.isCurrent(session)) return;
    const at = session.usage.takeNewChatSuggestion(session.config.contextTrimTokens, session.config.newChatSuggestTokens);
    if (!at) return;
    this.d.log.info(`새 대화 권유: 마지막 요청 입력 ${session.usage.lastPromptTokens}토큰 ≥ ${at}`);
    this.d.port.post({ type: 'suggestNewChat', tokens: session.usage.lastPromptTokens, compression: session.agent.compress });
  }

  private fail(turn: Turn, e: unknown): void {
    const { port } = this.d;
    if (isAbortError(e)) {
      turn.outcome = 'aborted';
      port.notice('중단했습니다.');
      return;
    }
    this.d.log.error(`실패 (${Date.now() - turn.t0}ms): ${errorText(e)}`);
    // 한 번도 보내지 못하고 한도에 막혔으면(한도를 넘은 대화를 다시 열어 물은 경우) 질문을 입력창에 되돌린다.
    if (e instanceof ContextLimitError && !turn.requested) port.postRaw({ type: 'restoreInput', text: turn.text });
    port.post(errorMessage(e, this.d.tokens));
  }

  /** 마무리: 답변 중 표시를 끄고, 실행 기록을 닫고, 대화를 저장한다. */
  private finish(turn: Turn): void {
    const { port } = this.d;
    this.d.changes.endTurn();
    port.post({ type: 'phase', text: '' });
    port.post({ type: 'turnEnd', ms: Date.now() - turn.t0 });
    port.post({ type: 'busy', busy: false });
    turn.log?.end(turn.outcome, Date.now() - turn.t0);
    this.d.conversations.save(turn.convo, this.d.state.session);
    this.d.log.info(`끝 (${Date.now() - turn.t0}ms)`);
    turn.handle.end();
  }
}

/** 실패한 질문의 오류 말풍선. 고칠 수 있는 곳(설정·새 대화·토큰)이 있으면 버튼을 단다. */
function errorMessage(e: unknown, tokens: HostTokenSource): PanelMsg {
  const limited = e instanceof ContextLimitError;
  // 서버(프록시)가 권한 밖 요청이라고 막은 것. 대화 중에 권한이 바뀌었을 수 있으니 새 대화를 권한다.
  // 모델의 답을 막은 것(blockedCalls)은 거듭 막혀 멈춘 경우라 새 대화가 필요 없다(이 대화를 이어 가면 됨).
  const blocked = e instanceof LlmError && e.status === 403 && e.type === 'policy' && !e.blockedCalls;
  const authFailed = !blocked && e instanceof LlmError && !e.blockedCalls && (e.status === 401 || e.status === 403);
  return {
    type: 'error',
    text: blocked
      ? `서버가 권한 밖 요청이라 막았습니다: ${(e as LlmError).serverMessage ?? '사유 없음'}. 할 수 있는 일이 바뀌었을 수 있으니 새 대화로 다시 시작하세요.`
      : authFailed
        ? `서버가 인증을 거부했습니다(${(e as LlmError).status}). ${tokens.name}을(를) 확인하세요.`
        : errorText(e),
    ...(e instanceof SettingsError
      ? { action: 'openSettings', ...(e.key ? { query: settingId(e.key) } : {}) }
      : blocked || limited
        ? { action: 'newChat' }
        : authFailed
          ? { action: 'setToken', label: tokens.signInLabel }
          : {}),
  };
}
