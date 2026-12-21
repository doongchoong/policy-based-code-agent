// 실행 툴(run_task)과 시험 실행 MCP 툴의 확인. 규칙은 core/policy/exec.ts, 문서는 docs/server-spec.md 12장.

import * as fs from 'node:fs';
import type { Tool } from '../core/agent';
import type { PathGuard } from '../core/pathGuard';
import type { EditMode } from '../core/policy/edit';
import { isMissingTool, needsRunConfirm, programAllowed, splitCommand, type ExecPolicy, type ExecTask, type RunKind } from '../core/policy/exec';
import { formatRunReport, mergeJUnit, parseJUnit, type RunStatus } from '../core/runOutput';
import type { ChangeSet } from './changeSet';
import { childEnv, commandSpec, findProgram, readJUnitReports, runProcess, type ProcessRunner, type ProcessSpec } from './exec';
import type { RunAnswer, RunRequest } from './runConfirm';

export const RUN_TOOL = 'run_task';

const WIN = process.platform === 'win32';

/** 실행 확인을 묻는 쪽(RunConfirmPrompter) */
export interface RunConfirmer {
  ask(req: RunRequest, signal: AbortSignal): Promise<RunAnswer>;
}

export interface RunToolContext {
  root: string;
  guard: PathGuard;
  /** availableExec로 거른 실행 권한(도구가 없는 작업·프로그램은 빠져 있다) */
  exec: ExecPolicy;
  changes: Pick<ChangeSet, 'list' | 'saveApplied'>;
  confirm: RunConfirmer;
  /** 지금 작업 모드(정책을 씌운 값). 돌릴 때마다 읽는다 */
  mode: () => EditMode;
  /** 결과 글의 최대 글자 수 */
  maxChars: number;
  /** 개발자에게 알린다(패널의 알림 줄) */
  notify: (text: string) => void;
  /** 시험이 바꿔 끼운다 */
  runner?: ProcessRunner;
  /** 시험이 바꿔 끼운다 */
  find?: (name: string) => string | undefined;
}

/** 확인을 묻는 까닭(카드에 보인다) */
function confirmReason(confirm: ExecPolicy['confirm']): string {
  // 묻는 때는 둘뿐이다: 정책이 confirm: always일 때, 제안만·검토 모드에서 모델이 쓴 명령일 때(needsRunConfirm).
  return confirm === 'always' ? '조직 정책이 실행마다 확인하게 했습니다.' : '모델이 쓴 명령이라 실행마다 확인합니다(자동 모드는 묻지 않습니다).';
}

const SAVE_REASON = '모델이 고치고 저장하지 않은 파일이 있습니다. 디스크의 파일로 돌기 때문에 저장해야 들어갑니다. 수정을 확인하세요.';

function declined(answer: RunAnswer): string {
  return answer === 'timeout'
    ? `${JSON.stringify({ status: 'not_run', reason: 'no_answer' })}\n개발자가 답하지 않아 돌리지 않았습니다. 같은 실행을 바로 다시 요청하지 말고, 돌려도 되는지 개발자에게 물으세요.`
    : `${JSON.stringify({ status: 'not_run', reason: 'declined' })}\n개발자가 돌리지 않기로 했습니다. 같은 실행을 바로 다시 요청하지 말고, 이유를 묻거나 다른 방법을 찾으세요.`;
}

/**
 * 원격 설정의 실행 권한에서 PC에 도구가 없는 것을 뺀다. tasks 단계는 requires가 하나라도 없는 작업을,
 * command 단계는 찾을 수 없는 프로그램을 뺀다. missing은 개발자에게 알릴 목록.
 */
export function availableExec(
  exec: ExecPolicy,
  find: (name: string) => string | undefined,
): { exec: ExecPolicy; missing: Array<{ what: string; tools: string[] }> } {
  const missing: Array<{ what: string; tools: string[] }> = [];
  if (exec.level === 'tasks') {
    const tasks = exec.tasks.filter((t) => {
      const lack = t.requires.filter((r) => !find(r));
      if (lack.length) missing.push({ what: `작업 ${t.name}`, tools: lack });
      return !lack.length;
    });
    return { exec: { ...exec, tasks }, missing };
  }
  if (exec.level === 'command') {
    const lack = exec.allow.filter((a) => !find(a));
    if (lack.length) missing.push({ what: '명령 실행', tools: lack });
    return { exec: { ...exec, allow: exec.allow.filter((a) => !lack.includes(a)) }, missing };
  }
  return { exec, missing };
}

/** 모델에게 보여 줄 수 있는 것이 있으면 툴을, 없으면 undefined */
export function createRunTool(ctx: RunToolContext): Tool | undefined {
  const { exec } = ctx;
  if (exec.level === 'tasks' && exec.tasks.length) return taskTool(ctx);
  if (exec.level === 'command' && exec.allow.length) return commandTool(ctx);
  return undefined;
}

