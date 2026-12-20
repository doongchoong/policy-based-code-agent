// 프로세스 실행: 띄우기, 시간 한도·멈춤 때 자식 프로세스까지 끄기, 출력 모으기, 도구 찾기, JUnit 결과 파일 찾기.
// 무엇을 돌려도 되는지는 core/policy/exec.ts가 정하고, 여기는 정해진 것을 돌리기만 한다.
// VS Code(확장 호스트)와 이클립스(사이드카)는 둘 다 Node에서 돌므로 같은 코드를 쓴다.

import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PathGuard } from '../core/pathGuard';

export interface ProcessSpec {
  /** shell이면 셸이 읽을 명령 한 줄, 아니면 프로그램 경로 */
  command: string;
  args?: string[];
  shell: boolean;
  cwd: string;
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
}

export interface ProcessResult {
  /** 종료 코드. 신호로 끝났거나 띄우지 못했으면 null */
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  /** 띄우지 못했을 때의 오류 코드(ENOENT 등) */
  spawnError?: string;
  /** 작업이 끝난 뒤에도 남아 있어 끈 프로세스가 있었는지(POSIX만 알 수 있다) */
  leftover: boolean;
  output: string;
  ms: number;
}

export type ProcessRunner = (spec: ProcessSpec, signal: AbortSignal) => Promise<ProcessResult>;

const WIN = process.platform === 'win32';
/** 출력은 앞 256KB와 끝 1.75MB만 남긴다(모델에게는 그중 maxToolResultChars만큼 간다). */
const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 1792 * 1024;
/** 끝난 뒤 남은 출력을 기다리는 시간 */
const DRAIN_MS = 500;
/** 끄라고 한 뒤 끝나기를 기다리는 시간 */
const KILL_WAIT_MS = 5000;

/** 자식 프로세스에 넘기지 않는 환경 변수: 확장의 토큰 관련 값, IDE 내부 통신 */
const SECRET_ENV = /^(CODE_AGENT_.*|ELECTRON_RUN_AS_NODE|VSCODE_IPC_HOOK.*)$/i;

/** 자식 프로세스의 환경 변수: 지금 환경에서 확장의 토큰 관련 값을 뺀다. */
export function childEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !SECRET_ENV.test(k)) out[k] = v;
  return out;
}

/** 출력을 앞부분과 끝부분만 남기며 모은다. */
class OutputBuffer {
  private head: Buffer[] = [];
  private headLen = 0;
  private tail: Buffer[] = [];
  private tailLen = 0;
  private dropped = 0;

  push(chunk: Buffer): void {
    if (this.headLen < HEAD_BYTES) {
      const take = chunk.subarray(0, HEAD_BYTES - this.headLen);
      this.head.push(take);
      this.headLen += take.length;
      chunk = chunk.subarray(take.length);
      if (!chunk.length) return;
    }
    this.tail.push(chunk);
    this.tailLen += chunk.length;
    while (this.tailLen > TAIL_BYTES && this.tail.length) {
      const over = this.tailLen - TAIL_BYTES;
      const first = this.tail[0];
      if (first.length <= over) {
        this.tail.shift();
        this.tailLen -= first.length;
        this.dropped += first.length;
      } else {
        this.tail[0] = first.subarray(over);
        this.tailLen -= over;
        this.dropped += over;
      }
    }
  }

  text(): string {
    const head = decode(Buffer.concat(this.head));
    if (!this.tail.length) return head;
    let tail = Buffer.concat(this.tail);
    // 잘라 낸 자리가 UTF-8 글자 가운데면 앞의 이어지는 바이트를 뗀다.
    if (this.dropped) {
      let i = 0;
      while (i < 3 && i < tail.length && (tail[i] & 0xc0) === 0x80) i++;
      tail = tail.subarray(i);
    }
    return this.dropped ? `${head}\n…(출력이 길어 가운데 ${this.dropped}바이트를 버렸습니다)…\n${decode(tail)}` : head + decode(tail);
  }
}

