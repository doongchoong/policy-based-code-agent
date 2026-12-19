import * as vscode from 'vscode';
import type { Tool } from '../core/agent';
import { PathError, type PathGuard } from '../core/pathGuard';
import { atLeast, formatProblems, type Problem, type ProblemSeverity } from '../core/problems';
import { abortError } from '../core/types';

const SEVERITY: Record<number, ProblemSeverity | undefined> = {
  [vscode.DiagnosticSeverity.Error]: 'error',
  [vscode.DiagnosticSeverity.Warning]: 'warning',
  [vscode.DiagnosticSeverity.Information]: 'info',
  // Hint(흐린 표시)는 문제로 치지 않는다.
};

/**
 * 고친 직후에는 언어 서버가 아직 분석 중일 수 있다. 문제 목록이 quietMs 동안 바뀌지 않을 때까지(최대 maxMs) 기다린다.
 */
function waitForQuiet(signal: AbortSignal, quietMs = 500, maxMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    let quiet: NodeJS.Timeout;
    const done = () => {
      clearTimeout(quiet);
      clearTimeout(limit);
      sub.dispose();
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      done();
      reject(abortError());
    };
    const arm = () => {
      clearTimeout(quiet);
      quiet = setTimeout(() => (done(), resolve()), quietMs);
    };
    const sub = vscode.languages.onDidChangeDiagnostics(arm);
    const limit = setTimeout(() => (done(), resolve()), maxMs);
    signal.addEventListener('abort', onAbort);
    if (signal.aborted) onAbort();
    else arm();
  });
}

function codeOf(d: vscode.Diagnostic): string | undefined {
  const c = d.code;
  if (c === undefined) return undefined;
  return String(typeof c === 'object' ? c.value : c);
}

/** VS Code 진단 → core Problem. 워크스페이스 밖·막힌 경로는 이름도 넣지 않는다. */
export function collectProblems(guard: PathGuard): Problem[] {
  const out: Problem[] = [];
  for (const [uri, diags] of vscode.languages.getDiagnostics()) {
    if (uri.scheme !== 'file' || !diags.length) continue;
    let rel: string;
    try {
      rel = guard.resolve(uri.fsPath).rel;
    } catch (e) {
      if (e instanceof PathError) continue;
      throw e;
    }
    for (const d of diags) {
      const severity = SEVERITY[d.severity];
      if (!severity) continue;
      out.push({
        path: rel,
        line: d.range.start.line + 1,
        column: d.range.start.character + 1,
        severity,
        message: d.message,
        ...(d.source ? { source: d.source } : {}),
        ...(codeOf(d) ? { code: codeOf(d) } : {}),
      });
    }
  }
  return out;
}

/** IDE의 문제 목록(컴파일 오류·경고)을 읽는 툴. 셸 없이 고친 결과를 확인하는 수단이다. */
export function createProblemsTool(guard: PathGuard): Tool {
  return {
    name: 'get_problems',
    readOnly: true,
    description:
      'IDE가 알고 있는 문제(컴파일 오류·경고)를 읽는다. 파일을 고친 뒤에는 이 툴로 고친 파일(또는 그 폴더)에 오류가 새로 생기지 않았는지 확인하고, 생겼으면 고친다. path를 주면 그 파일이나 폴더 아래만 본다. 언어 지원 확장이 분석한 결과라 빌드·테스트를 대신하지는 못하고, 언어 지원이 없으면 결과가 비어 있을 수 있다.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '워크스페이스 기준 파일·폴더 경로(없으면 전체)' },
        severity: {
          type: 'string',
          enum: ['error', 'warning', 'info'],
          description: '이 등급 이상만(기본 warning: 오류와 경고)',
        },
      },
    },
    async run(args, signal) {
      const scope = typeof args.path === 'string' && args.path.trim() ? guard.resolve(args.path).rel : undefined;
      const min: ProblemSeverity = args.severity === 'error' || args.severity === 'info' ? args.severity : 'warning';
      await waitForQuiet(signal);
      const inScope = (p: Problem) => !scope || scope === '.' || p.path === scope || p.path.startsWith(`${scope}/`);
      return formatProblems(atLeast(collectProblems(guard), min).filter(inScope), scope && scope !== '.' ? scope : undefined);
    },
  };
}
