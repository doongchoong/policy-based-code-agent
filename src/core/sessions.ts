// 대화 목록(새 대화·바꾸기·삭제)의 저장소. vscode에 의존하지 않는다: 폴더 위치만 호스트가 정한다.
//   VS Code  : 워크스페이스별 확장 저장 폴더(context.storageUri)/sessions
//   이클립스 : 플러그인 상태 폴더/워크스페이스/sessions
// 대화 하나가 파일 하나(<id>.json)이고, 목록은 index.json에 따로 둔다(목록을 열 때 큰 파일을 다 읽지 않게).
// 실행 기록은 <id>.log.jsonl에 한 줄씩 덧붙인다(실행 기록 화면을 열 때만 읽는다).
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseRunEvent, type RunEvent } from './runlog';
import type { ChatMessage } from './types';

/** 화면으로 보낸 메시지 하나(그대로 다시 보내면 같은 화면이 된다) */
export type TranscriptItem = Record<string, unknown> & { type: string };

export interface SessionRecord {
  version: 1;
  /** 대화 ID. 세션 헤더로도 보낸다(다시 열어도 서버 로그가 한 대화로 이어진다). */
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  /** 질문 수 */
  turns: number;
  /** 모델에 이어 보낼 기록(시스템 프롬프트는 빼고 저장한다. 다시 열 때 지금 설정으로 만든다) */
  history: ChatMessage[];
  /** 대화 압축으로 요약한 턴이 기록에 있는지 */
  summarized: boolean;
  /** 마지막 대화 크기(토큰). 다시 열 때 사용량을 바로 보여 주고, 세션 한도를 넘은 대화면 보내지 않는 데 쓴다 */
  contextTokens?: number;
  /** 저장할 때의 세션 한도(토큰)와 출처. 다시 열면 질문하기 전에도 %를 보여 주고 한도를 넘었는지 미리 본다 */
  contextWindow?: number;
  contextSource?: 'policy' | 'setting' | 'model';
  /** 이 대화가 시작할 때 쓴 업무 프로필 이름('' = 프로필 없이). 다시 열면 그 프로필로 이어 간다. 없으면 지금 고른 것 */
  profile?: string;
  /** 화면 기록 */
  transcript: TranscriptItem[];
}

export interface SessionSummary {
  id: string;
  title: string;
  updatedAt: number;
  turns: number;
}

export interface KeepPolicy {
  /** 남겨 둘 대화 수. 0이면 저장하지 않고, 저장해 둔 대화도 지운다. */
  maxCount: number;
  /** 마지막으로 쓴 지 이 날짜가 지나면 지운다. 0이면 기간 제한 없음 */
  maxDays: number;
}

export const DEFAULT_KEEP: KeepPolicy = { maxCount: 50, maxDays: 30 };
const TITLE_MAX = 40;
const DAY_MS = 86_400_000;
const INDEX = 'index.json';

/** 화면에서 온 ID는 파일 이름이 되므로 글자를 제한한다(경로 이동 방지). */
export function isSessionId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(id);
}

/** 첫 질문의 첫 줄로 제목을 만든다. */
export function titleFrom(question: string): string {
  const line = question.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  const t = line.replace(/\s+/g, ' ');
  if (!t) return '제목 없는 대화';
  const chars = [...t];
  return chars.length > TITLE_MAX ? `${chars.slice(0, TITLE_MAX).join('').trimEnd()}…` : t;
}

/** 화면 기록에 남길 메시지. 진행 표시·연결 상태처럼 그때뿐인 것은 뺀다. */
const RECORDED = new Set([
  'user',
  'todos',
  'delta',
  'assistantEnd',
  'toolStart',
  'toolEnd',
  'checkout',
  'checkoutResolved',
  'runConfirm',
  'runConfirmResolved',
  'notice',
  'error',
  'memory',
  'turnEnd',
]);

/** 호스트가 화면으로 보내는 메시지를 모은다. 이어지는 delta는 하나로 합친다. */
export class Transcript {
  readonly items: TranscriptItem[];

  constructor(items: TranscriptItem[] = []) {
    this.items = items.map((m) => ({ ...m }));
  }

  record(msg: Record<string, unknown>): void {
    const type = msg.type;
    if (typeof type !== 'string' || !RECORDED.has(type)) return;
    const last = this.items.at(-1);
    if (type === 'delta' && last?.type === 'delta') {
      last.text = String(last.text ?? '') + String(msg.text ?? '');
      return;
    }
    this.items.push({ ...msg, type });
  }

  get length(): number {
    return this.items.length;
  }

  /** 기록의 turn번째 질문(user 메시지의 turn 값)부터 뒤를 지운다(턴 단위 되돌리기). 그 질문 말풍선을 돌려준다. */
  cutAtTurn(turn: number): TranscriptItem | undefined {
    const i = this.items.findIndex((m) => m.type === 'user' && m.turn === turn);
    if (i < 0) return undefined;
    return this.items.splice(i)[0];
  }
}