/**
 * 출력을 글로. UTF-8이 아니면 윈도에서는 콘솔 기본 인코딩일 가능성이 큰 EUC-KR(CP949)로 읽어 본다.
 */
function decode(buf: Buffer): string {
  if (!buf.length) return '';
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    if (WIN) {
      try {
        return new TextDecoder('euc-kr').decode(buf);
      } catch {
        // ICU 없이 빌드된 Node면 아래로
      }
    }
    return buf.toString('utf8');
  }
}

/** 프로세스와 그 자식까지 끈다. POSIX는 프로세스 그룹(detached로 띄움), 윈도는 taskkill /T. */
function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (WIN) {
    const k = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    k.on('error', () => child.kill());
    return;
  }
  signalGroup(pid, 'SIGTERM');
  setTimeout(() => signalGroup(pid, 'SIGKILL'), 2000).unref();
}

/** POSIX 프로세스 그룹에 신호를 보낸다. 그룹이 없으면 false. */
function signalGroup(pid: number, sig: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, sig);
    return true;
  } catch {
    return false;
  }
}

/**
 * 명령을 돌리고 끝나기를 기다린다. 입력은 주지 않는다(입력을 기다리는 작업은 바로 끝난다).
 * - 시간 한도를 넘거나 signal이 오면 자식 프로세스까지 끈다.
 * - 끝난 뒤에도 남은 프로세스(띄워 둔 서버 등)는 끈다. 그런 작업은 받지 않는다.
 */
export const runProcess: ProcessRunner = (spec, signal) =>
  new Promise<ProcessResult>((resolve) => {
    const started = Date.now();
    const out = new OutputBuffer();
    let timedOut = false;
    let aborted = false;
    let leftover = false;
    let settled = false;
    let child: ChildProcess;
    const finish = (exitCode: number | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drain);
      clearTimeout(killWait);
      signal.removeEventListener('abort', onAbort);
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      resolve({ exitCode, timedOut, aborted, leftover, output: out.text(), ms: Date.now() - started, ...(spawnError ? { spawnError } : {}) });
    };
    let drain: ReturnType<typeof setTimeout> | undefined;
    let killWait: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      killTree(child);
      // 끄라고 했는데도 끝났다는 소식이 없으면 기다리지 않는다.
      killWait = setTimeout(() => finish(null), KILL_WAIT_MS);
    };
    const onAbort = () => {
      if (settled) return;
      aborted = true;
      stop();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, spec.timeoutMs);
    try {
      child = spawn(spec.command, spec.args ?? [], {
        cwd: spec.cwd,
        env: spec.env,
        shell: spec.shell,
        detached: !WIN,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      child = undefined as unknown as ChildProcess;
      finish(null, (e as NodeJS.ErrnoException).code ?? 'EINVAL');
      return;
    }
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (d: Buffer) => out.push(d));
    child.stderr?.on('data', (d: Buffer) => out.push(d));
    child.on('error', (e: NodeJS.ErrnoException) => finish(null, e.code ?? 'EINVAL'));
    child.on('exit', (code) => {
      // 그룹에 아직 프로세스가 있으면(백그라운드로 띄운 것) 끈다.
      if (!WIN && child.pid !== undefined && signalGroup(child.pid, 0)) {
        leftover = !timedOut && !aborted;
        signalGroup(child.pid, 'SIGTERM');
        const pid = child.pid;
        setTimeout(() => signalGroup(pid, 'SIGKILL'), 2000).unref();
      }
      // 손자 프로세스가 출력 파이프를 쥐고 있으면 close가 오지 않으니, 조금만 기다리고 끝낸다.
      drain = setTimeout(() => finish(code), DRAIN_MS);
      child.once('close', () => finish(code));
    });
  });

