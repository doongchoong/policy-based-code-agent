import * as fs from 'node:fs';
import * as vscode from 'vscode';
import { TurnCheckpoints } from '../core/checkpoints';

/**
 * applied  : 편집기에 반영함(검토 모드면 저장 전, 자동 모드면 저장까지). 삭제·이름 바꾸기는 개발자가 적용해 끝난 것
 * pending  : 파일은 그대로 두고 수정 내용만 쌓아 둠(체크아웃 전이거나 작업 모드가 '제안만'). 삭제·이름 바꾸기는 늘 여기서 시작한다
 * conflict : 적용하려 했지만 그사이 파일이 바뀌어 반영하지 않음
 */
export type ChangeStatus = 'applied' | 'pending' | 'conflict';

/** edit: 내용 수정·새 파일, delete: 삭제 제안, rename: 이름 바꾸기(옮기기) 제안 */
export type ChangeKind = 'edit' | 'delete' | 'rename';

export interface Change {
  rel: string;
  uri: vscode.Uri;
  kind: ChangeKind;
  /** 처음 손댈 때의 내용. pending은 이 내용을 기준으로 적용 가능 여부(충돌)를 판단한다. */
  original: string;
  /** pending·conflict일 때 제안 내용 */
  proposed: string;
  status: ChangeStatus;
  isNew: boolean;
  /** 제안을 처음 만들 때 디스크 내용(바이트). 편집기가 아직 디스크 변경을 못 따라왔어도 충돌을 잡는다. */
  diskSnapshot?: Buffer;
  /** rename: 새 경로 */
  to?: string;
  toUri?: vscode.Uri;
  /**
   * 제안이 덮은 편집 기록(이미 편집기에 반영한 수정). 삭제·이름 바꾸기 제안, 또는 반영한 뒤에 쌓은 수정 제안
   * ('제안만' 모드로 바꿨거나 도중에 읽기 전용이 된 파일)이 덮는다. 제안을 버리면 되살리고, 수정 제안을 적용하면 하나로 합친다.
   */
  prev?: Change;
  /** 체크아웃 때문이 아니라 작업 모드('제안만') 때문에 쌓은 제안 */
  suggested?: boolean;
  /** 에이전트가 처음 고칠 때 개발자가 저장하지 않은 변경이 있었는지. 있었으면 자동 모드도 저장하지 않는다 */
  dirtyAtStart?: boolean;
  /**
   * 에이전트의 마지막 수정 뒤에 저장한 적이 있는지(저장 이벤트로만 켠다). 저장하지 않고 닫거나 되돌리면
   * 편집기는 "저장 안 된 변경 없음"이 되지만 이 값은 꺼진 채라 버려진 것을 알 수 있다.
   */
  savedSinceEdit?: boolean;
}

/** 턴 단위 되돌리기: 질문이 처음 손대기 전의 상태 */
interface Snapshot {
  uri: vscode.Uri;
  /** 그때의 변경 세트 항목(없었으면 undefined) */
  entry?: Change;
  /** 에이전트가 편집기에 바로 고치기 전 내용(바로 고친 경우만) */
  text?: string;
  /** 바로 고치기 전에 파일이 있었는지(write_file로 만든 새 파일이면 false) */
  existed: boolean;
}

export interface RewindResult {
  /** 되돌린 파일 */
  reverted: string[];
  /** 되돌리지 않은 파일과 이유 */
  skipped: string[];
}

function cloneChange(c: Change | undefined): Change | undefined {
  return c ? { ...c, ...(c.prev ? { prev: { ...c.prev } } : {}) } : undefined;
}

export interface ChangeView {
  rel: string;
  status: ChangeStatus;
  isNew: boolean;
  kind: ChangeKind;
  to?: string;
  /** 작업 모드('제안만') 때문에 쌓은 제안 */
  suggested?: true;
  /** 편집기에 반영한 수정이 지금 저장된 상태인지 */
  saved?: boolean;
  /** 반영한 수정을 저장하지 않고 닫았거나 되돌림(디스크에 없음) */
  discarded?: true;
}

