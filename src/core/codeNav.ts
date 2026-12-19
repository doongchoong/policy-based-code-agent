// 코드 탐색 툴(심볼 찾기, 파일 개요, 정의로 가기, 참조 찾기). IDE에 의존하지 않는다.
//
// 툴의 이름·설명·입력·결과 형식은 여기서 정하고, 실제 조회는 IDE가 CodeNavigator로 채운다.
//   VS Code : 언어 지원 확장이 등록한 제공자(vscode.executeDefinitionProvider 등) — src/vsc/codeNav.ts
//   이클립스 : JDT SearchEngine, IJavaElement 등
// 그래서 모델은 어느 IDE에서든 같은 툴을 보고, 하네스·스킬도 IDE마다 따로 쓸 필요가 없다.
// IDE가 분석한 결과를 읽기만 하고 아무것도 실행하지 않는다.
import type { Tool } from './agent';

/** 위치(1부터). text는 그 줄의 내용 */
export interface CodeLocation {
  path: string;
  line: number;
  column: number;
  text?: string;
}

export interface CodeSymbol {
  name: string;
  /** class, method, field 등 */
  kind: string;
  /** 시그니처·타입 등 IDE가 주는 덧붙임 */
  detail?: string;
  /** 속한 클래스·모듈 이름 */
  container?: string;
  path: string;
  line: number;
  endLine?: number;
  /** 파일 개요에서 몇 단계 안쪽인지(0부터) */
  depth?: number;
}

export interface SymbolAt {
  path: string;
  line: number;
  column: number;
}

/**
 * IDE가 채우는 조회. 돌려주는 경로는 모두 워크스페이스 기준 상대 경로이고,
 * 워크스페이스 밖·막힌 경로(blockedPaths)는 IDE 쪽에서 빼고 돌려준다(이름도 넣지 않는다).
 */
export interface CodeNavigator {
  /** 모델이 준 경로를 확인하고(밖·막힌 경로면 오류) 그 줄의 내용을 돌려준다. 그런 줄이 없으면 undefined */
  lineAt(path: string, line: number): Promise<{ path: string; text: string } | undefined>;
  symbols(query: string, signal: AbortSignal): Promise<CodeSymbol[]>;
  outline(path: string, signal: AbortSignal): Promise<{ path: string; symbols: CodeSymbol[] }>;
  definition(at: SymbolAt, signal: AbortSignal): Promise<CodeLocation[]>;
  references(at: SymbolAt, signal: AbortSignal): Promise<CodeLocation[]>;
}

export const CODE_NAV_TOOLS = ['find_symbol', 'file_outline', 'go_to_definition', 'find_references'] as const;
export const SYMBOLS_MAX = 50;
export const OUTLINE_MAX = 300;
export const REFERENCES_MAX = 100;
const TEXT_MAX = 200;

/**
 * 줄에서 symbol이 시작하는 칸(1부터). 식별자 경계가 맞는 첫 자리를 찾고, 없으면 그냥 글자로 찾는다.
 * "OrderService.cancel", "cancel()"처럼 줘도 마지막 이름(cancel)으로 찾는다.
 */
export function symbolColumn(lineText: string, symbol: string): number | undefined {
  const name = symbol.trim().replace(/\(.*$/, '').split(/[.#:]+/).filter(Boolean).at(-1) ?? '';
  if (!name) return undefined;
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`(?<![\\p{L}\\p{N}_$])${esc}(?![\\p{L}\\p{N}_$])`, 'u').exec(lineText);
  if (m) return m.index + 1;
  const i = lineText.indexOf(name);
  return i >= 0 ? i + 1 : undefined;
}

function clip(text: string | undefined): string {
  const t = (text ?? '').trim();
  return t.length > TEXT_MAX ? `${t.slice(0, TEXT_MAX)}…` : t;
}

function emptyNote(canGrep: boolean): string {
  return `IDE의 언어 지원(확장)이 이 파일 형식을 모르거나 아직 분석 중일 수 있습니다.${canGrep ? ' grep으로 찾아보세요.' : ''}`;
}

export function formatSymbols(query: string, symbols: CodeSymbol[], canGrep: boolean, max = SYMBOLS_MAX): string {
  if (!symbols.length) return `"${query}"에 맞는 심볼이 없습니다. ${emptyNote(canGrep)}`;
  const lines = [`"${query}" 심볼 ${symbols.length}개`];
  for (const s of symbols.slice(0, max)) {
    const owner = s.container ? `${s.container}.` : '';
    lines.push(`${s.path}:${s.line} ${s.kind} ${owner}${s.name}${s.detail ? ` ${clip(s.detail)}` : ''}`);
  }
  if (symbols.length > max) lines.push(`…외 ${symbols.length - max}개. 이름을 더 길게 써서 좁히세요.`);
  return lines.join('\n');
}

export function formatOutline(path: string, symbols: CodeSymbol[], canGrep: boolean, max = OUTLINE_MAX): string {
  if (!symbols.length) return `${path}: 선언 목록이 없습니다. ${emptyNote(canGrep)}`;
  const lines = [`${path} 선언 ${symbols.length}개 (줄 범위 · 종류 · 이름)`];
  for (const s of symbols.slice(0, max)) {
    const range = s.endLine && s.endLine !== s.line ? `${s.line}-${s.endLine}` : `${s.line}`;
    lines.push(`${'  '.repeat(s.depth ?? 0)}${range} ${s.kind} ${s.name}${s.detail ? ` ${clip(s.detail)}` : ''}`);
  }
  if (symbols.length > max) lines.push(`…외 ${symbols.length - max}개.`);
  return lines.join('\n');
}

export function formatDefinitions(symbol: string, locs: CodeLocation[], canGrep: boolean): string {
  if (!locs.length) return `${symbol}의 선언을 찾지 못했습니다. ${emptyNote(canGrep)}`;
  return [`${symbol} 선언 ${locs.length}곳`, ...locs.map((l) => `${l.path}:${l.line}: ${clip(l.text)}`)].join('\n');
}

/** 참조는 파일별로 묶는다(같은 경로를 반복하지 않아 짧다). */
export function formatReferences(symbol: string, locs: CodeLocation[], canGrep: boolean, max = REFERENCES_MAX): string {
  if (!locs.length) return `${symbol}을(를) 쓰는 곳을 찾지 못했습니다. ${emptyNote(canGrep)}`;
  const sorted = [...locs].sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.column - b.column);
  const shown = sorted.slice(0, max);
  const files = new Set(sorted.map((l) => l.path)).size;
  const lines = [`${symbol} 참조 ${sorted.length}곳(파일 ${files}개, 선언 포함)`];
  let current = '';
  for (const l of shown) {
    if (l.path !== current) {
      current = l.path;
      lines.push(l.path);
    }
    lines.push(`  ${l.line}: ${clip(l.text)}`);
  }
  if (sorted.length > max) lines.push(`…외 ${sorted.length - max}곳. 범위를 좁히려면 더 구체적인 선언에서 찾으세요.`);
  return lines.join('\n');
}

function reqString(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v === 'string' && v.trim()) return v.trim();
  throw new Error(`${key} 인자(문자열)가 필요합니다.`);
}

