import * as fs from 'node:fs';
import type { Tool, ToolOutput } from '../core/agent';
import { diffLines } from '../core/diff';
import type { PathGuard, ResolvedPath } from '../core/pathGuard';
import { applyReplacement, numberLines, planReplace } from '../core/textEdit';
import {
  afterCheckout,
  applyFileOpNow,
  checkoutOutcome,
  checkoutWatch,
  decideCreate,
  decideEdit,
  saveAfterApply,
  stacksAsSuggestion,
  type EditMode,
} from '../core/policy/edit';
import { abortError } from '../core/types';
import { isWritable, proposalName, type ChangeSet } from './changeSet';
import type { CheckoutPrompter } from './checkout';
import type { Documents, FileSearch } from './ide';

export interface ToolContext {
  guard: PathGuard;
  /** 작업 폴더(절대 경로) */
  root: string;
  docs: Documents;
  files: FileSearch;
  changes: ChangeSet;
  checkout: CheckoutPrompter;
  /** 개발자가 '제안으로만 받기'를 고른 파일. 다시 묻지 않고 제안으로 쌓는다. */
  suggestOnly: Set<string>;
  /**
   * 이 대화에서 모델에게 주는 툴인지(disabledTools로 끄지 않았는지). 다른 툴의 설명·결과에서
   * 끈 툴을 가리키지 않으려고 쓴다. 없으면 모두 켠 것으로 본다.
   */
  has?: (name: string) => boolean;
  /** 지금 작업 모드(정책을 씌운 값). 고칠 때마다 읽어서, 대화 중에 바꿔도 다음 편집부터 따른다. 없으면 review */
  mode?: () => EditMode;
}

const modeOf = (ctx: ToolContext): EditMode => ctx.mode?.() ?? 'review';

const MAX_READ_BYTES = 2_000_000;
const GLOB_MAX = 200;
const GREP_MAX_MATCHES = 200;
const GREP_MAX_FILES = 5000;
const GREP_MAX_FILE_BYTES = 1_000_000;

// ---------- 인자 검사 ----------

function reqString(args: Record<string, unknown>, key: string, allowEmpty = false): string {
  const v = args[key];
  if (typeof v === 'string' && (allowEmpty || v.length > 0)) return v;
  throw new Error(`${key} 인자(문자열)가 필요합니다.`);
}

function optString(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function optInt(args: Record<string, unknown>, key: string, fallback: number): number {
  const v = args[key];
  return typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.floor(v) : fallback;
}

// ---------- 파일 읽기 ----------

export function looksBinary(abs: string): boolean {
  const fd = fs.openSync(abs, 'r');
  try {
    const buf = Buffer.alloc(8000);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).includes(0);
  } finally {
    fs.closeSync(fd);
  }
}

function assertTextFile(r: ResolvedPath): void {
  if (!r.exists) throw new Error(`파일이 없습니다: ${r.rel}`);
  const st = fs.statSync(r.abs);
  if (st.isDirectory()) throw new Error(`디렉터리입니다: ${r.rel}. 파일 목록은 glob으로 보세요.`);
  if (st.size > MAX_READ_BYTES) throw new Error(`파일이 너무 큽니다(${st.size} bytes): ${r.rel}`);
  if (looksBinary(r.abs)) throw new Error(`바이너리 파일이라 읽지 않습니다: ${r.rel}`);
}

/**
 * 모델에게 보여 줄 파일 내용(read_file과 질문 첨부가 같이 쓴다). 적용하지 않은 수정 제안이 있으면 그 내용을,
 * 아니면 편집기의 저장 전 내용까지 읽는다. 워크스페이스 밖·막힌 경로·바이너리·너무 큰 파일은 거절한다.
 */
export async function readTextForModel(
  guard: PathGuard,
  changes: ChangeSet,
  input: string,
): Promise<{ rel: string; text: string; pending: boolean }> {
  const r = guard.resolve(input);
  const pending = changes.pendingContent(r.rel);
  if (pending !== undefined) return { rel: r.rel, text: pending, pending: true };
  assertTextFile(r);
  // 편집기에 열려 있으면 저장하지 않은 내용까지 포함해 읽는다. 인코딩은 IDE 설정을 따른다.
  return { rel: r.rel, text: await changes.docs.read(r.abs), pending: false };
}

