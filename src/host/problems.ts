import type { Tool } from '../core/agent';
import { PathError, type PathGuard } from '../core/pathGuard';
import { atLeast, formatProblems, type Problem, type ProblemSeverity } from '../core/problems';
import type { ProblemSource } from './ide';

/** IDE 문제 목록 → core Problem. 워크스페이스 밖·막힌 경로는 이름도 넣지 않는다. */
export async function collectProblems(source: ProblemSource, guard: PathGuard): Promise<Problem[]> {
  const out: Problem[] = [];
  for (const p of await source.list()) {
    let rel: string;
    try {
      rel = guard.resolve(p.abs).rel;
    } catch (e) {
      if (e instanceof PathError) continue;
      throw e;
    }
    out.push({
      path: rel,
      line: p.line,
      column: p.column,
      severity: p.severity,
      message: p.message,
      ...(p.source ? { source: p.source } : {}),
      ...(p.code ? { code: p.code } : {}),
    });
  }
  return out;
}

/** IDE의 문제 목록(컴파일 오류·경고)을 읽는 툴. 셸 없이 고친 결과를 확인하는 수단이다. */
export function createProblemsTool(source: ProblemSource, guard: PathGuard): Tool {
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
      await source.settle(signal);
      const inScope = (p: Problem) => !scope || scope === '.' || p.path === scope || p.path.startsWith(`${scope}/`);
      return formatProblems(atLeast(await collectProblems(source, guard), min).filter(inScope), scope && scope !== '.' ? scope : undefined);
    },
  };
}
