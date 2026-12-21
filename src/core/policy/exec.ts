// 실행 권한의 판단. 값을 받아 할 일만 돌려주는 순수 함수만 둔다(프로세스를 띄우는 일은 host/exec.ts가 한다).
// 규칙은 docs/server-spec.md 12장을 따른다. 바꿀 때는 그 장과 test/exec.test.ts를 같이 고친다.

import type { EditMode } from './edit';

/**
 * PC 실행의 단계. 뒤로 갈수록 모델이 더 많이 정한다.
 * off    : 실행 툴이 없다(기본, 원격 설정이 없을 때도)
 * tasks  : 원격 설정에 등록한 작업의 이름만 고른다
 * command: 허용한 프로그램으로 시작하는 명령을 모델이 직접 쓴다(언제나 개발자가 확인)
 */
export const EXEC_LEVELS = ['off', 'tasks', 'command'] as const;
export type ExecLevel = (typeof EXEC_LEVELS)[number];
export const isExecLevel = (v: unknown): v is ExecLevel => typeof v === 'string' && (EXEC_LEVELS as readonly string[]).includes(v);

/** 원격 설정에 등록한 작업 하나 */
export interface ExecTask {
  /** 모델이 고르는 이름 */
  name: string;
  /** 모델이 읽는 설명 */
  description: string;
  /** 돌릴 명령. 서버가 준 글이라 셸로 돌린다 */
  command: string;
  /** 필요한 도구(PATH에서 찾을 프로그램). 하나라도 없으면 이 작업을 모델에게 보여 주지 않는다 */
  requires: string[];
  /** 시간 한도(초). 없으면 ExecPolicy.timeoutSec */
  timeoutSec?: number;
}

export interface ExecPolicy {
  level: ExecLevel;
  tasks: ExecTask[];
  /** command 단계에서 부를 수 있는 프로그램 */
  allow: string[];
  /** 기본 시간 한도(초) */
  timeoutSec: number;
  /** always면 작업 모드와 상관없이 매번 묻는다 */
  confirm?: 'always';
}

export const DEFAULT_EXEC_TIMEOUT_SEC = 300;
export const EXEC_OFF: Readonly<ExecPolicy> = Object.freeze({ level: 'off', tasks: [], allow: [], timeoutSec: DEFAULT_EXEC_TIMEOUT_SEC });

/** 작업 이름: 모델이 그대로 넘기므로 짧고 단순하게 */
export const TASK_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isPositive = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
const isTextList = (v: unknown): v is string[] => Array.isArray(v) && v.every(isText);
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * 원격 설정의 exec 값이 규격(docs/remote-config.schema.json)에 맞는지. 맞으면 undefined, 아니면 무엇이 틀렸는지.
 * 모르는 하위 키는 무시한다(원격 설정의 다른 키와 같다).
 */
export function execValueProblem(v: unknown): string | undefined {
  if (!isObject(v)) return '객체여야 함';
  if (!isExecLevel(v.level)) return `level은 ${EXEC_LEVELS.join(', ')} 가운데 하나여야 함`;
  if ('tasks' in v) {
    if (!Array.isArray(v.tasks)) return 'tasks는 목록이어야 함';
    const seen = new Set<string>();
    for (const [i, t] of v.tasks.entries()) {
      if (!isObject(t)) return `tasks[${i}]는 객체여야 함`;
      if (typeof t.name !== 'string' || !TASK_NAME.test(t.name)) return `tasks[${i}].name은 영문·숫자·_.-로 된 64자 이하 이름이어야 함`;
      if (seen.has(t.name)) return `tasks의 이름 ${t.name}이 겹침`;
      seen.add(t.name);
      if (!isText(t.command)) return `tasks[${i}].command는 빈 글이 아니어야 함`;
      if ('description' in t && typeof t.description !== 'string') return `tasks[${i}].description은 글이어야 함`;
      if ('requires' in t && !isTextList(t.requires)) return `tasks[${i}].requires는 빈 글이 없는 글 목록이어야 함`;
      if ('timeoutSec' in t && !isPositive(t.timeoutSec)) return `tasks[${i}].timeoutSec은 양수여야 함`;
    }
  }
  if ('allow' in v && !isTextList(v.allow)) return 'allow는 빈 글이 없는 글 목록이어야 함';
  if ('timeoutSec' in v && !isPositive(v.timeoutSec)) return 'timeoutSec은 양수여야 함';
  if ('confirm' in v && v.confirm !== 'always') return 'confirm은 always여야 함';
  return undefined;
}

