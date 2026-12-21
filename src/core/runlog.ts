// 실행 기록: 모델에 무엇을 보내고 무엇을 받았는지. vscode에 의존하지 않는다.
//
// 서버가 대화를 기억하지 않아 요청마다 지난 대화 전체를 다시 보낸다. 요청마다 전체를 저장하면
// 같은 내용이 요청 수만큼 쌓이므로, 내용은 한 번만 남기고 요청은 "무엇으로 이루어졌는지"만 적는다.
//   { same: k }      이전 요청의 같은 자리 메시지 k개와 같음
//   { user: turn }   그 턴의 질문(turn 이벤트의 sent)
//   { response: n }  n번 요청의 응답(response 이벤트)으로 만든 assistant 메시지
//   { tool: id }     그 툴 호출의 결과(tool 이벤트의 result)
//   메시지 그대로    위 어디에도 없는 내용(시스템 프롬프트, 대화 압축 요약, 중단 표시 등)
// 볼 때 rebuildRequest로 실제로 보낸 messages를 다시 만든다.
import { assistantMessage } from './agent';
import type { ChatMessage, ToolCall, ToolSpec, Usage } from './types';

export type Part = ChatMessage | { same: number } | { user: number } | { response: number } | { tool: string };

export type RunEvent =
  /** 질문 하나의 시작. text는 화면 말풍선의 글, sent는 모델에 보낸 user 메시지(현재 파일 정보 포함) */
  | {
      k: 'turn';
      t: number;
      turn: number;
      text: string;
      sent: string;
      model?: string;
      harnessVersion?: string;
      skillsVersion?: string;
      /** 업무 프로필 이름 */
      profile?: string;
    }
  /** 모델 요청. tools는 이전 요청과 다를 때만 */
  | { k: 'request'; t: number; turn: number; n: number; parts: Part[]; total: number; tools?: ToolSpec[] }
  | {
      k: 'response';
      t: number;
      turn: number;
      n: number;
      ms: number;
      content: string;
      toolCalls: ToolCall[];
      usage?: Usage;
      error?: string;
    }
  /** 툴 실행. result는 모델에게 돌려준 글(길이 제한을 적용한 것) */
  | { k: 'tool'; t: number; turn: number; id: string; name: string; ms: number; isError: boolean; result: string }
  | { k: 'end'; t: number; turn: number; outcome: string; ms: number };

export type TurnMeta = Pick<Extract<RunEvent, { k: 'turn' }>, 'model' | 'harnessVersion' | 'skillsVersion' | 'profile'>;

const isMessage = (p: Part): p is ChatMessage => 'role' in p;
const sameCount = (parts: Part[]) => parts.reduce((s, p) => s + ('same' in p ? p.same : 0), 0);

/** 기록을 처음부터 읽으며 참조를 풀 수 있게 내용을 모아 둔다. */
class Resolver {
  private readonly users = new Map<number, string>();
  private readonly responses = new Map<number, ChatMessage>();
  private readonly tools = new Map<string, string>();
  prev: ChatMessage[] = [];
  prevTools: ToolSpec[] = [];

  /** 요청 이벤트면 그 요청의 messages를 돌려준다. */
  feed(e: RunEvent): ChatMessage[] | undefined {
    switch (e.k) {
      case 'turn':
        this.users.set(e.turn, e.sent);
        return undefined;
      case 'response':
        if (!e.error) this.responses.set(e.n, assistantMessage(e.content, e.toolCalls));
        return undefined;
      case 'tool':
        this.tools.set(e.id, e.result);
        return undefined;
      case 'request': {
        const out: ChatMessage[] = [];
        for (const p of e.parts) {
          if (isMessage(p)) out.push(p);
          else if ('same' in p) out.push(...this.prev.slice(out.length, out.length + p.same));
          else if ('user' in p) out.push({ role: 'user', content: this.users.get(p.user) ?? '' });
          else if ('response' in p) out.push(this.responses.get(p.response) ?? { role: 'assistant', content: '' });
          else out.push({ role: 'tool', tool_call_id: p.tool, content: this.tools.get(p.tool) ?? '' });
        }
        this.prev = out;
        if (e.tools) this.prevTools = e.tools;
        return out;
      }
      default:
        return undefined;
    }
  }

  userOf(turn: number): string | undefined {
    return this.users.get(turn);
  }
  responseOf(n: number): ChatMessage | undefined {
    return this.responses.get(n);
  }
  toolOf(id: string): string | undefined {
    return this.tools.get(id);
  }
}

const same = (a: ChatMessage, b: ChatMessage) => a === b || JSON.stringify(a) === JSON.stringify(b);

export class RunLog {
  readonly events: RunEvent[] = [];
  /** 새로 쌓인 이벤트를 알린다(불러온 기록은 알리지 않는다). */
  onEvent?: (e: RunEvent) => void;
  private readonly r = new Resolver();
  private turnNo = 0;
  private n = 0;