/** 반영한 수정의 저장 상태: 저장 전(편집기에만), 저장함, 버려짐(저장하지 않고 닫았거나 되돌림) */
type SaveState = 'dirty' | 'saved' | 'discarded';

const KIND_NAME: Record<Exclude<ChangeKind, 'edit'>, string> = { delete: '삭제', rename: '이름 바꾸기' };

/** "삭제 제안" 같은 이름. 모델에게 주는 오류 글에 쓴다. */
export function proposalName(c: Change): string {
  return c.kind === 'edit' ? '수정 제안' : `${KIND_NAME[c.kind]} 제안`;
}

function exists(abs: string): boolean {
  try {
    fs.statSync(abs);
    return true;
  } catch {
    return false;
  }
}

export const SCHEME = 'codeagent';

function openDocument(uri: vscode.Uri): vscode.TextDocument | undefined {
  return vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && d.uri.fsPath === uri.fsPath);
}

function readBytes(abs: string): Buffer | undefined {
  try {
    return fs.readFileSync(abs);
  } catch {
    return undefined;
  }
}

export function isWritable(abs: string): boolean {
  try {
    fs.accessSync(abs, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** 에이전트가 이번 세션에서 손댄 파일 목록. diff 화면용 가상 문서(원본·제안)도 제공한다. */
export class ChangeSet implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly changes = new Map<string, Change>();
  /** 턴 단위 되돌리기 기록 */
  private readonly checkpoints = new TurnCheckpoints<Snapshot>();
  /** 에이전트가 마지막으로 편집기에 써 둔 내용. 되돌릴 때, 그 뒤에 사람이 고쳤는지 본다. */
  private readonly agentText = new Map<string, string>();
  private readonly contentEmitter = new vscode.EventEmitter<vscode.Uri>();
  private readonly updateEmitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.contentEmitter.event;
  readonly onDidUpdate = this.updateEmitter.event;
  /** 반영한 수정마다 마지막으로 화면에 알린 저장 상태. 바뀔 때만 목록을 다시 보낸다 */
  private readonly shownState = new Map<string, SaveState>();
  private readonly watchers: vscode.Disposable[] = [
    vscode.workspace.onDidSaveTextDocument((d) => this.saveStateMaybeChanged(d, true)),
    vscode.workspace.onDidChangeTextDocument((e) => this.saveStateMaybeChanged(e.document)),
    vscode.workspace.onDidCloseTextDocument((d) => this.saveStateMaybeChanged(d)),
  ];

  get(rel: string): Change | undefined {
    return this.changes.get(rel);
  }

  list(): ChangeView[] {
    return [...this.changes.values()].map((c) => {
      const state = this.saveState(c);
      if (state) this.shownState.set(c.rel, state);
      return {
        rel: c.rel,
        status: c.status,
        isNew: c.isNew,
        kind: c.kind,
        ...(c.to ? { to: c.to } : {}),
        ...(c.suggested && c.status !== 'applied' ? { suggested: true as const } : {}),
        ...(state ? { saved: state === 'saved' } : {}),
        ...(state === 'discarded' ? { discarded: true as const } : {}),
      };
    });
  }

  /**
   * 반영한 수정의 저장 상태. 편집기에 저장 안 된 변경이 있으면 저장 전, 없으면 그 뒤에 저장했는지로 가른다
   * (저장하지 않고 닫거나 되돌려도 편집기는 "변경 없음"이 되므로 저장 이벤트를 따로 본다). 수정이 아니면 undefined.
   */
  private saveState(c: Change): SaveState | undefined {
    if (c.kind !== 'edit' || c.status !== 'applied') return undefined;
    if (openDocument(c.uri)?.isDirty) return 'dirty';
    return c.savedSinceEdit ? 'saved' : 'discarded';
  }

  /** 반영한 파일의 저장 상태가 바뀌었으면(저장·다시 고침·닫음·되돌림) 목록을 다시 보낸다. */
  private saveStateMaybeChanged(doc: vscode.TextDocument, saved = false): void {
    if (doc.uri.scheme !== 'file') return;
    for (const c of this.changes.values()) {
      if (c.uri.fsPath !== doc.uri.fsPath || c.kind !== 'edit' || c.status !== 'applied') continue;
      if (saved) c.savedSinceEdit = true;
      // 닫힘 이벤트 때는 아직 열린 문서 목록에 남아 있을 수 있어 한 박자 뒤에 본다.
      setTimeout(() => {
        if (this.changes.get(c.rel) === c && this.shownState.get(c.rel) !== this.saveState(c)) this.updateEmitter.fire();
      }, 0);
      return;
    }
  }

  /**
   * 자동 모드에서 이 파일을 저장해도 되는지(고치기 전에 본다). 저장하지 않은 내용이 없거나,
   * 있어도 에이전트가 써 둔 그대로(개발자가 고치지 않은 파일을 에이전트가 고침)면 된다.
   * 개발자의 저장하지 않은 변경까지 저장하게 되는 경우는 저장하지 않는다.
   */
  mayAutoSave(rel: string, doc: vscode.TextDocument): boolean {
    if (!doc.isDirty) return true;
    const c = this.changes.get(rel);
    return !!c && c.kind === 'edit' && c.status === 'applied' && !c.dirtyAtStart && this.agentText.get(rel) === doc.getText();
  }

  /**
   * 편집기의 문서를 저장한다. 저장할 때 포맷 같은 것이 내용을 바꿀 수 있어서, 저장한 내용을 에이전트가 쓴 내용으로 다시 기억한다
   * (그래야 되돌리기가 "에이전트가 고친 뒤 바뀐 파일"로 잘못 보지 않는다). 저장하지 못하면 false.
   */
  async save(rel: string, doc: vscode.TextDocument): Promise<boolean> {
    const ok = await doc.save();
    const c = this.changes.get(rel);
    if (ok && c) {
      this.agentText.set(rel, doc.getText());
      c.savedSinceEdit = true;
    }
    this.updateEmitter.fire();
    return ok;
  }

  /** 적용하지 않은 수정 제안 내용(체크아웃 대기·'제안만' 모드). read_file·grep이 이 내용을 돌려줘서 편집이 꼬이지 않게 한다. */
  pendingContent(rel: string): string | undefined {
    const c = this.changes.get(rel);
    return c && c.kind === 'edit' && c.status !== 'applied' ? c.proposed : undefined;
  }

  /** 아직 처리하지 않은 제안(수정·삭제·이름 바꾸기). 있으면 그 파일에 다른 작업을 겹쳐 쌓지 않는다. */
  unresolved(rel: string): Change | undefined {
    const c = this.changes.get(rel);
    return c && c.status !== 'applied' ? c : undefined;
  }

  /** 적용하지 않은 이름 바꾸기 제안이 이 경로로 옮기려 하는지 */
  renameTargetOf(rel: string): Change | undefined {
    for (const c of this.changes.values()) if (c.kind === 'rename' && c.status !== 'applied' && c.to === rel) return c;
    return undefined;
  }

  /** 질문 하나를 시작·끝낸다. 그동안 처음 손대는 파일마다 손대기 전 상태를 남긴다(턴 단위 되돌리기). */
  beginTurn(scope: string, turn: number): void {
    this.checkpoints.begin(scope, turn);
  }

  endTurn(): void {
    this.checkpoints.end();
  }

  /** 그 대화의 turn번 질문부터 되돌릴 파일 기록이 있는지 */
  hasCheckpoints(scope: string, turn: number): boolean {
    return this.checkpoints.hasSince(scope, turn);
  }

  /** 대화를 지웠을 때 그 대화의 되돌리기 기록도 지운다. */
  dropCheckpoints(scope: string): void {
    this.checkpoints.drop(scope);
  }

  private snapshot(rel: string, uri: vscode.Uri, text?: string, existed = true): void {
    this.checkpoints.touch(rel, () => ({ uri, entry: cloneChange(this.changes.get(rel)), ...(text !== undefined ? { text } : {}), existed }));
  }

  /**
   * 그 대화의 turn번 질문 전으로 되돌린다: 그 뒤 질문들이 바로 고친 파일은 내용을, 쌓은 제안은 목록을 되돌린다.
   * 에이전트가 고친 뒤 사람이 또 고친 파일, 개발자가 이미 적용한 제안은 건드리지 않고 skipped로 알린다.
   */
  async rewind(scope: string, turn: number, opts: { save?: boolean } = {}): Promise<RewindResult> {
    const out: RewindResult = { reverted: [], skipped: [] };
    for (const [rel, list] of this.checkpoints.takeSince(scope, turn)) {
      const first = list[0].state;
      const textSnap = list.find((c) => c.state.text !== undefined)?.state;
      const current = this.changes.get(rel);
      if (current && current.status === 'applied' && current.kind !== 'edit') {
        out.skipped.push(`${rel}: 개발자가 이미 적용한 ${KIND_NAME[current.kind]}라 되돌리지 않았습니다.`);
        continue;
      }
      if (!textSnap && current?.status === 'applied' && first.entry?.status !== 'applied') {
        out.skipped.push(`${rel}: 개발자가 이미 적용한 제안이라 되돌리지 않았습니다(편집기에서 되돌리세요).`);
        continue;
      }
      if (textSnap) {
        const why = await this.restoreText(rel, textSnap, opts.save === true);
        if (why) {
          out.skipped.push(`${rel}: ${why}`);
          continue;
        }
      }
      if (first.entry) this.changes.set(rel, first.entry);
      else this.changes.delete(rel);
      const kept = first.entry?.status === 'applied' && first.entry.kind === 'edit';
      const now = kept ? openDocument(first.uri)?.getText() : undefined;
      if (now !== undefined) this.agentText.set(rel, now);
      else this.agentText.delete(rel);
      out.reverted.push(rel);
      this.fire(rel);
    }
    return out;
  }

  /**
   * 편집기 내용을 손대기 전으로. 못 하면 이유를 돌려준다.
   * save(자동 모드)면, 되돌리기 전에 저장된 상태였던 파일은 되돌린 뒤 저장까지 해서 디스크도 원래대로 만든다.
   */
  private async restoreText(rel: string, snap: Snapshot, save: boolean): Promise<string | undefined> {
    const expected = this.agentText.get(rel);
    let doc = openDocument(snap.uri);
    if (!doc) {
      if (!exists(snap.uri.fsPath)) return snap.existed ? '파일이 없어져 되돌리지 않았습니다.' : undefined;
      doc = await vscode.workspace.openTextDocument(snap.uri);
    }
    const edit = new vscode.WorkspaceEdit();
    if (expected === undefined || doc.getText() !== expected) {
      // 에이전트의 수정을 저장하지 않고 닫았거나 되돌려(버려짐) 이미 손대기 전 내용이면 되돌릴 것이 없다.
      // 새로 만든 파일이면 그때 생긴 빈 파일만 남아 있으니 지운다.
      if (!doc.isDirty && doc.getText() === (snap.text ?? '')) {
        if (snap.existed) return undefined;
        edit.deleteFile(snap.uri, { ignoreIfNotExists: true });
        return (await vscode.workspace.applyEdit(edit)) ? undefined : '편집기가 새 파일 지우기를 거부했습니다.';
      }
      return '에이전트가 고친 뒤 내용이 또 바뀌어 되돌리지 않았습니다(직접 확인하세요).';
    }
    if (!snap.existed) {
      // 이 질문들이 새로 만든 파일: 지운다(files.enableTrash가 켜져 있으면 휴지통으로).
      edit.deleteFile(snap.uri, { ignoreIfNotExists: true });
      return (await vscode.workspace.applyEdit(edit)) ? undefined : '편집기가 새 파일 지우기를 거부했습니다.';
    }
    const wasSaved = !doc.isDirty;
    edit.replace(snap.uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), snap.text ?? '');
    if (!(await vscode.workspace.applyEdit(edit))) return '편집기가 되돌리기를 거부했습니다.';
    // 저장할 때 포맷이 바뀔 수 있지만, 되돌린 뒤라 에이전트 내용으로 기억할 필요는 없다.
    if (save && wasSaved && !(await doc.save())) return '편집기에서는 되돌렸지만 저장하지 못했습니다(직접 저장하세요).';
    return undefined;
  }

  /** dirtyBefore: 고치기 전에 개발자가 저장하지 않은 변경이 있었는지(처음 고칠 때만 남긴다) */
  recordApplied(rel: string, uri: vscode.Uri, before: string, isNew = false, dirtyBefore = false): void {
    this.snapshot(rel, uri, before, !isNew);
    this.agentText.set(rel, openDocument(uri)?.getText() ?? '');
    const c = this.changes.get(rel);
    if (c?.status === 'applied' && c.kind === 'edit') {
      c.savedSinceEdit = false; // 새로 고쳤으니 저장 전. 처음 손대기 전 내용은 유지한다.
      this.fire(rel);
      return;
    }
    this.changes.set(rel, {
      rel,
      uri,
      kind: 'edit',
      original: before,
      proposed: '',
      status: 'applied',
      isNew,
      dirtyAtStart: dirtyBefore,
      savedSinceEdit: false,
    });
    this.fire(rel);
  }

  /**
   * 수정 제안. suggested: 작업 모드('제안만') 때문에 쌓는 제안. isNew: 아직 없는 파일을 만들자는 제안
   * (적용하면 그때 만든다).
   */
  recordPending(rel: string, uri: vscode.Uri, original: string, proposed: string, opts: { suggested?: boolean; isNew?: boolean } = {}): void {
    this.snapshot(rel, uri);
    const c = this.changes.get(rel);
    if (c && c.kind === 'edit' && c.status !== 'applied') {
      c.proposed = proposed;
      c.status = 'pending';
      if (opts.suggested) c.suggested = true;
    } else {
      // 이미 반영한 수정이 있으면 그 기록(처음 원본)을 남겨 둔다. 버리면 되살리고, 적용하면 합친다.
      const applied = c?.status === 'applied' && c.kind === 'edit' ? c : undefined;
      this.changes.set(rel, {
        rel,
        uri,
        kind: 'edit',
        original,
        proposed,
        status: 'pending',
        isNew: opts.isNew === true,
        diskSnapshot: readBytes(uri.fsPath),
        ...(opts.suggested ? { suggested: true } : {}),
        ...(applied ? { prev: applied } : {}),
      });
    }
    this.fire(rel);
  }

  /** 삭제 제안. 파일은 그대로 두고, 개발자가 적용해야 지운다. current는 지금 내용(비교 화면용, 바이너리면 빈 글). */
  recordDelete(rel: string, uri: vscode.Uri, current: string): void {
    this.recordOp({ rel, uri, kind: 'delete', original: current, proposed: '', status: 'pending', isNew: false });
  }

  /** 이름 바꾸기 제안. 파일은 원래 경로에 그대로 두고, 개발자가 적용해야 옮긴다. */
  recordRename(rel: string, uri: vscode.Uri, to: string, toUri: vscode.Uri, current: string): void {
    this.recordOp({ rel, uri, kind: 'rename', to, toUri, original: current, proposed: current, status: 'pending', isNew: false });
  }

  private recordOp(c: Change): void {
    this.snapshot(c.rel, c.uri);
    const prev = this.changes.get(c.rel);
    this.changes.set(c.rel, {
      ...c,
      diskSnapshot: readBytes(c.uri.fsPath),
      ...(prev?.status === 'applied' && prev.kind === 'edit' ? { prev } : {}),
    });
    this.fire(c.rel);
  }

  /** 적용하지 않은 수정 제안(삭제·이름 바꾸기는 하나씩 확인하고 적용하도록 뺀다) */
  pendingEdits(): ChangeView[] {
    return this.list().filter((c) => c.status === 'pending' && c.kind === 'edit');
  }

  /** 변경 세트에서 파일 이름을 눌렀을 때 열 문서. 지운 파일은 지우기 전 내용(읽기 전용)을, 옮긴 파일은 새 경로를 연다. */
  openTarget(rel: string): vscode.Uri | undefined {
    const c = this.changes.get(rel);
    if (!c) return undefined;
    if (c.status === 'applied' && c.kind === 'delete') return this.virtualUri(rel, 'original');
    if (c.status === 'applied' && c.kind === 'rename' && c.toUri) return c.toUri;
    // 아직 만들지 않은 새 파일 제안은 제안 내용을 연다.
    if (c.isNew && c.status !== 'applied') return this.virtualUri(rel, 'proposed');
    return c.uri;
  }

  /**
   * 개발자가 "적용"을 누르면: 쓰기 권한과 충돌을 다시 확인하고 편집기에 반영한다.
   * save(자동 모드)면 저장까지 한다. 개발자가 저장하지 않은 변경이 있던 파일은 저장하지 않는다.
   */
  async apply(rel: string, opts: { save?: boolean } = {}): Promise<string> {
    const c = this.changes.get(rel);
    if (!c || c.status === 'applied') return `${rel}: 적용할 제안이 없습니다.`;
    if (c.kind === 'delete') return this.applyDelete(c);
    if (c.kind === 'rename') return this.applyRename(c);
    if (c.isNew) return this.applyCreate(c, opts.save === true);
    if (!isWritable(c.uri.fsPath)) return `${rel}: 아직 읽기 전용입니다. 체크아웃한 뒤 다시 적용하세요.`;

    const doc = await vscode.workspace.openTextDocument(c.uri);
    const dirtyBefore = doc.isDirty;
    const disk = readBytes(c.uri.fsPath);
    const diskChanged = c.diskSnapshot !== undefined && (disk === undefined || !disk.equals(c.diskSnapshot));
    if (doc.getText() !== c.original || diskChanged) {
      c.status = 'conflict';
      this.fire(rel);
      return `${rel}: 제안을 만든 뒤 파일이 바뀌어 적용하지 않았습니다(충돌). 비교 화면을 보고 버리거나 다시 요청하세요.`;
    }
    const edit = new vscode.WorkspaceEdit();
    edit.replace(c.uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), c.proposed);
    if (!(await vscode.workspace.applyEdit(edit))) {
      return `${rel}: 편집기가 변경을 거부했습니다. 파일이 편집기에서 읽기 전용으로 열려 있으면 닫았다가 다시 적용하세요.`;
    }
    c.status = 'applied';
    c.proposed = '';
    c.dirtyAtStart = dirtyBefore;
    c.suggested = undefined;
    c.diskSnapshot = undefined;
    c.savedSinceEdit = false;
    if (c.prev) {
      // 앞서 반영한 수정과 하나로 합친다: 비교 화면의 원본은 처음 원본, 저장 판단도 처음 상태를 따른다.
      c.original = c.prev.original;
      c.isNew = c.prev.isNew;
      c.dirtyAtStart = c.prev.dirtyAtStart;
      c.prev = undefined;
    }
    this.agentText.set(rel, doc.getText());
    this.fire(rel);
    return this.afterApply(rel, doc, opts.save === true, dirtyBefore);
  }

  private async afterApply(rel: string, doc: vscode.TextDocument, save: boolean, dirtyBefore: boolean): Promise<string> {
    if (!save) return `${rel}: 적용했습니다(저장 전 상태).`;
    if (dirtyBefore) return `${rel}: 적용했습니다. 저장하지 않은 변경이 있던 파일이라 저장하지 않았습니다.`;
    return (await this.save(rel, doc)) ? `${rel}: 적용하고 저장했습니다.` : `${rel}: 적용했지만 저장하지 못했습니다(저장 전 상태).`;
  }

  /** 새 파일 제안 적용: 그 경로에 아직 파일이 없어야 한다. */
  private async applyCreate(c: Change, save: boolean): Promise<string> {
    const { rel } = c;
    if (exists(c.uri.fsPath)) {
      c.status = 'conflict';
      this.fire(rel);
      return `${rel}: 새 파일을 제안한 뒤 그 경로에 파일이 생겨 만들지 않았습니다(충돌). 비교 화면을 보고 버리거나 다시 요청하세요.`;
    }
    const edit = new vscode.WorkspaceEdit();
    edit.createFile(c.uri, { ignoreIfExists: false, overwrite: false });
    if (c.proposed) edit.insert(c.uri, new vscode.Position(0, 0), c.proposed);
    if (!(await vscode.workspace.applyEdit(edit))) return `${rel}: 파일을 만들지 못했습니다.`;
    const doc = await vscode.workspace.openTextDocument(c.uri);
    c.status = 'applied';
    c.proposed = '';
    c.diskSnapshot = undefined;
    c.dirtyAtStart = false;
    c.savedSinceEdit = false;
    this.agentText.set(rel, doc.getText());
    this.fire(rel);
    if (!save) return `${rel}: 새 파일을 만들었습니다(내용은 저장 전 상태).`;
    return (await this.save(rel, doc)) ? `${rel}: 새 파일을 만들고 저장했습니다.` : `${rel}: 새 파일을 만들었지만 저장하지 못했습니다.`;
  }

  /**
   * 삭제: 읽기 전용(형상관리 대상)이면 지우지 않는다. 형상관리 도구로 지워야 이력이 남기 때문이다.
   * VS Code의 파일 지우기와 같은 길(WorkspaceEdit)이라 files.enableTrash가 켜져 있으면 휴지통으로 간다.
   */
  private async applyDelete(c: Change): Promise<string> {
    const { rel } = c;
    if (!exists(c.uri.fsPath)) {
      this.settle(c);
      return `${rel}: 이미 지워져 있습니다(형상관리 도구 등에서 지운 것으로 봅니다).`;
    }
    if (!isWritable(c.uri.fsPath)) {
      return `${rel}: 읽기 전용 파일이라 지우지 않았습니다. 형상관리 대상이면 형상관리 도구에서 지우세요. 지운 뒤 적용을 누르면 목록이 정리됩니다.`;
    }
    if (openDocument(c.uri)?.isDirty) {
      return `${rel}: 저장하지 않은 변경이 있어 지우지 않았습니다. 저장하거나 되돌린 뒤 다시 적용하세요.`;
    }
    const disk = readBytes(c.uri.fsPath);
    if (c.diskSnapshot !== undefined && (disk === undefined || !disk.equals(c.diskSnapshot))) {
      c.status = 'conflict';
      this.fire(rel);
      return `${rel}: 삭제를 제안한 뒤 파일이 바뀌어 지우지 않았습니다(충돌). 비교 화면을 보고 버리거나 다시 요청하세요.`;
    }
    const edit = new vscode.WorkspaceEdit();
    edit.deleteFile(c.uri, { ignoreIfNotExists: true });
    if (!(await vscode.workspace.applyEdit(edit))) return `${rel}: 편집기가 삭제를 거부했습니다.`;
    this.settle(c);
    return `${rel}: 지웠습니다.`;
  }

  /**
   * 이름 바꾸기: 읽기 전용이면 옮기지 않는다(형상관리 도구로 옮겨야 이력이 이어진다).
   * 내용이 바뀐 것은 문제 삼지 않는다(옮기면 내용도 같이 간다). 새 경로에 파일이 생겼으면 충돌.
   */
  private async applyRename(c: Change): Promise<string> {
    const { rel } = c;
    const to = c.to!;
    const toUri = c.toUri!;
    const fromExists = exists(c.uri.fsPath);
    const toExists = exists(toUri.fsPath);
    if (!fromExists && toExists) {
      this.settle(c);
      return `${rel} → ${to}: 이미 옮겨져 있습니다(형상관리 도구 등에서 옮긴 것으로 봅니다).`;
    }
    if (!fromExists || toExists) {
      c.status = 'conflict';
      this.fire(rel);
      return !fromExists
        ? `${rel}: 파일이 없어져 옮기지 않았습니다(충돌). 버리거나 다시 요청하세요.`
        : `${to}: 그 경로에 이미 파일이 있어 옮기지 않았습니다(충돌). 버리거나 다시 요청하세요.`;
    }
    if (!isWritable(c.uri.fsPath)) {
      return `${rel}: 읽기 전용 파일이라 옮기지 않았습니다. 형상관리 대상이면 형상관리 도구에서 옮기세요. 옮긴 뒤 적용을 누르면 목록이 정리됩니다.`;
    }
    const edit = new vscode.WorkspaceEdit();
    edit.renameFile(c.uri, toUri, { overwrite: false });
    if (!(await vscode.workspace.applyEdit(edit))) return `${rel}: 편집기가 이름 바꾸기를 거부했습니다.`;
    this.settle(c);
    return `${rel} → ${to}: 옮겼습니다.`;
  }

  /** 삭제·이름 바꾸기를 끝난 것으로 표시한다(목록에는 무엇을 했는지 남긴다). */
  private settle(c: Change): void {
    c.status = 'applied';
    c.prev = undefined;
    c.diskSnapshot = undefined;
    this.fire(c.rel);
  }

  discard(rel: string): void {
    const c = this.changes.get(rel);
    if (!c || c.status === 'applied') return;
    // 이미 반영한 수정 기록을 덮은 제안(삭제·이름 바꾸기·수정)이면 그 기록을 되살린다.
    if (c.prev) this.changes.set(rel, c.prev);
    else this.changes.delete(rel);
    this.fire(rel);
  }

  /** 비교 화면을 연다. 변경 세트에 없으면(이미 버림) false. */
  async showDiff(rel: string): Promise<boolean> {
    const c = this.changes.get(rel);
    if (!c) return false;
    if (c.kind === 'delete') {
      const title = c.status === 'applied' ? `${rel}: 지운 내용` : `${rel}: 삭제 제안`;
      await vscode.commands.executeCommand('vscode.diff', this.virtualUri(rel, 'original'), this.virtualUri(rel, 'proposed'), title);
      return true;
    }
    if (c.kind === 'rename') {
      // 제안 단계에서는 내용이 같으니 파일을 열기만 한다. 옮긴 뒤에는 제안할 때 내용 ↔ 새 경로를 비교한다.
      if (c.status === 'applied' && c.toUri) {
        await vscode.commands.executeCommand('vscode.diff', this.virtualUri(rel, 'original'), c.toUri, `${rel} → ${c.to}`);
      } else {
        await vscode.window.showTextDocument(c.uri, { preview: true });
      }
      return true;
    }
    if (c.status === 'applied') {
      await vscode.commands.executeCommand('vscode.diff', this.virtualUri(rel, 'original'), c.uri, `${rel}: 원본 ↔ 수정`);
    } else if (c.isNew) {
      await vscode.commands.executeCommand('vscode.diff', this.virtualUri(rel, 'original'), this.virtualUri(rel, 'proposed'), `${rel}: 새 파일 제안`);
    } else {
      const what = c.suggested ? '제안' : '제안(체크아웃 대기)';
      await vscode.commands.executeCommand('vscode.diff', c.uri, this.virtualUri(rel, 'proposed'), `${rel}: 현재 ↔ ${what}`);
    }
    return true;
  }

  virtualUri(rel: string, kind: 'original' | 'proposed'): vscode.Uri {
    return vscode.Uri.from({ scheme: SCHEME, path: `/${rel}`, query: kind });
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    const c = this.changes.get(uri.path.replace(/^\//, ''));
    if (!c) return '';
    return uri.query === 'proposed' ? c.proposed : c.original;
  }

  clear(): void {
    this.changes.clear();
    this.agentText.clear();
    this.shownState.clear();
    this.updateEmitter.fire();
  }

  dispose(): void {
    for (const w of this.watchers) w.dispose();
    this.contentEmitter.dispose();
    this.updateEmitter.dispose();
  }

  private fire(rel: string): void {
    this.contentEmitter.fire(this.virtualUri(rel, 'original'));
    this.contentEmitter.fire(this.virtualUri(rel, 'proposed'));
    this.updateEmitter.fire();
  }
}