function reqLine(args: Record<string, unknown>): number {
  const v = args.line;
  if (typeof v === 'number' && Number.isInteger(v) && v >= 1) return v;
  throw new Error('line 인자(1부터 시작하는 줄 번호)가 필요합니다.');
}

/** 모델이 준 (경로, 줄, 이름)을 IDE 위치로 바꾼다. 그 줄에 이름이 없으면 줄 내용을 보여 주며 거절한다. */
async function locate(nav: CodeNavigator, args: Record<string, unknown>): Promise<{ at: SymbolAt; symbol: string }> {
  const path = reqString(args, 'path');
  const line = reqLine(args);
  const symbol = reqString(args, 'symbol');
  const l = await nav.lineAt(path, line);
  if (!l) throw new Error(`${path}에 ${line}번째 줄이 없습니다.`);
  const column = symbolColumn(l.text, symbol);
  if (!column) throw new Error(`${l.path}:${line}에 "${symbol}"이(가) 없습니다. 그 줄 내용: ${clip(l.text)}`);
  return { at: { path: l.path, line, column }, symbol };
}

const POSITION_PARAMS = {
  type: 'object',
  properties: {
    path: { type: 'string', description: '워크스페이스 기준 상대 경로' },
    line: { type: 'integer', minimum: 1, description: 'symbol이 있는 줄(1부터, read_file의 줄 번호)' },
    symbol: { type: 'string', description: '그 줄에 있는 이름. 예: cancelOrder, OrderService' },
  },
  required: ['path', 'line', 'symbol'],
};

/**
 * 코드 탐색 툴 네 개. has: 이 대화에서 모델에게 주는 툴인지(결과 글이 빠진 툴을 가리키지 않게).
 */
export function createCodeNavTools(nav: CodeNavigator, has: (name: string) => boolean = () => true): Tool[] {
  const canGrep = has('grep');
  return [
    {
      name: 'find_symbol',
      readOnly: true,
      description: `클래스·메서드·필드 이름(일부)으로 선언 위치를 찾는다(최대 ${SYMBOLS_MAX}개). IDE의 언어 지원이 분석한 결과라 글자 검색보다 정확하다. 어디에 정의됐는지 모를 때 먼저 쓴다.`,
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: '이름 또는 이름 일부. 예: OrderService, cancelOrder' } },
        required: ['query'],
      },
      async run(args, signal) {
        const query = reqString(args, 'query');
        return formatSymbols(query, await nav.symbols(query, signal), canGrep);
      },
    },
    {
      name: 'file_outline',
      readOnly: true,
      description:
        '파일 안의 클래스·메서드 등 선언 목록을 줄 범위와 함께 돌려준다. 큰 파일은 먼저 이걸로 위치를 보고 read_file의 offset·limit로 필요한 부분만 읽는다.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: '워크스페이스 기준 상대 경로' } },
        required: ['path'],
      },
      async run(args, signal) {
        const r = await nav.outline(reqString(args, 'path'), signal);
        return formatOutline(r.path, r.symbols, canGrep);
      },
    },
    {
      name: 'go_to_definition',
      readOnly: true,
      description: 'path의 line 줄에 나오는 symbol이 선언된 곳을 찾는다. 호출하는 코드에서 메서드·클래스의 실제 정의로 넘어갈 때 쓴다.',
      parameters: POSITION_PARAMS,
      async run(args, signal) {
        const { at, symbol } = await locate(nav, args);
        return formatDefinitions(symbol, await nav.definition(at, signal), canGrep);
      },
    },
    {
      name: 'find_references',
      readOnly: true,
      description: `path의 line 줄에 나오는 symbol을 쓰는 곳을 모두 찾는다(최대 ${REFERENCES_MAX}곳, 파일별로 묶음). 메서드나 필드를 바꾸기 전에 영향받는 곳을 확인할 때 쓴다. 같은 이름의 다른 메서드는 섞이지 않는다.`,
      parameters: POSITION_PARAMS,
      async run(args, signal) {
        const { at, symbol } = await locate(nav, args);
        return formatReferences(symbol, await nav.references(at, signal), canGrep);
      },
    },
  ];
}