// ---------- 체크아웃 ----------

/**
 * 읽기 전용 파일을 모아 한 번에 체크아웃을 요청한다.
 * '체크아웃 완료, 계속'을 눌렀는데 아직 읽기 전용이면 남은 파일로 다시 요청한다.
 * '제안으로만 받기'나 시간 초과면 남은 파일을 suggestOnly에 넣는다.
 */
async function requestCheckout(ctx: ToolContext, files: ResolvedPath[], signal: AbortSignal): Promise<void> {
  let remaining = files.filter((f) => !isWritable(f.abs));
  let retry = false;
  while (remaining.length) {
    const left = remaining;
    // 기다리는 동안 무엇을 알아채고 언제 끝낼지는 작업 모드 규칙(checkoutWatch)이 정한다.
    const startMode = modeOf(ctx);
    const answer = await ctx.checkout.ask(
      remaining.map((f) => f.rel),
      retry,
      signal,
      {
        watching: startMode === 'auto',
        check: () => checkoutWatch(startMode, modeOf(ctx), left.every((f) => isWritable(f.abs))),
      },
    );
    const outcome = checkoutOutcome(answer, modeOf(ctx));
    if (outcome === 'stop') return;
    if (outcome === 'suggestOnly') {
      for (const f of remaining) ctx.suggestOnly.add(f.rel);
      return;
    }
    remaining = remaining.filter((f) => !isWritable(f.abs));
    retry = true;
  }
}

/** 모델에게 줄 글에, 화면에 보여 줄 수정 내용(diff)을 붙인다. */
function withDiff(
  text: string,
  path: string,
  before: string,
  after: string,
  extra: { pending?: boolean; isNew?: boolean; deleted?: boolean; saved?: boolean } = {},
): ToolOutput {
  return { text, display: { diff: { path, ...extra, ...diffLines(before, after) } } };
}

/** 삭제·이름 바꾸기 제안이 걸린 파일은 내용을 고치지 않는다(적용하거나 버린 뒤에). */
function assertNoFileOp(ctx: ToolContext, rel: string): void {
  const c = ctx.changes.unresolved(rel);
  if (c && c.kind !== 'edit') {
    throw new Error(`${rel}에는 아직 적용하지 않은 ${proposalName(c)}이 있습니다. 개발자가 적용하거나 버린 뒤에 고치세요.`);
  }
}

/** 지우거나 옮길 파일: 있는 파일이어야 하고, 처리하지 않은 제안이나 저장하지 않은 변경이 없어야 한다. */
function assertMovable(ctx: ToolContext, r: ResolvedPath, verb: string): void {
  if (!r.exists) throw new Error(`파일이 없습니다: ${r.rel}`);
  if (fs.statSync(r.abs).isDirectory()) throw new Error(`폴더는 ${verb} 않습니다: ${r.rel}. 파일을 하나씩 지정하세요.`);
  const c = ctx.changes.unresolved(r.rel);
  if (c) throw new Error(`${r.rel}에는 아직 처리하지 않은 ${proposalName(c)}이 있습니다. 개발자가 적용하거나 버린 뒤에 다시 요청하세요.`);
  if (ctx.docs.isDirty(r.abs)) {
    throw new Error(`저장하지 않은 변경이 있는 파일입니다: ${r.rel}. 개발자가 저장하거나 되돌린 뒤에 다시 요청하세요.`);
  }
}

/**
 * 방금 쌓은 삭제·이름 바꾸기 제안을 작업 모드가 자동이면 바로 적용한다(개발자가 적용을 누른 것과 같은 길).
 * 적용하지 못하면(읽기 전용 등) 제안으로 남기고, 모델에게 줄 까닭을 돌려준다.
 */