function writeAtomic(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, data, 'utf8');
  fs.renameSync(tmp, file);
}

function summaryOf(r: SessionRecord): SessionSummary {
  return { id: r.id, title: r.title, updatedAt: r.updatedAt, turns: r.turns };
}

function isRecord(v: unknown): v is SessionRecord {
  const r = v as SessionRecord;
  return (
    !!r &&
    typeof r === 'object' &&
    isSessionId(r.id) &&
    typeof r.title === 'string' &&
    typeof r.updatedAt === 'number' &&
    Array.isArray(r.history) &&
    Array.isArray(r.transcript)
  );
}

export class SessionStore {
  constructor(readonly dir: string) {}

  private file(id: string, ext = '.json'): string {
    if (!isSessionId(id)) throw new Error(`잘못된 대화 ID: ${String(id).slice(0, 40)}`);
    return path.join(this.dir, `${id}${ext}`);
  }

  /** 실행 기록 덧붙이기(한 줄에 이벤트 하나) */
  appendLog(id: string, events: RunEvent[]): void {
    if (!events.length) return;
    fs.mkdirSync(this.dir, { recursive: true });
    fs.appendFileSync(this.file(id, '.log.jsonl'), events.map((e) => `${JSON.stringify(e)}\n`).join(''), 'utf8');
  }

  readLog(id: string): RunEvent[] {
    let text: string;
    try {
      text = fs.readFileSync(this.file(id, '.log.jsonl'), 'utf8');
    } catch {
      return [];
    }
    return text.split('\n').flatMap((l) => {
      const e = l.trim() ? parseRunEvent(l) : undefined;
      return e ? [e] : [];
    });
  }

  private removeFiles(id: string): void {
    fs.rmSync(this.file(id), { force: true });
    fs.rmSync(this.file(id, '.log.jsonl'), { force: true });
  }

  /** 최근에 쓴 순서 */
  list(): SessionSummary[] {
    let items: SessionSummary[] | undefined;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.dir, INDEX), 'utf8')) as unknown;
      if (Array.isArray(raw)) items = raw.filter((x): x is SessionSummary => isSessionId(x?.id) && typeof x?.updatedAt === 'number');
    } catch {
      items = undefined;
    }
    if (!items) items = this.rebuildIndex();
    return items.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  load(id: string): SessionRecord | undefined {
    try {
      const r = JSON.parse(fs.readFileSync(this.file(id), 'utf8')) as unknown;
      return isRecord(r) ? r : undefined;
    } catch {
      return undefined;
    }
  }

  save(r: SessionRecord): void {
    fs.mkdirSync(this.dir, { recursive: true });
    writeAtomic(this.file(r.id), JSON.stringify(r));
    const items = this.list().filter((x) => x.id !== r.id);
    items.push(summaryOf(r));
    this.writeIndex(items);
  }

  /** 지웠으면 true. 되돌릴 수 없다. */
  delete(id: string): boolean {
    const existed = fs.existsSync(this.file(id));
    this.removeFiles(id);
    const items = this.list();
    const rest = items.filter((x) => x.id !== id);
    if (rest.length !== items.length) this.writeIndex(rest);
    return existed;
  }

  /** 보관 기준을 넘는 대화를 지운다. keepId(지금 대화)는 남긴다. 지운 ID를 돌려준다. */
  prune(policy: KeepPolicy, now = Date.now(), keepId?: string): string[] {
    const items = this.list();
    const removed: string[] = [];
    items.forEach((x, i) => {
      if (x.id === keepId && policy.maxCount > 0) return;
      const tooOld = policy.maxDays > 0 && now - x.updatedAt > policy.maxDays * DAY_MS;
      if (tooOld || i >= policy.maxCount) removed.push(x.id);
    });
    if (!removed.length) return removed;
    for (const id of removed) this.removeFiles(id);
    this.writeIndex(items.filter((x) => !removed.includes(x.id)));
    return removed;
  }

  private writeIndex(items: SessionSummary[]): void {
    fs.mkdirSync(this.dir, { recursive: true });
    writeAtomic(path.join(this.dir, INDEX), JSON.stringify(items));
  }

  /** index.json이 없거나 깨졌으면 대화 파일을 읽어 다시 만든다. */
  private rebuildIndex(): SessionSummary[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    const items: SessionSummary[] = [];
    for (const name of names) {
      if (!name.endsWith('.json') || name === INDEX) continue;
      const r = this.load(name.slice(0, -5));
      if (r) items.push(summaryOf(r));
    }
    if (items.length) this.writeIndex(items);
    return items;
  }
}