/** 윈도의 실행 파일 확장자 */
function pathExts(env: NodeJS.ProcessEnv): string[] {
  return (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
}

function isExecutable(p: string): boolean {
  try {
    if (!fs.statSync(p).isFile()) return false;
    if (!WIN) fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 프로그램을 찾아 절대 경로를 돌려준다. 없으면 undefined.
 * 경로가 든 이름(./gradlew, bin/test.sh)은 root 기준으로, 아니면 PATH에서 찾는다. 윈도는 PATHEXT의 확장자를 붙여 본다.
 */
export function findProgram(name: string, root: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const exts = WIN && !path.extname(name) ? ['', ...pathExts(env)] : [''];
  const tryAt = (base: string) => exts.map((e) => base + e).find(isExecutable);
  if (/[\\/]/.test(name)) return tryAt(path.resolve(root, name));
  const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const found = tryAt(path.join(dir, name));
    if (found) return found;
  }
  return undefined;
}

/** 윈도에서 셸을 거쳐야 도는 파일(.cmd·.bat) */
export const needsWindowsShell = (abs: string): boolean => WIN && /\.(cmd|bat)$/i.test(abs);

/**
 * 셸 없이 돌릴 명령을 ProcessSpec으로. 윈도의 .cmd·.bat은 cmd.exe를 거쳐야 하므로 셸로 돌리되,
 * 인자마다 따옴표로 묶는다(셸 기호와 따옴표 글자는 splitCommand가 이미 걸렀다).
 */
export function commandSpec(program: string, args: string[], base: Omit<ProcessSpec, 'command' | 'args' | 'shell'>): ProcessSpec {
  if (!needsWindowsShell(program)) return { ...base, command: program, args, shell: false };
  const quote = (s: string) => (/[\s"]/.test(s) || !s ? `"${s}"` : s);
  return { ...base, command: [program, ...args].map(quote).join(' '), shell: true };
}

// ---------- JUnit 결과 파일 ----------

/** 찾을 때 들어가지 않는 폴더 */
const SKIP_DIRS = new Set(['node_modules', '.git', '.svn', '.hg', '.idea', '.vscode', '.gradle', '.m2', '__pycache__']);
const MAX_ENTRIES = 50000;
const MAX_DEPTH = 8;
const MAX_REPORTS = 200;
const MAX_REPORT_BYTES = 5 * 1024 * 1024;

/** JUnit 결과 파일이 놓이는 곳: Maven(surefire·failsafe-reports), Gradle(test-results) */
const isReportPath = (rel: string): boolean =>
  /\.xml$/i.test(rel) && (/(^|\/)(surefire|failsafe)-reports\/[^/]+$/.test(rel) || /(^|\/)test-results\//.test(rel));

/**
 * since(ms) 뒤에 쓰인 JUnit 결과 파일을 찾아 내용을 돌려준다. 워크스페이스 밖·막힌 경로는 넣지 않는다.
 */
export async function readJUnitReports(root: string, guard: PathGuard, since: number): Promise<string[]> {
  const found: string[] = [];
  let entries = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH || entries > MAX_ENTRIES || found.length >= MAX_REPORTS) return;
    let list: fs.Dirent[];
    try {
      list = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of list) {
      if (++entries > MAX_ENTRIES || found.length >= MAX_REPORTS) return;
      const abs = path.join(dir, d.name);
      if (d.isDirectory()) {
        if (!SKIP_DIRS.has(d.name)) await walk(abs, depth + 1);
      } else if (d.isFile()) {
        const rel = path.relative(root, abs).split(path.sep).join('/');
        if (isReportPath(rel)) found.push(abs);
      }
    }
  };
  await walk(root, 0);
  const out: string[] = [];
  for (const abs of found) {
    try {
      guard.resolve(abs);
      const st = await fs.promises.stat(abs);
      // 파일 시스템의 시간 단위가 거칠 수 있어 2초 여유를 둔다.
      if (st.mtimeMs < since - 2000 || st.size > MAX_REPORT_BYTES) continue;
      out.push(await fs.promises.readFile(abs, 'utf8'));
    } catch {
      // 막힌 경로이거나 그사이 지워진 파일
    }
  }
  return out;
}