/** execValueProblem을 통과한 값을 ExecPolicy로 만든다. */
export function readExecPolicy(v: unknown): ExecPolicy {
  if (execValueProblem(v) !== undefined) return { ...EXEC_OFF, tasks: [], allow: [] };
  const o = v as Record<string, unknown>;
  const tasks = Array.isArray(o.tasks)
    ? (o.tasks as Array<Record<string, unknown>>).map((t) => ({
        name: t.name as string,
        description: typeof t.description === 'string' ? t.description.trim() : '',
        command: (t.command as string).trim(),
        requires: Array.isArray(t.requires) ? [...new Set(t.requires as string[])] : [],
        ...(isPositive(t.timeoutSec) ? { timeoutSec: t.timeoutSec } : {}),
      }))
    : [];
  return {
    level: o.level as ExecLevel,
    tasks,
    allow: Array.isArray(o.allow) ? [...new Set(o.allow as string[])] : [],
    timeoutSec: isPositive(o.timeoutSec) ? o.timeoutSec : DEFAULT_EXEC_TIMEOUT_SEC,
    ...(o.confirm === 'always' ? { confirm: 'always' as const } : {}),
  };
}

// ---------- 실행 확인 ----------

/**
 * 무엇을 돌리는지.
 * task   : 등록한 작업(명령은 서버가 정함)
 * command: 모델이 쓴 명령
 * mcp    : 시험 실행 MCP 툴(readOnlyHint가 true가 아닌 툴)
 */
export type RunKind = 'task' | 'command' | 'mcp';

/**
 * 돌리기 전에 개발자에게 물을지.
 * - confirm: always(서버 정책)면 모드와 상관없이 묻는다.
 * - 자동 모드는 개발자가 고치고·저장하고·돌리는 것까지 맡긴 모드라 묻지 않는다. 모델이 쓴 명령도 같다.
 *   확장의 확인은 정직한 확장을 위한 안전벨트이고, 실제로 막는 곳은 서버(게이트웨이, 실행 권한)다.
 * - 제안만·검토 모드: 등록 작업과 시험 실행 MCP 툴은 개발자가 보고 반영·저장한 코드로 도니 묻지 않고,
 *   모델이 쓴 명령은 묻는다.
 */
export function needsRunConfirm(kind: RunKind, mode: EditMode, confirm?: 'always'): boolean {
  if (confirm === 'always') return true;
  if (mode === 'auto') return false;
  return kind === 'command';
}

// ---------- 명령 단계 ----------

/** 모델이 쓴 명령에서 받지 않는 글자: 셸 기호(이어 붙이기·돌려 보내기·바꿔 넣기), 윈도 cmd의 변수·이스케이프 */
const SHELL_CHARS = /[&|;<>`$()^%!\r\n\u0000]/;

/**
 * 모델이 쓴 명령을 프로그램과 인자로 나눈다. 셸을 거치지 않고 돌리므로 셸 기호는 받지 않는다
 * (윈도의 .cmd·.bat은 셸을 거쳐야 돌아서, 기호가 있으면 주입 구멍이 된다).
 * 빈칸이 든 인자는 "…" 또는 '…'로 묶는다. 인자 안에 따옴표 글자는 쓸 수 없다.
 */
export function splitCommand(command: string): { argv: string[] } | { problem: string } {
  const text = command.trim();
  if (!text) return { problem: '명령이 비어 있습니다.' };
  const bad = text.match(SHELL_CHARS);
  if (bad) return { problem: `셸 기호(${JSON.stringify(bad[0])})는 쓸 수 없습니다. 명령 하나만 쓰세요(이어 붙이기·돌려 보내기·변수 없이).` };
  const argv: string[] = [];
  let cur = '';
  let quote: '"' | "'" | undefined;
  let has = false;
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = undefined;
      else if (ch === '"' || ch === "'") return { problem: '인자 안에 따옴표 글자는 쓸 수 없습니다.' };
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) argv.push(cur);
      cur = '';
      has = false;
    } else {
      cur += ch;
    }
  }
  if (quote) return { problem: '따옴표가 닫히지 않았습니다.' };
  if (has || cur) argv.push(cur);
  return argv.length ? { argv } : { problem: '명령이 비어 있습니다.' };
}

/** 윈도에서 프로그램 이름 끝에 붙어도 같은 것으로 보는 확장자 */
const WIN_EXT = /\.(exe|cmd|bat|com)$/i;

/**
 * 프로그램이 허용 목록에 있는지. 글자 그대로 같아야 한다(make를 허용해도 /usr/bin/make나 ./make는 다른 것).
 * 윈도는 대소문자를 가리지 않고, 끝의 .exe·.cmd·.bat·.com은 떼고 견준다.
 */
export function programAllowed(program: string, allow: readonly string[], windows: boolean): boolean {
  const norm = (s: string) => (windows ? s.replace(WIN_EXT, '').replace(/\\/g, '/').toLowerCase() : s);
  const p = norm(program);
  return allow.some((a) => norm(a) === p);
}

/**
 * '도구가 없다'는 실패인지. 셸로 돌린 작업은 종료 코드로(POSIX 셸 127, 윈도 cmd 9009),
 * 셸 없이 돌린 명령은 띄우지 못한 오류(ENOENT)로 안다.
 */
export function isMissingTool(r: { exitCode: number | null; spawnError?: string }, shell: boolean, windows: boolean): boolean {
  if (r.spawnError === 'ENOENT') return true;
  if (!shell) return false;
  return r.exitCode === (windows ? 9009 : 127);
}
