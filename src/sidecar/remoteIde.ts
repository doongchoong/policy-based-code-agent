// 사이드카의 Ide: IDE 기능을 JSON-RPC로 IDE(이클립스 플러그인)에 묻는다. 규격: docs/sidecar-protocol.md
// 동기로 답해야 하는 것(설정 값, 현재 편집기, 저장 안 한 파일)은 IDE가 바뀔 때마다 알림으로 보내 준 값을 들고 있는다.
import { SETTING_DEFAULTS, SETTING_KEYS, type RawSettings, type SettingKey } from '../core/settings';
import type { HostTokenSource } from '../host/auth';
import { Emitter } from '../host/event';
import type { DocTarget, EditorInfo, Folder, Ide, IdeProblem } from '../host/ide';
import { createFileSearch } from './fileSearch';
import type { RpcPeer } from './rpc';

/** initialize 요청의 params(IDE가 처음 알려 주는 것) */
export interface InitializeParams {
  /** IDE 이름과 버전(User-Agent에 붙는다). 예: "Eclipse 4.42" */
  ide?: string;
  /** 플러그인 버전 */
  version?: string;
  folder?: Folder | null;
  storageDir?: string | null;
  settings?: RawSettings;
  /** 인증 방식의 화면 이름. 없으면 API 토큰 */
  auth?: { name?: string; signInLabel?: string };
  /** 연결 확인 결과 끝에 붙일 IDE 네트워크 설정 */
  network?: string[];
}

const isFolder = (v: unknown): v is Folder =>
  !!v && typeof v === 'object' && typeof (v as Folder).name === 'string' && typeof (v as Folder).root === 'string' && (v as Folder).root !== '';

const str = (v: unknown, fallback: string): string => (typeof v === 'string' && v ? v : fallback);

/**
 * IDE 환경설정은 글만 담는 경우가 많다(이클립스). 글로 온 값을 기본값의 종류에 맞춰 바꾼다.
 * 숫자·참거짓으로 읽을 수 없는 글은 그대로 넘겨 core가 기본값으로 바꾸게 한다. 목록은 줄마다 하나씩.
 */
function fromText(key: SettingKey, v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const d = SETTING_DEFAULTS[key];
  const t = v.trim();
  if (typeof d === 'number') return t === '' ? undefined : Number.isFinite(Number(t)) ? Number(t) : v;
  if (typeof d === 'boolean') return t === 'true' ? true : t === 'false' ? false : v;
  if (Array.isArray(d)) return v.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  return v;
}

/** 설정 알림에서 core가 아는 키만 남기고, 글로 온 값을 제 종류로 바꾼다. 값이 없는 키는 빼서 기본값을 쓰게 한다. */
export function pickSettings(v: unknown): RawSettings {
  if (!v || typeof v !== 'object') return {};
  const src = v as Record<string, unknown>;
  const out: RawSettings = {};
  for (const k of SETTING_KEYS) {
    const value = k in src ? fromText(k, src[k]) : undefined;
    if (value !== undefined && value !== null) out[k] = value;
  }
  return out;
}

function asEditor(v: unknown): EditorInfo | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const e = v as Partial<EditorInfo>;
  if (typeof e.abs !== 'string' || !e.abs || typeof e.line !== 'number') return undefined;
  const range = (r: unknown) =>
    !!r && typeof r === 'object' && Number.isInteger((r as { start: unknown }).start) && Number.isInteger((r as { end: unknown }).end);
  return {
    abs: e.abs,
    languageId: str(e.languageId, 'plaintext'),
    line: e.line,
    dirty: e.dirty === true,
    ...(range(e.selection) && typeof e.selection?.text === 'string' ? { selection: e.selection } : {}),
    selections: Array.isArray(e.selections) ? e.selections.filter(range).map((r) => ({ start: r.start, end: r.end })) : [],
  };
}

const SEVERITIES = new Set(['error', 'warning', 'info']);

/** 모양이 맞는 문제 항목만 받는다. */
function asProblem(v: unknown): IdeProblem[] {
  const p = v as Partial<IdeProblem> | null;
  if (!p || typeof p.abs !== 'string' || typeof p.message !== 'string' || !SEVERITIES.has(String(p.severity))) return [];
  const num = (n: unknown) => (typeof n === 'number' && Number.isInteger(n) && n >= 1 ? n : 1);
  return [
    {
      abs: p.abs,
      line: num(p.line),
      column: num(p.column),
      severity: p.severity as IdeProblem['severity'],
      message: p.message,
      ...(typeof p.source === 'string' && p.source ? { source: p.source } : {}),
      ...(typeof p.code === 'string' && p.code ? { code: p.code } : {}),
    },
  ];
}