async function applyNow(ctx: ToolContext, rel: string): Promise<{ done: boolean; why: string }> {
  if (!applyFileOpNow(modeOf(ctx))) return { done: false, why: '' };
  const said = await ctx.changes.apply(rel);
  if (!ctx.changes.unresolved(rel)) return { done: true, why: '' };
  return { done: false, why: `\n자동 모드지만 바로 적용하지 못했습니다: ${said.replace(/^[^:]*: /, '')}` };
}

/** 비교 화면용 지금 내용. 바이너리·너무 큰 파일은 빈 글(내용 없이 제안만). */
async function currentTextOrEmpty(ctx: ToolContext, r: ResolvedPath): Promise<string> {
  try {
    assertTextFile(r);
    return await ctx.docs.read(r.abs);
  } catch {
    return '';
  }
}

function pendingResult(rel: string): string {
  return `${JSON.stringify({ status: 'pending_checkout', path: rel })}
체크아웃 전이라 파일은 그대로 두고 수정 내용을 변경 세트에 제안으로 쌓았습니다. 이 파일을 계속 고쳐도 됩니다.`;
}

function suggestedResult(rel: string, isNew = false): string {
  return `${JSON.stringify({ status: 'proposed', action: isNew ? 'create' : 'edit', path: rel })}
작업 모드가 '제안만'이라 파일은 ${isNew ? '만들지 않고' : '그대로 두고'} 수정 내용을 변경 세트에 제안으로 쌓았습니다. 이 파일을 계속 고쳐도 됩니다. 작업이 끝나면 개발자에게 변경 세트에서 보고 적용하라고 안내합니다.`;
}

/**
 * 자동 모드: 고친 파일을 저장한다. mayAutoSave는 고치기 전에 본 값이다(개발자가 저장하지 않은 변경이 있던 파일은 저장하지 않는다).
 * 돌려주는 글은 모델에게 주는 결과 끝에 붙는다.
 */
async function autoSave(ctx: ToolContext, rel: string, abs: string, mayAutoSave: boolean): Promise<{ saved: boolean; note: string }> {
  if (!mayAutoSave) return { saved: false, note: '개발자가 저장하지 않은 변경이 있던 파일이라 저장하지 않았습니다. 저장은 개발자가 합니다' };
  if (!(await ctx.changes.save(rel, abs))) return { saved: false, note: '저장하지 못했습니다(저장 전 상태). 저장은 개발자가 합니다' };
  return { saved: true, note: '' };
}

/** 저장할 때 포맷 같은 것이 내용을 더 바꿨으면 모델에게 알린다(다음 old_string이 어긋나지 않게). */
const REFORMATTED = ' (저장할 때 포맷 등으로 내용이 더 바뀌었습니다. 이 파일을 다시 고치기 전에 read_file로 지금 내용을 확인하세요)';

// ---------- 툴 ----------

