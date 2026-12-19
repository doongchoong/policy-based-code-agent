// 호스트(src/host)가 바라는 IDE 기능을 VS Code API로 채운다. 호스트와 같은 확장 프로세스에서 돈다.
import * as vscode from 'vscode';
import { SETTING_KEYS, type RawSettings, type SettingKey } from '../core/settings';
import type { ProblemSeverity } from '../core/problems';
import { abortError } from '../core/types';
import type { ChangeSet } from '../host/changeSet';
import { Emitter } from '../host/event';
import type { DocTarget, Documents, Editors, FileSearch, Ide, IdeProblem, ProblemSource, SettingsStore, Workbench } from '../host/ide';
import type { VscodeTokenSource } from './auth';
import { VscodeNavigator } from './codeNav';
import { currentEditorInfo } from './editorContext';

const SECTION = 'codeAgent';

/** 변경 세트의 비교 화면 글(원본·제안)을 여는 가상 문서 스킴 */
export const SCHEME = 'codeagent';

function changeUri(rel: string, kind: 'original' | 'proposed'): vscode.Uri {
  return vscode.Uri.from({ scheme: SCHEME, path: `/${rel}`, query: kind });
}

function targetUri(t: DocTarget): vscode.Uri {
  return 'file' in t ? vscode.Uri.file(t.file) : changeUri(t.change, t.kind);
}

/** 변경 세트의 가상 문서. 항목이 바뀌면 열려 있는 비교 화면도 따라 바뀐다. */
export function registerChangeContent(changes: ChangeSet): vscode.Disposable[] {
  const emitter = new vscode.EventEmitter<vscode.Uri>();
  const provider: vscode.TextDocumentContentProvider = {
    onDidChange: emitter.event,
    provideTextDocumentContent: (uri) => changes.virtualText(uri.path.replace(/^\//, ''), uri.query === 'proposed' ? 'proposed' : 'original'),
  };
  const sub = changes.onDidChangeContent((rel) => {
    emitter.fire(changeUri(rel, 'original'));
    emitter.fire(changeUri(rel, 'proposed'));
  });
  return [vscode.workspace.registerTextDocumentContentProvider(SCHEME, provider), { dispose: () => sub.dispose() }, emitter];
}

function openDocument(abs: string): vscode.TextDocument | undefined {
  return vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && d.uri.fsPath === abs);
}

function settingsStore(subs: vscode.Disposable[]): SettingsStore {
  const changed = new Emitter<SettingKey[]>();
  subs.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      const keys = SETTING_KEYS.filter((k) => e.affectsConfiguration(`${SECTION}.${k}`));
      if (keys.length) changed.fire(keys);
    }),
    changed,
  );
  return {
    read(): RawSettings {
      const s = vscode.workspace.getConfiguration(SECTION);
      return Object.fromEntries(SETTING_KEYS.map((key) => [key, s.get(key)]));
    },
    async update(key, value) {
      // 설정이 워크스페이스에 들어 있으면 거기를, 아니면 사용자 설정을 바꾼다.
      const s = vscode.workspace.getConfiguration(SECTION);
      const target = s.inspect(key)?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
      await s.update(key, value, target);
    },
    onDidChange: changed.event,
  };
}

function documents(subs: vscode.Disposable[]): Documents {
  const state = new Emitter<{ abs: string; saved: boolean }>();
  const fire = (d: vscode.TextDocument, saved: boolean) => {
    if (d.uri.scheme === 'file') state.fire({ abs: d.uri.fsPath, saved });
  };
  subs.push(
    vscode.workspace.onDidSaveTextDocument((d) => fire(d, true)),
    vscode.workspace.onDidChangeTextDocument((e) => fire(e.document, false)),
    vscode.workspace.onDidCloseTextDocument((d) => fire(d, false)),
    state,
  );
  const edit = (build: (e: vscode.WorkspaceEdit) => void) => {
    const e = new vscode.WorkspaceEdit();
    build(e);
    return Promise.resolve(vscode.workspace.applyEdit(e));
  };
  return {
    isDirty: (abs) => openDocument(abs)?.isDirty === true,
    openText: async (abs) => openDocument(abs)?.getText(),
    // 인코딩은 VS Code 설정(files.encoding)을 따른다.
    read: async (abs) => (await vscode.workspace.openTextDocument(vscode.Uri.file(abs))).getText(),
    async replace(abs, start, end, text) {
      const uri = vscode.Uri.file(abs);
      const doc = await vscode.workspace.openTextDocument(uri);
      return edit((e) => e.replace(uri, new vscode.Range(doc.positionAt(start), doc.positionAt(end)), text));
    },
    // WorkspaceEdit로 만들면 내용은 저장 전 상태로 편집기에 남는다.
    create: (abs, text) =>
      edit((e) => {
        const uri = vscode.Uri.file(abs);
        e.createFile(uri, { ignoreIfExists: false, overwrite: false });
        if (text) e.insert(uri, new vscode.Position(0, 0), text);
      }),
    async save(abs) {
      const doc = openDocument(abs) ?? (await vscode.workspace.openTextDocument(vscode.Uri.file(abs)));
      return doc.save();
    },
    // VS Code의 파일 지우기와 같은 길이라 files.enableTrash가 켜져 있으면 휴지통으로 간다.
    delete: (abs) => edit((e) => e.deleteFile(vscode.Uri.file(abs), { ignoreIfNotExists: true })),
    rename: (from, to) => edit((e) => e.renameFile(vscode.Uri.file(from), vscode.Uri.file(to), { overwrite: false })),
    onDidChangeState: state.event,
  };
}

