// 코드 탐색의 VS Code 쪽: 언어 지원 확장이 등록한 제공자에게 묻고, 결과를 core 형식(상대 경로, 1부터)으로 바꾼다.
// 워크스페이스 밖·막힌 경로는 이름도 넣지 않고 뺀다. 툴의 이름·설명·결과 글은 src/core/codeNav.ts가 정한다.
import * as vscode from 'vscode';
import { withTimeout } from '../core/async';
import type { CodeLocation, CodeNavigator, CodeSymbol, SymbolAt } from '../core/codeNav';
import { PathError, type PathGuard } from '../core/pathGuard';

/** 언어 서버가 멈춰 있어도 툴이 끝나게 한다. */
const QUERY_TIMEOUT_MS = 20_000;
/** 결과 줄 내용을 읽을 위치 수 상한(참조가 아주 많을 때 파일을 다 열지 않게) */
const LOCATIONS_MAX = 300;

function kindName(k: vscode.SymbolKind): string {
  return (vscode.SymbolKind[k] ?? 'symbol').toLowerCase();
}

function isDocumentSymbol(s: vscode.DocumentSymbol | vscode.SymbolInformation): s is vscode.DocumentSymbol {
  return 'children' in s;
}

export class VscodeNavigator implements CodeNavigator {
  constructor(private readonly guard: PathGuard) {}

  /** 워크스페이스 안이고 막히지 않은 파일이면 상대 경로, 아니면 undefined */
  private relOf(uri: vscode.Uri): string | undefined {
    if (uri.scheme !== 'file') return undefined;
    try {
      return this.guard.resolve(uri.fsPath).rel;
    } catch (e) {
      if (e instanceof PathError) return undefined;
      throw e;
    }
  }

  private async open(path: string): Promise<{ rel: string; doc: vscode.TextDocument }> {
    const r = this.guard.resolve(path);
    if (!r.exists) throw new Error(`파일이 없습니다: ${r.rel}`);
    return { rel: r.rel, doc: await vscode.workspace.openTextDocument(vscode.Uri.file(r.abs)) };
  }

  private query<T>(command: string, signal: AbortSignal, ...args: unknown[]): Promise<T | undefined> {
    return withTimeout(
      vscode.commands.executeCommand<T>(command, ...args),
      QUERY_TIMEOUT_MS,
      'IDE의 언어 지원이 응답하지 않습니다(20초). 프로젝트를 아직 분석 중일 수 있습니다.',
      signal,
    );
  }

  /** 위치 목록에 그 줄 내용을 붙이고, 밖·막힌 경로와 겹치는 위치를 뺀다. */
  private async withText(items: Array<{ uri: vscode.Uri; range: vscode.Range }>): Promise<CodeLocation[]> {
    const out: CodeLocation[] = [];
    const seen = new Set<string>();
    const docs = new Map<string, vscode.TextDocument | undefined>();
    for (const { uri, range } of items.slice(0, LOCATIONS_MAX)) {
      const rel = this.relOf(uri);
      if (!rel) continue;
      const key = `${rel}:${range.start.line}:${range.start.character}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!docs.has(uri.toString())) {
        docs.set(uri.toString(), await vscode.workspace.openTextDocument(uri).then((d) => d, () => undefined));
      }
      const doc = docs.get(uri.toString());
      const text = doc && range.start.line < doc.lineCount ? doc.lineAt(range.start.line).text : undefined;
      out.push({ path: rel, line: range.start.line + 1, column: range.start.character + 1, ...(text !== undefined ? { text } : {}) });
    }
    return out;
  }

  async lineAt(path: string, line: number): Promise<{ path: string; text: string } | undefined> {
    const { rel, doc } = await this.open(path);
    return line <= doc.lineCount ? { path: rel, text: doc.lineAt(line - 1).text } : undefined;
  }

  async symbols(query: string, signal: AbortSignal): Promise<CodeSymbol[]> {
    const found = (await this.query<vscode.SymbolInformation[]>('vscode.executeWorkspaceSymbolProvider', signal, query)) ?? [];
    const out: CodeSymbol[] = [];
    for (const s of found) {
      const rel = this.relOf(s.location.uri);
      if (!rel) continue;
      out.push({
        name: s.name,
        kind: kindName(s.kind),
        ...(s.containerName ? { container: s.containerName } : {}),
        path: rel,
        line: s.location.range.start.line + 1,
      });
    }
    return out;
  }

  async outline(path: string, signal: AbortSignal): Promise<{ path: string; symbols: CodeSymbol[] }> {
    const { rel, doc } = await this.open(path);
    const found =
      (await this.query<Array<vscode.DocumentSymbol | vscode.SymbolInformation>>('vscode.executeDocumentSymbolProvider', signal, doc.uri)) ??
      [];
    const out: CodeSymbol[] = [];
    const walk = (s: vscode.DocumentSymbol | vscode.SymbolInformation, depth: number) => {
      const range = isDocumentSymbol(s) ? s.range : s.location.range;
      out.push({
        name: s.name,
        kind: kindName(s.kind),
        ...(isDocumentSymbol(s) && s.detail ? { detail: s.detail } : {}),
        path: rel,
        line: range.start.line + 1,
        endLine: range.end.line + 1,
        depth,
      });
      if (isDocumentSymbol(s)) for (const c of [...s.children].sort((a, b) => a.range.start.compareTo(b.range.start))) walk(c, depth + 1);
    };
    const top = [...found].sort((a, b) =>
      (isDocumentSymbol(a) ? a.range : a.location.range).start.compareTo((isDocumentSymbol(b) ? b.range : b.location.range).start),
    );
    for (const s of top) walk(s, 0);
    return { path: rel, symbols: out };
  }

  async definition(at: SymbolAt, signal: AbortSignal): Promise<CodeLocation[]> {
    const { doc } = await this.open(at.path);
    const pos = new vscode.Position(at.line - 1, at.column - 1);
    const found =
      (await this.query<Array<vscode.Location | vscode.LocationLink>>('vscode.executeDefinitionProvider', signal, doc.uri, pos)) ?? [];
    return this.withText(
      found.map((d) =>
        'targetUri' in d ? { uri: d.targetUri, range: d.targetSelectionRange ?? d.targetRange } : { uri: d.uri, range: d.range },
      ),
    );
  }

  async references(at: SymbolAt, signal: AbortSignal): Promise<CodeLocation[]> {
    const { doc } = await this.open(at.path);
    const pos = new vscode.Position(at.line - 1, at.column - 1);
    const found = (await this.query<vscode.Location[]>('vscode.executeReferenceProvider', signal, doc.uri, pos)) ?? [];
    return this.withText(found.map((l) => ({ uri: l.uri, range: l.range })));
  }
}