  /** events: 저장해 둔 기록(다시 연 대화). 이어서 쌓을 때도 같은 내용은 다시 남기지 않는다. */
  constructor(events: RunEvent[] = []) {
    for (const e of events) this.push(e, false);
  }

  private push(e: RunEvent, notify = true): void {
    this.events.push(e);
    this.r.feed(e);
    if (e.k === 'request') this.n = Math.max(this.n, e.n);
    this.turnNo = Math.max(this.turnNo, e.turn);
    if (notify) this.onEvent?.(e);
  }

  startTurn(turn: number, text: string, sent: string, meta: TurnMeta = {}): void {
    this.push({ k: 'turn', t: Date.now(), turn, text, sent, ...meta });
  }

  /** 모델 요청을 남기고 요청 번호를 돌려준다. */
  request(messages: ChatMessage[], tools: ToolSpec[]): number {
    const prev = this.r.prev;
    const parts: Part[] = [];
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (i < prev.length && same(prev[i], m)) {
        const last = parts.at(-1);
        if (last && 'same' in last) last.same++;
        else parts.push({ same: 1 });
        continue;
      }
      parts.push(this.refOf(m) ?? structuredClone(m));
    }
    const n = this.n + 1;
    const toolsChanged = JSON.stringify(tools) !== JSON.stringify(this.r.prevTools);
    this.push({
      k: 'request',
      t: Date.now(),
      turn: this.turnNo,
      n,
      parts,
      total: messages.length,
      ...(toolsChanged ? { tools: structuredClone(tools) } : {}),
    });
    return n;
  }

  /** 기록에 이미 있는 내용이면 그것을 가리키는 참조 */
  private refOf(m: ChatMessage): Part | undefined {
    if (m.role === 'user' && this.r.userOf(this.turnNo) === m.content) return { user: this.turnNo };
    if (m.role === 'tool' && this.r.toolOf(m.tool_call_id) === m.content) return { tool: m.tool_call_id };
    if (m.role === 'assistant') {
      // 보통 바로 앞 응답이다. 최근 것부터 찾는다.
      for (let k = this.n; k > 0 && k > this.n - 50; k--) {
        const a = this.r.responseOf(k);
        if (a && same(a, m)) return { response: k };
      }
    }
    return undefined;
  }

  response(n: number, ms: number, r: { content?: string; toolCalls?: ToolCall[]; usage?: Usage; error?: string }): void {
    this.push({
      k: 'response',
      t: Date.now(),
      turn: this.turnNo,
      n,
      ms,
      content: r.content ?? '',
      toolCalls: (r.toolCalls ?? []).map((c) => structuredClone(c)),
      ...(r.usage ? { usage: r.usage } : {}),
      ...(r.error ? { error: r.error } : {}),
    });
  }

  tool(id: string, name: string, ms: number, isError: boolean, result: string): void {
    this.push({ k: 'tool', t: Date.now(), turn: this.turnNo, id, name, ms, isError, result });
  }

  end(outcome: string, ms: number): void {
    this.push({ k: 'end', t: Date.now(), turn: this.turnNo, outcome, ms });
  }
}

/** n번 요청에 실제로 보낸 messages와 tools를 기록에서 다시 만든다. */
export function rebuildRequest(
  events: RunEvent[],
  n: number,
): { messages: ChatMessage[]; tools: ToolSpec[]; fresh: boolean[] } | undefined {
  const r = new Resolver();
  for (const e of events) {
    const messages = r.feed(e);
    if (messages && e.k === 'request' && e.n === n) {
      // fresh[i]: 이전 요청의 같은 자리와 다른(이 요청에서 새로 보인) 메시지인지
      const fresh = e.parts.flatMap((p) => ('same' in p ? Array<boolean>(p.same).fill(false) : [true]));
      return { messages, tools: r.prevTools, fresh };
    }
  }
  return undefined;
}

/** 화면 목록용. 요청은 메시지 대신 개수만 싣는다(전체 프롬프트는 rebuildRequest로 따로). */
export type RunListEvent =
  | Exclude<RunEvent, { k: 'request' }>
  | { k: 'request'; t: number; turn: number; n: number; total: number; added: number; tools?: number };

export function toListEvent(e: RunEvent): RunListEvent {
  if (e.k !== 'request') return e;
  return {
    k: 'request',
    t: e.t,
    turn: e.turn,
    n: e.n,
    total: e.total,
    added: e.total - sameCount(e.parts),
    ...(e.tools ? { tools: e.tools.length } : {}),
  };
}

/** 저장 파일(JSON Lines)의 한 줄을 읽는다. 깨진 줄은 버린다. */
export function parseRunEvent(line: string): RunEvent | undefined {
  try {
    const e = JSON.parse(line) as RunEvent;
    return e && typeof e === 'object' && typeof e.k === 'string' && typeof e.turn === 'number' ? e : undefined;
  } catch {
    return undefined;
  }
}