const COMMON =
  '디스크의 파일로 돈다. 고치고 저장하지 않은 파일이 있으면 개발자에게 저장하고 돌릴지 묻는다. 결과는 첫 줄의 JSON(status, exit_code)과 실패한 테스트, 출력 끝부분이다. 실패하면 원인을 고친 뒤 다시 돌린다. 도구를 찾지 못했다는 결과면 다시 돌리지 말고 개발자에게 알린다.';

function taskTool(ctx: RunToolContext): Tool {
  const tasks = ctx.exec.tasks;
  const list = tasks.map((t) => `- ${t.name}: ${t.description || t.command}`).join('\n');
  return {
    name: RUN_TOOL,
    description: `조직이 등록한 작업(빌드·테스트)을 개발자 PC의 작업 폴더에서 돌린다. 쓸 수 있는 작업:\n${list}\n${COMMON}`,
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', enum: tasks.map((t) => t.name), description: '돌릴 작업 이름' } },
      required: ['name'],
    },
    run: async (args, signal) => {
      const name = typeof args.name === 'string' ? args.name : '';
      const task = tasks.find((t) => t.name === name);
      if (!task) throw new Error(`없는 작업입니다: ${name || '(이름 없음)'}. 쓸 수 있는 작업: ${tasks.map((t) => t.name).join(', ')}`);
      return runOne(ctx, 'task', { task: task.name }, task.command, { ...specBase(ctx, task), command: task.command, shell: true }, `작업 ${task.name}`, task.name, undefined, signal);
    },
  };
}

function commandTool(ctx: RunToolContext): Tool {
  const allow = ctx.exec.allow;
  return {
    name: RUN_TOOL,
    description:
      `개발자 PC에서 명령 한 줄을 돌린다. 부를 수 있는 프로그램: ${allow.join(', ')}. ` +
      '셸을 거치지 않으므로 셸 기호(| & ; < > $ ` ( ) 등)와 이어 붙이기는 쓸 수 없다. 빈칸이 든 인자는 따옴표로 묶는다. ' +
      `작업 모드나 정책에 따라 개발자가 실행 전에 확인한다. ${COMMON}`,
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: `돌릴 명령. 첫 낱말은 ${allow.join(', ')} 가운데 하나` },
        cwd: { type: 'string', description: '작업 폴더(워크스페이스 기준 상대 경로, 기본: 워크스페이스 맨 위)' },
      },
      required: ['command'],
    },
    run: async (args, signal) => {
      const command = typeof args.command === 'string' ? args.command : '';
      const split = splitCommand(command);
      if ('problem' in split) throw new Error(split.problem);
      const [program, ...rest] = split.argv;
      if (!programAllowed(program, allow, WIN)) {
        throw new Error(`허용하지 않은 프로그램입니다: ${program}. 부를 수 있는 프로그램: ${allow.join(', ')}`);
      }
      let cwd = ctx.root;
      let cwdRel: string | undefined;
      if (typeof args.cwd === 'string' && args.cwd.trim() && args.cwd.trim() !== '.') {
        const r = ctx.guard.resolve(args.cwd.trim());
        if (!r.exists || !fs.statSync(r.abs).isDirectory()) throw new Error(`폴더가 없습니다: ${r.rel}`);
        cwd = r.abs;
        cwdRel = r.rel;
      }
      const find = ctx.find ?? ((n: string) => findProgram(n, cwd));
      const abs = find(program);
      const base = { ...specBase(ctx), cwd };
      return runOne(
        ctx,
        'command',
        { command: split.argv.join(' '), ...(cwdRel ? { cwd: cwdRel } : {}) },
        command.trim(),
        abs ? commandSpec(abs, rest, base) : undefined,
        '명령',
        program,
        cwdRel,
        signal,
      );
    },
  };
}

function specBase(ctx: RunToolContext, task?: ExecTask): Omit<ProcessSpec, 'command' | 'args' | 'shell'> {
  return { cwd: ctx.root, timeoutMs: (task?.timeoutSec ?? ctx.exec.timeoutSec) * 1000, env: childEnv() };
}

/** 도구가 없어 실패한 작업·프로그램(대화 하나 동안 다시 돌리지 않는다) */
const missingKey = new WeakMap<RunToolContext, Set<string>>();