export function createLocalTools(ctx: ToolContext): Tool[] {
  const has = ctx.has ?? (() => true);
  const canCreate = has('write_file');

  const readFile: Tool = {
    name: 'read_file',
    readOnly: true,
    description:
      '워크스페이스 파일을 줄 번호와 함께 읽는다. 적용하지 않은 수정 제안이 있는 파일은 제안이 반영된 내용을 돌려준다. 긴 파일은 offset(시작 줄, 1부터)과 limit(줄 수)로 나눠 읽는다.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '워크스페이스 기준 상대 경로' },
        offset: { type: 'integer', minimum: 1, description: '시작 줄(기본 1)' },
        limit: { type: 'integer', minimum: 1, description: '읽을 줄 수(기본 2000)' },
      },
      required: ['path'],
    },
    async run(args) {
      const { rel, text, pending } = await readTextForModel(ctx.guard, ctx.changes, reqString(args, 'path'));
      const body = numberLines(text, optInt(args, 'offset', 1), optInt(args, 'limit', 2000));
      if (!pending) return body;
      const what = ctx.changes.isModeSuggestion(rel) ? '적용하지 않은 제안' : '체크아웃 대기 중인 제안';
      return `(${what} 내용입니다)\n${body}`;
    },
  };

  const glob: Tool = {
    name: 'glob',
    readOnly: true,
    description: `glob 패턴에 맞는 파일 경로 목록을 돌려준다(최대 ${GLOB_MAX}개). 예: "**/*.java", "src/**/Order*.ts"`,
    parameters: {
      type: 'object',
      properties: { pattern: { type: 'string', description: '워크스페이스 기준 glob 패턴' } },
      required: ['pattern'],
    },
    async run(args) {
      const pattern = reqString(args, 'pattern');
      const found = await ctx.files.find(ctx.root, pattern, undefined, GLOB_MAX + 1);
      const rels: string[] = [];
      for (const abs of found.slice(0, GLOB_MAX)) {
        try {
          rels.push(ctx.guard.resolve(abs).rel);
        } catch {
          // 막힌 경로나 워크스페이스 밖을 가리키는 링크는 뺀다.
        }
      }
      if (!rels.length) return '일치하는 파일이 없습니다.';
      rels.sort();
      const more = found.length > GLOB_MAX ? `\n…(${GLOB_MAX}개까지만 보여 줍니다. 패턴을 좁히세요.)` : '';
      return rels.join('\n') + more;
    },
  };

  const grep: Tool = {
    name: 'grep',
    readOnly: true,
    description: `정규식에 맞는 줄을 "경로:줄번호: 내용" 형식으로 돌려준다(최대 ${GREP_MAX_MATCHES}줄). path로 범위를, glob으로 파일 종류를 좁힐 수 있다.`,
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'JavaScript 정규식' },
        path: { type: 'string', description: '찾을 디렉터리나 파일(기본: 워크스페이스 전체)' },
        glob: { type: 'string', description: '파일 필터 glob. 예: "**/*.java"' },
        ignore_case: { type: 'boolean', description: '대소문자 무시' },
      },
      required: ['pattern'],
    },
    async run(args, signal) {
      const pattern = reqString(args, 'pattern');
      let re: RegExp;
      try {
        re = new RegExp(pattern, args.ignore_case === true ? 'i' : '');
      } catch (e) {
        throw new Error(`정규식 오류: ${e instanceof Error ? e.message : String(e)}`);
      }

      let targets: ResolvedPath[];
      const base = ctx.guard.resolve(optString(args, 'path') ?? '.');
      if (!base.exists) throw new Error(`경로가 없습니다: ${base.rel}`);
      if (fs.statSync(base.abs).isFile()) {
        targets = [base];
      } else {
        const found = await ctx.files.find(base.abs, optString(args, 'glob') ?? '**/*', undefined, GREP_MAX_FILES);
        targets = [];
        for (const abs of found) {
          try {
            targets.push(ctx.guard.resolve(abs));
          } catch {
            // 막힌 경로는 건너뛴다.
          }
        }
        targets.sort((a, b) => a.rel.localeCompare(b.rel));
      }

      const out: string[] = [];
      let scanned = 0;
      for (const t of targets) {
        if (signal.aborted) throw abortError();
        if (++scanned % 200 === 0) await new Promise((r) => setImmediate(r));

        let text = ctx.changes.pendingContent(t.rel) ?? (await ctx.docs.openText(t.abs));
        if (text === undefined) {
          try {
            const st = fs.statSync(t.abs);
            if (!st.isFile() || st.size > GREP_MAX_FILE_BYTES) continue;
            const buf = fs.readFileSync(t.abs);
            if (buf.subarray(0, 8000).includes(0)) continue;
            text = buf.toString('utf8');
          } catch {
            continue;
          }
        }
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i].length > 2000 ? lines[i].slice(0, 2000) : lines[i];
          if (!re.test(line)) continue;
          out.push(`${t.rel}:${i + 1}: ${line.trim().slice(0, 300)}`);
          if (out.length >= GREP_MAX_MATCHES) {
            out.push(`…(${GREP_MAX_MATCHES}줄까지만 보여 줍니다. 패턴이나 범위를 좁히세요.)`);
            return out.join('\n');
          }
        }
      }
      return out.length ? out.join('\n') : '일치하는 줄이 없습니다.';
    },
  };

  const planEdits: Tool = {
    name: 'plan_edits',
    description:
      '파일을 고치기 전에 고칠 파일 목록을 먼저 제시한다. 읽기 전용(체크아웃 전) 파일은 개발자에게 한 번에 체크아웃을 요청하고, 파일별로 바로 고칠 수 있는지 돌려준다.',
    parameters: {
      type: 'object',
      properties: {
        paths: { type: 'array', items: { type: 'string' }, description: canCreate ? '고칠 파일 경로(새로 만들 파일 포함)' : '고칠 파일 경로' },
      },
      required: ['paths'],
    },
    async run(args, signal) {
      const paths = Array.isArray(args.paths) ? args.paths.filter((p): p is string => typeof p === 'string') : [];
      if (!paths.length) throw new Error('paths 인자(문자열 배열)가 필요합니다.');

      const lines: string[] = [];
      const resolved: ResolvedPath[] = [];
      for (const p of paths) {
        try {
          resolved.push(ctx.guard.resolve(p));
        } catch (e) {
          lines.push(`${p}: 오류 - ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      const mode = modeOf(ctx);
      // 체크아웃이 필요한 파일만 모아 한 번에 묻는다('제안만' 모드는 파일을 건드리지 않으니 묻지 않는다).
      const needCheckout = resolved.filter(
        (r) =>
          r.exists &&
          ctx.changes.pendingContent(r.rel) === undefined &&
          decideEdit({ mode, writable: isWritable(r.abs), suggestOnly: ctx.suggestOnly.has(r.rel) }) === 'checkout',
      );
      if (needCheckout.length) await requestCheckout(ctx, needCheckout, signal);
      // 체크아웃을 기다리는 동안 작업 모드를 바꿨을 수 있으니 안내는 지금 모드로 쓴다.
      const shown = modeOf(ctx);
      if (shown === 'suggest') lines.push("작업 모드가 '제안만'입니다. 고치는 내용은 모두 변경 세트에 제안으로 쌓이고, 개발자가 보고 적용합니다.");

      for (const r of resolved) {
        const op = ctx.changes.unresolved(r.rel);
        if (op && op.kind !== 'edit') lines.push(`${r.rel}: ${proposalName(op)}이 있음 (적용하거나 버리기 전에는 고칠 수 없습니다)`);
        else if (ctx.changes.pendingContent(r.rel) !== undefined) lines.push(`${r.rel}: 적용하지 않은 제안이 있음 (고치면 제안에 이어서 쌓입니다)`);
        else if (!r.exists) lines.push(canCreate ? `${r.rel}: 새 파일 (write_file로 만듭니다)` : `${r.rel}: 없는 파일`);
        else {
          const writable = isWritable(r.abs);
          const step = afterCheckout(shown, writable);
          if (step === 'suggest') lines.push(`${r.rel}: ${writable ? '쓰기 가능' : '읽기 전용'} (고치면 변경 세트에 제안으로 쌓입니다)`);
          else if (step === 'apply') lines.push(`${r.rel}: 쓰기 가능 (${saveAfterApply(shown) ? '바로 고치고 저장합니다' : '바로 고칠 수 있습니다'})`);
          else lines.push(`${r.rel}: 읽기 전용 (고치면 변경 세트에 제안으로 쌓입니다)`);
        }
      }
      return lines.join('\n');
    },
  };

  const editFile: Tool = {
    name: 'edit_file',
    description:
      '파일에서 old_string을 new_string으로 바꾼다. old_string은 파일에서 정확히 한 곳이어야 한다(공백·들여쓰기 포함). 작업 모드에 따라 편집기에 반영되거나(저장까지 할 수도 있다) 변경 세트에 제안으로 쌓인다. 어떻게 됐는지는 결과 글을 따른다. 읽기 전용 파일이면 체크아웃을 요청하고, 체크아웃하지 않으면 {"status": "pending_checkout"}을 돌려주며 제안으로 쌓는다.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '워크스페이스 기준 상대 경로' },
        old_string: { type: 'string', description: '바꿀 기존 문자열' },
        new_string: { type: 'string', description: '새 문자열(빈 문자열이면 삭제)' },
      },
      required: ['path', 'old_string', 'new_string'],
    },
    async run(args, signal) {
      const r = ctx.guard.resolve(reqString(args, 'path'));
      assertNoFileOp(ctx, r.rel);
      const oldStr = reqString(args, 'old_string');
      const newStr = reqString(args, 'new_string', true);
      const { abs } = r;

      // 이미 제안이 쌓인 파일은 제안에 이어서 고친다.
      const mode = modeOf(ctx);
      const pending = ctx.changes.pendingContent(r.rel);
      if (pending !== undefined) {
        const next = applyReplacement(pending, planReplace(pending, oldStr, newStr));
        const c = ctx.changes.get(r.rel)!;
        ctx.changes.recordPending(r.rel, abs, c.original, next, { suggested: mode === 'suggest' });
        const text = stacksAsSuggestion(ctx.changes.isModeSuggestion(r.rel), mode) ? suggestedResult(r.rel, c.isNew) : pendingResult(r.rel);
        return withDiff(text, r.rel, pending, next, { pending: true, ...(c.isNew ? { isNew: true } : {}) });
      }

      if (!r.exists) throw new Error(canCreate ? `파일이 없습니다: ${r.rel}. 새 파일은 write_file로 만드세요.` : `파일이 없습니다: ${r.rel}`);
      assertTextFile(r);

      // 무엇을 할지는 작업 모드 규칙(decideEdit)이 정한다. 여기는 그대로 실행만 한다.
      /** 파일은 그대로 두고 변경 세트에 제안으로 쌓는다(suggested: '제안만' 모드의 제안, 아니면 체크아웃 대기 제안). */
      const propose = async (suggested: boolean): Promise<ToolOutput> => {
        const before = await ctx.docs.read(abs);
        const next = applyReplacement(before, planReplace(before, oldStr, newStr));
        ctx.changes.recordPending(r.rel, abs, before, next, suggested ? { suggested: true } : {});
        return withDiff(suggested ? suggestedResult(r.rel) : pendingResult(r.rel), r.rel, before, next, { pending: true });
      };
      const step = decideEdit({ mode, writable: isWritable(r.abs), suggestOnly: ctx.suggestOnly.has(r.rel) });
      if (step === 'suggest') return propose(true);
      if (step === 'checkout' || step === 'pending') {
        // 체크아웃을 요청하기 전에 바꿀 위치가 맞는지 먼저 확인한다.
        planReplace(await ctx.docs.read(abs), oldStr, newStr);
        if (step === 'checkout') await requestCheckout(ctx, [r], signal);
        // 기다리는 동안 작업 모드를 바꿨을 수 있으니 지금 모드로 다시 정한다('제안만'이면 체크아웃했어도 제안으로).
        const next = afterCheckout(modeOf(ctx), isWritable(r.abs));
        if (next !== 'apply') return propose(next === 'suggest');
      }
      // 체크아웃을 기다렸으면 그사이 작업 모드를 바꿨을 수 있으니, 저장할지는 지금 모드로 정한다.
      const save = saveAfterApply(modeOf(ctx));

      // 체크아웃하면서 내용이 바뀌었을 수 있으니 지금 내용으로 다시 계산한다.
      const before = await ctx.docs.read(abs);
      const rep = planReplace(before, oldStr, newStr);
      const dirtyBefore = ctx.docs.isDirty(abs);
      const mayAutoSave = ctx.changes.mayAutoSave(r.rel, dirtyBefore, before);
      if (!(await ctx.docs.replace(abs, rep.start, rep.end, rep.text))) {
        throw new Error('편집기가 변경을 거부했습니다. 파일이 편집기에서 읽기 전용으로 열려 있으면 닫았다가 다시 시도하세요.');
      }
      // 저장 전후를 비교한다(모델이 보낸 글로 계산한 내용과 비교하면, 편집기가 줄바꿈을 파일에 맞춘 것(CRLF)까지 바뀐 것으로 보게 된다).
      const edited = await ctx.docs.read(abs);
      ctx.changes.recordApplied(r.rel, abs, before, edited, false, dirtyBefore);
      if (!save) {
        return withDiff(`편집했습니다: ${r.rel} (저장 전 상태입니다. 저장은 개발자가 합니다)`, r.rel, before, applyReplacement(before, rep));
      }
      const { saved, note } = await autoSave(ctx, r.rel, abs, mayAutoSave);
      // 저장하며 포맷이 바뀌었을 수 있으니 지금 내용으로 보여 주고, 바뀌었으면 모델에게도 알린다.
      const after = await ctx.docs.read(abs);
      const text = saved ? `편집하고 저장했습니다: ${r.rel}${after !== edited ? REFORMATTED : ''}` : `편집했습니다: ${r.rel} (${note})`;
      return withDiff(text, r.rel, before, after, saved ? { saved } : {});
    },
  };

  const writeFile: Tool = {
    name: 'write_file',
    description:
      '새 파일을 만들고 내용을 넣는다. 작업 모드에 따라 저장 전 상태로 만들거나, 저장까지 하거나, 변경 세트에 새 파일 제안으로만 쌓는다. 이미 있는 파일은 edit_file로 고친다. 형상관리 등록은 개발자가 직접 한다.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '워크스페이스 기준 상대 경로' },
        content: { type: 'string', description: '파일 내용' },
      },
      required: ['path', 'content'],
    },
    async run(args) {
      const r = ctx.guard.resolve(reqString(args, 'path'));
      const content = reqString(args, 'content', true);
      if (r.exists) throw new Error(`이미 있는 파일입니다: ${r.rel}. 기존 파일은 edit_file로 고치세요.`);
      const moving = ctx.changes.renameTargetOf(r.rel);
      if (moving) throw new Error(`${moving.rel}을(를) 이 경로로 옮기는 제안이 있습니다. 다른 경로를 쓰세요.`);
      if (ctx.changes.pendingContent(r.rel) !== undefined) {
        throw new Error(`${r.rel}은(는) 이미 새 파일로 제안했습니다. 내용을 고치려면 edit_file을 쓰세요.`);
      }

      const { abs } = r;
      const mode = modeOf(ctx);
      if (decideCreate(mode) === 'suggest') {
        ctx.changes.recordPending(r.rel, abs, '', content, { suggested: true, isNew: true });
        return withDiff(suggestedResult(r.rel, true), r.rel, '', content, { pending: true, isNew: true });
      }
      if (!(await ctx.docs.create(abs, content))) throw new Error(`파일을 만들지 못했습니다: ${r.rel}`);
      // 저장 전후를 비교한다(편집기가 줄바꿈을 맞춘 것은 바뀐 것으로 보지 않는다).
      const created = await ctx.docs.read(abs);
      ctx.changes.recordApplied(r.rel, abs, '', created, true);
      const save = saveAfterApply(mode);
      const after = save ? await autoSave(ctx, r.rel, abs, true) : undefined;
      const shown = after?.saved ? await ctx.docs.read(abs) : content;
      const text = after?.saved
        ? `새 파일을 만들고 저장했습니다: ${r.rel} (형상관리 등록은 개발자가 직접 합니다)${shown !== created ? REFORMATTED : ''}`
        : `새 파일을 만들었습니다: ${r.rel} (내용은 저장 전 상태입니다. 형상관리 등록은 개발자가 직접 합니다)`;
      return withDiff(text, r.rel, '', shown, { isNew: true, ...(after?.saved ? { saved: true } : {}) });
    },
  };

  const deleteFile: Tool = {
    name: 'delete_file',
    description:
      '파일을 지운다. 작업 모드가 자동이면 바로 지우고, 아니면 변경 세트에 삭제 제안으로 쌓아 개발자가 적용해야 지워진다(결과의 status로 알 수 있다). 읽기 전용(형상관리 대상) 파일은 지우지 않고 제안으로 남긴다. 폴더는 지우지 않는다. 왜 지우는지 답변에서 짧게 설명한다. 이 파일을 참조하는 곳이 있으면 먼저 grep으로 찾아 edit_file로 고친다.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: '지울 파일(워크스페이스 기준 상대 경로)' } },
      required: ['path'],
    },
    async run(args) {
      const r = ctx.guard.resolve(reqString(args, 'path'));
      assertMovable(ctx, r, '지우지');
      const current = await currentTextOrEmpty(ctx, r);
      ctx.changes.recordDelete(r.rel, r.abs, current);
      const now = await applyNow(ctx, r.rel);
      if (now.done) {
        return withDiff(
          `${JSON.stringify({ status: 'deleted', path: r.rel })}\n파일을 지웠습니다(IDE 설정에 따라 휴지통이나 로컬 기록에 남습니다).`,
          r.rel,
          current,
          '',
          { deleted: true },
        );
      }
      return withDiff(
        `${JSON.stringify({ status: 'proposed', action: 'delete', path: r.rel })}
삭제를 변경 세트에 제안으로 쌓았습니다. 파일은 아직 그대로 있고, 개발자가 확인하고 적용해야 지워집니다.${now.why}`,
        r.rel,
        current,
        '',
        { pending: true, deleted: true },
      );
    },
  };

  const renameFile: Tool = {
    name: 'rename_file',
    description:
      '파일 이름을 바꾸거나 다른 폴더로 옮긴다. 작업 모드가 자동이면 바로 옮기고, 아니면 변경 세트에 제안으로 쌓아 개발자가 적용해야 옮겨진다(결과의 status로 알 수 있다). 제안으로 남은 동안 파일은 원래 경로에 있고 그 파일은 고칠 수 없으니, 내용을 고칠 것이 있으면 먼저 고친 뒤 옮긴다. 읽기 전용(형상관리 대상) 파일은 옮기지 않고 제안으로 남긴다. 이 파일을 참조하는 곳(import, 패키지 선언 등)은 edit_file로 따로 고친다. 폴더는 옮기지 않는다.',
    parameters: {
      type: 'object',
      properties: {
        from: { type: 'string', description: '지금 경로(워크스페이스 기준)' },
        to: { type: 'string', description: '새 경로(워크스페이스 기준). 없는 폴더는 만든다' },
      },
      required: ['from', 'to'],
    },
    async run(args) {
      const a = ctx.guard.resolve(reqString(args, 'from'));
      const b = ctx.guard.resolve(reqString(args, 'to'));
      assertMovable(ctx, a, '옮기지');
      if (a.rel === b.rel) throw new Error(`지금 경로와 새 경로가 같습니다: ${a.rel}`);
      if (b.exists) throw new Error(`이미 있는 경로입니다: ${b.rel}. 덮어쓰지 않습니다.`);
      const other = ctx.changes.renameTargetOf(b.rel);
      if (other) throw new Error(`${other.rel}을(를) ${b.rel}(으)로 옮기는 제안이 이미 있습니다.`);
      ctx.changes.recordRename(a.rel, a.abs, b.rel, b.abs, await currentTextOrEmpty(ctx, a));
      const now = await applyNow(ctx, a.rel);
      if (now.done) return `${JSON.stringify({ status: 'renamed', from: a.rel, to: b.rel })}\n파일을 옮겼습니다. 이제 ${b.rel}에 있습니다.`;
      return `${JSON.stringify({ status: 'proposed', action: 'rename', from: a.rel, to: b.rel })}
이름 바꾸기를 변경 세트에 제안으로 쌓았습니다. 개발자가 적용하기 전까지 파일은 ${a.rel}에 있습니다.${now.why}`;
    },
  };

  return [readFile, glob, grep, planEdits, editFile, writeFile, deleteFile, renameFile];
}
