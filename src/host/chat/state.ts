import { randomUUID } from 'node:crypto';
import type { Agent, ChatFn, Tool } from '../../core/agent';
import type { SystemPromptParts } from '../../core/harness';
import type { MessageRouter } from '../../core/messageRouter';
import type { PathGuard } from '../../core/pathGuard';
import type { RunLog } from '../../core/runlog';
import { Transcript, type SessionRecord } from '../../core/sessions';
import { TurnLock } from '../../core/turnLock';
import type { ChatMessage, ToolCall } from '../../core/types';
import { UsageMeter } from '../../core/usageMeter';
import type { AgentConfig } from '../config';
import type { Folder } from '../ide';

// 채팅 패널의 기능들이 같이 보는 상태와, 기능 하나의 모양.
// 상태마다 주인이 하나다: 지금 대화·세션·제안으로만 받을 파일·답변 중 잠금은 ChatState가 갖고,
// 기능들은 이것을 읽거나 정해진 메서드(switchTo)로만 바꾼다.

/** 화면에 떠 있는 대화. 첫 질문 전에도 있다(Session은 첫 질문 때 설정을 받아 만든다). */
export interface Conversation {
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
  };
  /** 대화 크기와 세션 한도(다시 연 대화는 저장해 둔 값으로 시작한다). 이 대화의 Session도 같은 것을 쓴다 */
  usage: UsageMeter;
  /** 실행 기록. 다시 연 대화는 필요할 때(실행 기록을 열거나 질문할 때) 파일에서 읽는다. */
  log?: RunLog;
  /** 실행 기록 중 파일에 쓴 이벤트 수 */
  logSaved: number;
  /** 이 대화가 시작할 때 쓴 업무 프로필 이름('' = 프로필 없이, 없으면 아직 모름). 대화 내내, 다시 열어도 같다 */
  profile?: string;
}

export function newConversation(): Conversation {
  return {
    id: `code-agent-${randomUUID()}`,
    title: '',
    createdAt: Date.now(),
    turns: 0,
    transcript: new Transcript(),
    usage: new UsageMeter(),
    logSaved: 0,
  };
}

/** 저장해 둔 대화를 다시 열 때의 대화 */
export function restoredConversation(r: SessionRecord): Conversation {
  return {
    id: r.id,
    title: r.title,
    createdAt: r.createdAt,
    turns: r.turns,
    transcript: new Transcript(r.transcript),
    restored: { history: r.history, summarized: r.summarized },
    usage: UsageMeter.fromSaved(r),
    logSaved: 0,
    ...(typeof r.profile === 'string' ? { profile: r.profile } : {}),
  };
}

/** 대화의 첫 질문 때 설정·하네스·툴을 받아 만든다. 대화를 바꾸면 버린다. */
export interface Session {
  /** 대화 ID(Conversation.id와 같다) */
  id: string;
  agent: Agent;
  config: AgentConfig;
  guard: PathGuard;
  folder: Folder;
  /** 시스템 프롬프트 재료(대화 압축을 켜고 끌 때 다시 만든다) */
  prompt: SystemPromptParts;
  /** 이 대화에서 쓰는 툴(로컬 툴 + load_skill + MCP 툴). 대화 내내 같다(서버 캐시). */
  tools: Tool[];
  skillsVersion?: string;
  /** 이 대화의 업무 프로필 이름(없으면 undefined) */
  profile?: string;
  /** 화면에 보일 MCP 툴 이름(title) */
  toolLabels: Record<string, string>;
  /** 대화 크기와 세션 한도(그 대화의 Conversation.usage와 같은 것) */
  usage: UsageMeter;
  /** 하위 에이전트가 질문마다 이어 쓰는 것(모델 요청 함수, 진행 표시·실행 기록) */
  hooks: {
    chat?: ChatFn;
    subToolStart?(call: ToolCall): void;
    subToolEnd?(call: ToolCall, result: string, isError: boolean): void;
  };
}

/** 패널 위쪽의 모델·설정 출처 표시 */
export function statusMessage(s: Session): Record<string, unknown> {
  const c = s.config;
  return { type: 'status', model: c.model, source: c.source, harnessVersion: c.harnessVersion, toolLabels: s.toolLabels };
}

/** 지금 대화의 상태. 대화를 바꿀 때는 switchTo로만 바꾼다(세션·제안으로만 받을 파일도 같이 비운다). */
export class ChatState {
  convo: Conversation = newConversation();
  /** 지금 대화의 세션(첫 질문 전이면 없음) */
  session?: Session;
  /** 이 대화에서 "제안으로만 받기"를 고른 파일 */
  readonly suggestOnly = new Set<string>();
  /** 답변 중인지·멈춤·끝나기 기다리기(대화를 바꾸기 전에 기다린다) */
  readonly turn = new TurnLock();

  switchTo(convo: Conversation): void {
    this.convo = convo;
    this.session = undefined;
    this.suggestOnly.clear();
  }

  /** 이 세션이 아직 화면의 대화 것인지(대화를 바꾼 뒤 늦게 끝난 일이 화면을 건드리지 않게) */
  isCurrent(session: Session): boolean {
    return this.session === session;
  }
}

/** 패널 기능 하나: 자기가 맡은 패널 메시지를 등록한다(메시지 하나는 한 기능만 맡는다. 겹치면 등록할 때 오류). */
export interface ChatFeature {
  register(router: MessageRouter): void;
}