/** 사이드카의 IDE. IDE가 보내는 알림(설정·편집기·문서 상태)도 여기서 받는다. */
export function createRemoteIde(peer: RpcPeer, init: InitializeParams): Ide {
  let folder: Folder | undefined = isFolder(init.folder) ? init.folder : undefined;
  let settings = pickSettings(init.settings);
  let editor: EditorInfo | undefined;
  let openFiles: string[] = [];
  const dirty = new Set<string>();

  const settingsChanged = new Emitter<SettingKey[]>();
  const editorChanged = new Emitter<void>();
  const docState = new Emitter<{ abs: string; saved: boolean }>();
  const progressCancel = new Map<string, () => void>();
  let progressSeq = 0;

  peer
    .onNotification('folder/changed', (p) => {
      folder = isFolder(p.folder) ? p.folder : undefined;
    })
    .onNotification('settings/changed', (p) => {
      const next = pickSettings(p.settings);
      const keys = SETTING_KEYS.filter((k) => JSON.stringify(next[k]) !== JSON.stringify(settings[k]));
      settings = next;
      if (keys.length) settingsChanged.fire(keys);
    })
    .onNotification('editor/changed', (p) => {
      editor = asEditor(p.editor);
      openFiles = Array.isArray(p.openFiles) ? p.openFiles.filter((f): f is string => typeof f === 'string') : [];
      editorChanged.fire();
    })
    .onNotification('doc/state', (p) => {
      if (typeof p.abs !== 'string') return;
      if (p.dirty === true) dirty.add(p.abs);
      else dirty.delete(p.abs);
      docState.fire({ abs: p.abs, saved: p.saved === true });
    })
    .onNotification('workbench/progressCanceled', (p) => {
      const cancel = typeof p.id === 'string' ? progressCancel.get(p.id) : undefined;
      cancel?.();
    });

  const log = (level: 'info' | 'warn' | 'error') => (text: string) => peer.notify('log', { level, text });
  const ok = async (method: string, params: Record<string, unknown>) => (await peer.request<{ ok?: boolean }>(method, params))?.ok === true;
  /** 변경 세트 쪽 글은 IDE가 다시 묻지 않게 글째로 보낸다. */
  const target = (t: DocTarget) => ('file' in t ? { file: t.file } : { change: t.change, kind: t.kind, text: t.text });

  const tokens: HostTokenSource = {
    name: str(init.auth?.name, 'API 토큰'),
    signInLabel: str(init.auth?.signInLabel, 'API 토큰 설정'),
    async get(signal) {
      const r = await peer.request<{ token?: unknown }>('token/get', {}, signal);
      return typeof r?.token === 'string' && r.token ? r.token : undefined;
    },
    async signIn() {
      await peer.request('token/signIn');
    },
  };

  return {
    log: { info: log('info'), warn: log('warn'), error: log('error') },
    userAgent: `policy-based-code-agent/${str(init.version, '0')} (${str(init.ide, 'sidecar')})`,
    folder: () => folder,
    storageDir: typeof init.storageDir === 'string' && init.storageDir ? init.storageDir : undefined,
    settings: {
      read: () => settings,
      async update(key, value) {
        await peer.request('settings/update', { key, value });
      },
      onDidChange: settingsChanged.event,
    },
    tokens,
    docs: {
      isDirty: (abs) => dirty.has(abs),
      async openText(abs) {
        const r = await peer.request<{ text?: unknown }>('doc/openText', { abs });
        return typeof r?.text === 'string' ? r.text : undefined;
      },
      async read(abs) {
        const r = await peer.request<{ text?: unknown }>('doc/read', { abs });
        if (typeof r?.text !== 'string') throw new Error(`IDE가 파일 내용을 주지 않았습니다: ${abs}`);
        return r.text;
      },
      replace: (abs, start, end, text) => ok('doc/replace', { abs, start, end, text }),
      create: (abs, text) => ok('doc/create', { abs, text }),
      save: (abs) => ok('doc/save', { abs }),
      delete: (abs) => ok('doc/delete', { abs }),
      rename: (from, to) => ok('doc/rename', { from, to }),
      onDidChangeState: docState.event,
    },
    editors: {
      current: () => editor,
      openFiles: () => openFiles,
      onDidChange: editorChanged.event,
    },
    workbench: {
      async showDiff(left, right, title) {
        await peer.request('workbench/showDiff', { left: target(left), right: target(right), title });
      },
      async open(t, opts) {
        await peer.request('workbench/open', { target: target(t), ...opts });
      },
      info: (message) => peer.notify('workbench/message', { level: 'info', message }),
      warn: (message) => peer.notify('workbench/message', { level: 'warn', message }),
      async ask(message, buttons) {
        const r = await peer.request<{ choice?: unknown }>('workbench/ask', { message, buttons });
        return typeof r?.choice === 'string' && buttons.includes(r.choice) ? r.choice : undefined;
      },
      progress(title, onCancel) {
        const id = `progress-${++progressSeq}`;
        progressCancel.set(id, onCancel);
        peer.notify('workbench/progress', { id, title });
        return () => {
          if (!progressCancel.delete(id)) return;
          peer.notify('workbench/progressDone', { id });
        };
      },
      async copy(text) {
        await peer.request('workbench/copy', { text });
      },
      async openExternal(url) {
        await peer.request('workbench/openExternal', { url });
      },
      async openSettings(query) {
        await peer.request('workbench/openSettings', { query });
      },
      async focusPanel() {
        await peer.request('workbench/focusPanel');
      },
    },
    files: createFileSearch(),
    problems: {
      async list() {
        const r = await peer.request<{ problems?: unknown }>('problems/list');
        return Array.isArray(r?.problems) ? r.problems.flatMap(asProblem) : [];
      },
      async settle(signal) {
        await peer.request('problems/settle', {}, signal);
      },
    },
    // 코드 탐색은 아직 IDE에 묻지 않는다(이클립스 JDT 연결 전). 툴을 주지 않는다.
    navigator: () => undefined,
    networkNotes: () => (Array.isArray(init.network) ? init.network.filter((n): n is string => typeof n === 'string') : []),
  };
}