async function runOne(
  ctx: RunToolContext,
  kind: RunKind,
  what: Record<string, string>,
  shown: string,
  spec: ProcessSpec | undefined,
  title: string,
  key: string,
  cwdRel: string | undefined,
  signal: AbortSignal,
): Promise<string> {
  const missing = missingKey.get(ctx) ?? new Set<string>();
  missingKey.set(ctx, missing);
  const lacking = () => {
    missing.add(key);
    ctx.notify(`${title}에 필요한 도구를 PC에서 찾지 못했습니다(${key}). 도구를 설치하거나 관리자에게 문의하세요.`);
    return new Error(`도구를 찾지 못해 돌리지 못했습니다: ${key}. 다시 돌리지 말고, 도구가 없다고 개발자에게 알리세요.`);
  };
  if (missing.has(key)) throw new Error(`앞에서 도구를 찾지 못한 실행입니다: ${key}. 다시 돌리지 말고 개발자에게 알리세요.`);
  if (!spec) throw lacking();

  // 테스트는 디스크의 파일로 돈다. 모델이 고치고 저장하지 않은 파일이 있으면, 묻지 않아도 되는 때라도 '저장하고 실행'으로 묻는다.
  // 개발자가 저장을 누르는 것이 검토를 마친 표시라서(검토 모드), 모델이 혼자 저장하고 돌리지는 않는다.
  // 자동 모드에서 이런 파일은 개발자가 저장하지 않은 변경이 있던 파일뿐이다(그 파일은 저장하지 않으므로).
  const unsaved = unsavedEdits(ctx);
  if (unsaved.length || needsRunConfirm(kind, ctx.mode(), ctx.exec.confirm)) {
    const reason = unsaved.length ? SAVE_REASON : confirmReason(ctx.exec.confirm);
    const answer = await ctx.confirm.ask(
      { title, command: shown, ...(cwdRel ? { cwd: cwdRel } : {}), reason, ...(unsaved.length ? { save: unsaved } : {}) },
      signal,
    );
    if (answer !== 'run') return declined(answer);
    // 카드에 보인 파일만 저장한다. 기다리는 동안 다른 파일이 저장 전 상태가 됐으면 돌리지 않는다.
    const failed: string[] = [];
    for (const rel of unsaved) if (!(await ctx.changes.saveApplied(rel))) failed.push(rel);
    if (failed.length) throw new Error(`저장하지 못해 돌리지 않았습니다: ${failed.join(', ')}. 개발자에게 직접 저장해 달라고 부탁하세요.`);
    const again = unsavedEdits(ctx);
    if (again.length) throw new Error(notSavedText(again));
  }

  const started = Date.now();
  const r = await (ctx.runner ?? runProcess)(spec, signal);
  if (isMissingTool(r, spec.shell, WIN)) throw lacking();
  if (r.spawnError) throw new Error(`실행하지 못했습니다(${r.spawnError}): ${shown}`);

  const reports = r.aborted ? [] : await readJUnitReports(ctx.root, ctx.guard, started).catch(() => []);
  const junit = mergeJUnit(reports.map(parseJUnit).filter((s) => s !== undefined));
  const status: RunStatus = r.aborted ? 'stopped' : r.timedOut ? 'timeout' : r.exitCode === 0 ? 'passed' : 'failed';
  const notes: string[] = [];
  if (r.timedOut) notes.push(`시간 한도(${Math.round(spec.timeoutMs / 1000)}초)를 넘어 끄고, 자식 프로세스까지 껐습니다.`);
  if (r.aborted) notes.push('개발자가 멈춰 자식 프로세스까지 껐습니다.');
  if (r.leftover) notes.push('작업이 끝난 뒤에도 남은 프로세스가 있어 껐습니다. 서버를 띄워 둔 채 두는 작업은 받지 않습니다.');
  const pending = ctx.changes.list().filter((c) => c.status !== 'applied');
  if (pending.length) {
    const names = pending.slice(0, 5).map((c) => c.rel).join(', ');
    notes.push(`변경 세트의 적용하지 않은 제안 ${pending.length}개(${names}${pending.length > 5 ? ' 등' : ''})는 디스크에 없어 이번 실행에 들어가지 않았습니다.`);
  }
  return formatRunReport({ what, status, exitCode: r.exitCode, ms: r.ms, output: r.output, ...(junit ? { junit } : {}), notes }, ctx.maxChars);
}

/** 모델이 편집기에 반영했지만 아직 저장하지 않은 파일 */
function unsavedEdits(ctx: RunToolContext): string[] {
  return ctx.changes
    .list()
    .filter((c) => c.status === 'applied' && c.kind === 'edit' && c.saved === false && !c.discarded)
    .map((c) => c.rel);
}

function notSavedText(files: string[]): string {
  return `저장하지 않은 파일이 있어 돌리지 않았습니다: ${files.join(', ')}. 테스트는 디스크의 파일로 돌기 때문입니다. 개발자에게 저장을 부탁한 뒤 다시 돌리세요.`;
}

// ---------- 시험 실행 MCP 툴 ----------

/**
 * readOnlyHint가 true가 아닌 MCP 툴(시험 실행)에 실행 확인을 씌운다. 묻는 기준은 run_task와 같다.
 */
export function withRunConfirm(
  tool: Tool,
  label: string,
  opts: { confirm: RunConfirmer; mode: () => EditMode; policy: ExecPolicy['confirm'] },
): Tool {
  return {
    ...tool,
    async run(args, signal) {
      if (needsRunConfirm('mcp', opts.mode(), opts.policy)) {
        const shown = JSON.stringify(args);
        const answer = await opts.confirm.ask({ title: label, command: shown, reason: confirmReason(opts.policy) }, signal);
        if (answer !== 'run') return declined(answer);
      }
      return tool.run(args, signal);
    },
  };
}