function editors(subs: vscode.Disposable[]): Editors {
  const changed = new Emitter<void>();
  const fire = () => changed.fire();
  subs.push(
    vscode.window.onDidChangeActiveTextEditor(fire),
    vscode.window.onDidChangeTextEditorSelection(fire),
    vscode.window.tabGroups.onDidChangeTabs(fire),
    changed,
  );
  return {
    current: currentEditorInfo,
    openFiles: () =>
      vscode.window.tabGroups.all
        .flatMap((g) => g.tabs)
        .flatMap((t) => (t.input instanceof vscode.TabInputText && t.input.uri.scheme === 'file' ? [t.input.uri.fsPath] : [])),
    onDidChange: changed.event,
  };
}

const workbench: Workbench = {
  async showDiff(left, right, title) {
    await vscode.commands.executeCommand('vscode.diff', targetUri(left), targetUri(right), title);
  },
  async open(target, { line, preview, preserveFocus }) {
    const pos = line && line > 0 ? new vscode.Position(line - 1, 0) : undefined;
    const range = pos ? new vscode.Range(pos, pos) : undefined;
    const editor = await vscode.window.showTextDocument(targetUri(target), { preview, preserveFocus, ...(range ? { selection: range } : {}) });
    if (range) editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  },
  info: (message) => void vscode.window.showInformationMessage(message),
  warn: (message) => void vscode.window.showWarningMessage(message),
  ask: (message, buttons) => Promise.resolve(vscode.window.showWarningMessage(message, ...buttons)),
  progress(title, onCancel) {
    // 보통 알림은 코드로 닫을 수 없지만 진행 표시 알림은 일이 끝나면 저절로 닫힌다.
    let closed = false;
    let done: (() => void) | undefined;
    void vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title, cancellable: true },
      (_progress, cancel) =>
        new Promise<void>((resolve) => {
          if (closed) return resolve();
          done = resolve;
          cancel.onCancellationRequested(onCancel);
        }),
    );
    return () => {
      closed = true;
      done?.();
    };
  },
  copy: async (text) => vscode.env.clipboard.writeText(text),
  openExternal: async (url) => {
    await vscode.env.openExternal(vscode.Uri.parse(url, true));
  },
  openSettings: async (query) => {
    await vscode.commands.executeCommand('workbench.action.openSettings', query);
  },
  focusPanel: async () => {
    await vscode.commands.executeCommand('codeAgent.chat.focus');
  },
};

const files: FileSearch = {
  async find(base, include, exclude, max) {
    const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(vscode.Uri.file(base), include), exclude, max);
    return uris.map((u) => u.fsPath);
  },
};

const SEVERITY: Record<number, ProblemSeverity | undefined> = {
  [vscode.DiagnosticSeverity.Error]: 'error',
  [vscode.DiagnosticSeverity.Warning]: 'warning',
  [vscode.DiagnosticSeverity.Information]: 'info',
  // Hint(흐린 표시)는 문제로 치지 않는다.
};

function codeOf(d: vscode.Diagnostic): string | undefined {
  const c = d.code;
  if (c === undefined) return undefined;
  return String(typeof c === 'object' ? c.value : c);
}

const problems: ProblemSource = {
  async list() {
    const out: IdeProblem[] = [];
    for (const [uri, diags] of vscode.languages.getDiagnostics()) {
      if (uri.scheme !== 'file') continue;
      for (const d of diags) {
        const severity = SEVERITY[d.severity];
        if (!severity) continue;
        const code = codeOf(d);
        out.push({
          abs: uri.fsPath,
          line: d.range.start.line + 1,
          column: d.range.start.character + 1,
          severity,
          message: d.message,
          ...(d.source ? { source: d.source } : {}),
          ...(code ? { code } : {}),
        });
      }
    }
    return out;
  },
  settle: (signal) => waitForQuiet(signal),
};

/** 고친 직후에는 언어 서버가 아직 분석 중일 수 있다. 문제 목록이 quietMs 동안 바뀌지 않을 때까지(최대 maxMs) 기다린다. */
function waitForQuiet(signal: AbortSignal, quietMs = 500, maxMs = 3000): Promise<void> {
  {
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
}

/** VS Code 네트워크 설정(http.*). 값이 기본값인지 사용자 설정인지도 같이 적는다(실험 기능으로 기본값이 바뀌는 항목이 있다). */
function networkNotes(): string[] {
  const h = vscode.workspace.getConfiguration('http');
  return ['proxy', 'proxySupport', 'fetchAdditionalSupport', 'systemCertificates', 'systemCertificatesNode', 'electronFetch'].map((key) => {
    const i = h.inspect(key);
    const where = i?.workspaceValue !== undefined ? '작업 영역' : i?.globalValue !== undefined ? '사용자' : '기본';
    const v = h.get(key);
    return `http.${key}=${v === '' || v === undefined ? '(없음)' : String(v)} [${where}]`;
  });
}

/** VS Code 쪽 IDE. 만든 구독은 subs에 넣는다(확장이 끝날 때 함께 정리). */
export function createVscodeIde(
  context: vscode.ExtensionContext,
  log: vscode.LogOutputChannel,
  tokens: VscodeTokenSource,
  subs: vscode.Disposable[],
): Ide {
  return {
    log,
    userAgent: `policy-based-code-agent/${String(context.extension.packageJSON.version ?? '0')}`,
    folder() {
      const f = vscode.workspace.workspaceFolders?.[0];
      return f ? { name: f.name, root: f.uri.fsPath } : undefined;
    },
    storageDir: context.storageUri?.fsPath,
    settings: settingsStore(subs),
    tokens,
    docs: documents(subs),
    editors: editors(subs),
    workbench,
    files,
    problems,
    navigator: (guard) => new VscodeNavigator(guard),
    networkNotes,
  };
}
