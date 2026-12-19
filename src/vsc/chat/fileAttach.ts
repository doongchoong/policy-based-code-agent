import * as vscode from 'vscode';
import { errorText } from '../../core/async';
import { ATTACH_MAX_FILES, makeAttachment, type Attachment } from '../../core/attachments';
import type { MessageRouter } from '../../core/messageRouter';
import { PathError, type PathGuard } from '../../core/pathGuard';
import type { ChangeSet } from '../changeSet';
import { readTextForModel } from '../tools';
import type { PanelPort } from './panelPort';
import type { ChatFeature, Session } from './state';

/** @첨부: 고를 파일 찾기, 화면이 보낸 경로 거르기, 질문에 붙일 내용 읽기 */
export class FileAttach implements ChatFeature {
  /** 고르기용 파일 목록(잠깐 동안 다시 쓴다) */
  private index?: { at: number; folder: string; files: string[] };

  constructor(
    private readonly port: PanelPort,
    private readonly log: vscode.LogOutputChannel,
    private readonly changes: ChangeSet,
    private readonly guardFor: (folder: vscode.WorkspaceFolder) => PathGuard,
  ) {}

  register(router: MessageRouter): void {
    router.on('fileSearch', (m) => this.search(String(m.query ?? ''), m.id));
  }

  /**
   * 화면이 보낸 첨부 경로: 글자열만, 개수 상한까지. 워크스페이스 밖·막힌 경로는 이름도 쓰지 않고 뺀다.
   * (원격 설정의 blockedPaths와 파일 읽기는 세션을 연 뒤 read가 한 번 더 확인한다.)
   */
  pick(paths: unknown, folder: vscode.WorkspaceFolder): { list: string[]; rejected: number } {
    const list: string[] = [];
    let rejected = 0;
    if (Array.isArray(paths)) {
      const guard = this.guardFor(folder);
      for (const p of paths.slice(0, ATTACH_MAX_FILES)) {
        try {
          if (typeof p !== 'string') throw new PathError('경로가 아닙니다.');
          const rel = guard.resolve(p).rel;
          if (rel !== '.' && !list.includes(rel)) list.push(rel);
        } catch {
          rejected++;
        }
      }
    }
    return { list, rejected };
  }

  /** 질문에 붙인 파일을 세션의 경로 검사로 읽는다. 못 읽은 파일(밖·막힘·없음·바이너리)은 알리고 뺀다. */
  async read(paths: string[], session: Session, maxChars: number): Promise<Attachment[]> {
    const out: Attachment[] = [];
    for (const p of paths) {
      try {
        const { rel, text } = await readTextForModel(session.guard, this.changes, p);
        out.push(makeAttachment(rel, text, maxChars));
      } catch (e) {
        this.log.warn(`첨부를 읽지 못함: ${p}: ${errorText(e)}`);
        this.port.notice(`첨부한 ${p}을(를) 읽지 못해 빼고 보냅니다: ${errorText(e)}`);
      }
    }
    return out;
  }

  /**
   * 경로에 query가 들어간 파일을 찾는다(파일 이름 일치를 앞에). 빈 query면 열려 있는 탭의 파일.
   * 워크스페이스 밖·막힌 경로는 넣지 않는다.
   */
  private async search(query: string, id: unknown): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) return this.port.postRaw({ type: 'fileResults', id, items: [] });
    const guard = this.guardFor(folder);
    const relOf = (fsPath: string): string | undefined => {
      try {
        const r = guard.resolve(fsPath);
        return r.exists && r.rel !== '.' ? r.rel : undefined;
      } catch {
        return undefined;
      }
    };
    const q = query.trim().toLowerCase().slice(0, 200);
    let items: string[];
    if (!q) {
      const open = vscode.window.tabGroups.all
        .flatMap((g) => g.tabs)
        .map((t) => (t.input instanceof vscode.TabInputText && t.input.uri.scheme === 'file' ? relOf(t.input.uri.fsPath) : undefined));
      items = [...new Set(open.filter((p): p is string => !!p))];
    } else {
      const now = Date.now();
      if (!this.index || this.index.folder !== folder.uri.fsPath || now - this.index.at > 30_000) {
        const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, '**/*'), undefined, 20000);
        const files = uris.map((u) => relOf(u.fsPath)).filter((p): p is string => !!p);
        this.index = { at: now, folder: folder.uri.fsPath, files };
      }
      const score = (p: string): number => {
        const lower = p.toLowerCase();
        const name = lower.slice(lower.lastIndexOf('/') + 1);
        if (name === q) return 0;
        if (name.startsWith(q)) return 1;
        if (name.includes(q)) return 2;
        return lower.includes(q) ? 3 : -1;
      };
      items = this.index.files
        .map((p) => ({ p, s: score(p) }))
        .filter((x) => x.s >= 0)
        .sort((a, b) => a.s - b.s || a.p.length - b.p.length || a.p.localeCompare(b.p))
        .map((x) => x.p);
    }
    this.port.postRaw({ type: 'fileResults', id, query, items: items.slice(0, 30).map((p) => ({ path: p })) });
  }
}
