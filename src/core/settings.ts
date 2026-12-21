// 설정: 키 목록과 기본값, 값 검사, 원격 설정 합치기. IDE에 의존하지 않는다.
// IDE 쪽은 자기 설정 저장소(VS Code 설정, 이클립스 환경설정)에서 아래 키의 값을 읽어
// "키 → 값" 객체(RawSettings)로 넘기기만 한다. 빠진 키·잘못된 값은 여기서 기본값으로 바꾼다.

import { errorText, withTimeout } from './async';
import { tokenFor, v1Url } from './llm';
import { DEFAULT_KEEP, type KeepPolicy } from './sessions';
import { isAbortError } from './types';
import type { ContextLimit } from './policy/limit';
import { EDIT_MODES, effectiveEditMode, isEditMode, type EditMode, type EditPolicy } from './policy/edit';
import { EXEC_OFF, execValueProblem, readExecPolicy, type ExecPolicy } from './policy/exec';
import { profilesProblem, readProfiles, type Profile } from './profiles';

/** 로컬 설정. IDE 설정 화면에 나오는 항목과 같다. */
export interface Settings {
  /** OpenAI 호환 API(/v1/chat/completions, /v1/models). 꼭 있어야 한다. */
  llmUrl: string;
  /** 비면 원격 설정의 모델, 그것도 없으면 /v1/models의 첫 번째 모델 */
  model: string;
  /** 원격 설정(GET → JSON). 비면 로컬 설정만 */
  configUrl: string;
  /** 스킬 API(GET → 목록, GET /{이름} → 본문). 비면 스킬 없음 */
  skillsUrl: string;
  /** MCP 서버(Streamable HTTP). 비면 MCP 툴 없음 */
  mcpUrl: string;
  /** 대화 ID를 실어 보낼 헤더 이름(빈 값이면 보내지 않음). 예: OpenCode Go는 x-opencode-session */
  sessionHeader: string;
  /** 답변 머리에 보이는 에이전트 이름. 비면 화면의 기본 이름. AGENT_NAME_MAX자까지 */
  agentName: string;
  /** 답변 머리의 그림(AGENT_AVATARS 중 하나) */
  agentAvatar: AgentAvatar;
  /** 작업 모드(EDIT_MODES 중 하나). 정책(원격 설정)이 상한을 정하거나 고정할 수 있다 */
  editMode: EditMode;
  blockedPaths: string[];
  /**
   * 모델에게 주지 않을 툴 이름(로컬·스킬·MCP 모두). 툴 목록에서 빠지고 그 툴의 안내도 프롬프트에 들어가지 않아
   * 모델은 그런 기능이 있는 줄 모른다. 원격 설정의 목록과 합친다.
   */
  disabledTools: string[];
  maxIterations: number;
  maxToolResultChars: number;
  requestTimeoutSec: number;
  checkoutTimeoutSec: number;
  /** 대화 압축(패널 스위치와 같은 값) */
  conversationCompression: boolean;
  /** 보낸 대화가 이 토큰 수를 넘으면 새 대화를 권한다. 0이면 권하지 않음 */
  newChatSuggestTokens: number;
  /** 보낸 대화가 이 토큰 수를 넘으면 다음 질문 전에 지난 턴의 툴 결과를 줄인다. 0이면 줄이지 않음 */
  contextTrimTokens: number;
  /**
   * 세션 한도(토큰). 대화가 이만큼 커지면 더 이어가지 않고 새 대화를 권한다. 패널의 "컨텍스트 N%" 기준.
   * 모델의 실제 컨텍스트보다 작게 잡을 수 있다(크게 잡으면 모델 크기를 쓴다). 0이면 /v1/models의 모델 크기
   */
  contextWindowTokens: number;
  /** 대화 목록에 남길 대화 수. 0이면 저장하지 않음 */
  sessionKeepCount: number;
  /** 마지막으로 쓴 지 이 날짜가 지난 대화는 지움. 0이면 기간 제한 없음 */
  sessionKeepDays: number;
}

export type SettingKey = keyof Settings;

/** IDE가 넘기는 값. 모르는 키는 무시하고, 없는 키는 기본값을 쓴다. */
export type RawSettings = Partial<Record<SettingKey, unknown>>;

/** 기본값. IDE 설정 선언(VS Code는 package.json)의 기본값과 같아야 한다(단위 테스트가 확인). */
export const SETTING_DEFAULTS: Readonly<Settings> = Object.freeze({
  llmUrl: '',
  model: '',
  configUrl: '',
  skillsUrl: '',
  mcpUrl: '',
  sessionHeader: '',
  agentName: '',
  agentAvatar: 'robot',
  editMode: 'review',
  blockedPaths: [
    '**/.git',
    '**/.git/**',
    '**/.svn/**',
    '**/.env',
    '**/.env.*',
    '**/.ssh/**',
    '**/*.pem',
    '**/*.key',
    '**/*.p12',
    '**/*.pfx',
    '**/*.jks',
    '**/*.keystore',
    '**/id_rsa*',
    '**/id_ed25519*',
    '**/.npmrc',
    '**/.netrc',
  ],
  disabledTools: [],
  maxIterations: 25,
  maxToolResultChars: 20000,
  requestTimeoutSec: 120,
  checkoutTimeoutSec: 600,
  conversationCompression: false,
  newChatSuggestTokens: 60000,
  contextTrimTokens: 40000,
  contextWindowTokens: 0,
  sessionKeepCount: DEFAULT_KEEP.maxCount,
  sessionKeepDays: DEFAULT_KEEP.maxDays,
});

export const SETTING_KEYS = Object.keys(SETTING_DEFAULTS) as SettingKey[];

/** 기능별 주소. llmUrl 말고는 비어 있으면 그 기능을 쓰지 않는다. */
export type Endpoints = Pick<Settings, 'llmUrl' | 'configUrl' | 'skillsUrl' | 'mcpUrl'>;

export const ENDPOINT_KEYS = ['llmUrl', 'configUrl', 'skillsUrl', 'mcpUrl'] as const satisfies readonly SettingKey[];

/** 오류 문구에 쓸 설정 이름. VS Code는 codeAgent.llmUrl처럼, 이클립스는 환경설정 화면의 이름으로 바꿔 넘긴다. */
export type SettingLabel = (key: SettingKey) => string;

const plainLabel: SettingLabel = (key) => key;

/** 설정이 빠졌거나 잘못돼 시작할 수 없을 때. IDE는 key에 해당하는 설정 칸을 여는 버튼을 함께 보여 준다. */
export class SettingsError extends Error {
  constructor(
    message: string,
    readonly key?: SettingKey,
  ) {
    super(message);
  }
}

/** 에이전트 이름의 최대 글자 수. 넘으면 자른다. */
export const AGENT_NAME_MAX = 40;

/** 답변 머리 그림. 화면(media/chat.js의 AVATARS)에 같은 이름의 그림이 있다. robot: 경비 로봇, glasses: 큰 안경을 낀 단발머리 */
export const AGENT_AVATARS = ['robot', 'glasses'] as const;
export type AgentAvatar = (typeof AGENT_AVATARS)[number];

const isPositive = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

/** 같은 키라도 값의 뜻에 맞는 검사를 쓴다. 0을 허용하는 것(끔·저장 안 함)과 아닌 것을 나눈다. */
const COUNT_KEYS = new Set<SettingKey>(['newChatSuggestTokens', 'contextTrimTokens', 'contextWindowTokens', 'sessionKeepCount', 'sessionKeepDays']);

/** 값 하나를 검사한다. 맞지 않으면 undefined(→ 기본값 또는 로컬 값 유지). */
function checkValue<K extends SettingKey>(key: K, v: unknown): Settings[K] | undefined {
  const d = SETTING_DEFAULTS[key];
  if (typeof d === 'string') {
    // 주소는 끝의 /를 뗀다. 주소 형식 검사는 readEndpoints에서(잘못되면 알려야 하므로).
    if (typeof v !== 'string') return undefined;
    const t = v.trim();
    if (key === 'editMode') return isEditMode(t) ? (t as Settings[K]) : undefined;
    if (key === 'agentAvatar') return (AGENT_AVATARS as readonly string[]).includes(t) ? (t as Settings[K]) : undefined;
    if (key === 'agentName') return Array.from(t.replace(/\s+/g, ' ')).slice(0, AGENT_NAME_MAX).join('') as Settings[K];
    return ((ENDPOINT_KEYS as readonly string[]).includes(key) ? t.replace(/\/+$/, '') : t) as Settings[K];
  }
  if (typeof d === 'boolean') return typeof v === 'boolean' ? (v as Settings[K]) : undefined;
  if (typeof d === 'number') {
    const ok = COUNT_KEYS.has(key) ? isCount(v) : isPositive(v);
    return ok ? (v as Settings[K]) : undefined;
  }
  if (Array.isArray(d)) return Array.isArray(v) ? (v.filter(isText) as Settings[K]) : undefined;
  return undefined;
}

/** IDE가 넘긴 값에 기본값을 채우고 타입이 틀린 값은 기본값으로 바꾼다. */
export function normalizeSettings(raw: RawSettings = {}): Settings {
  const out = {} as Record<SettingKey, unknown>;
  for (const key of SETTING_KEYS) {
    const v = checkValue(key, raw[key]);
    const d = SETTING_DEFAULTS[key];
    out[key] = v !== undefined ? v : Array.isArray(d) ? [...d] : d;
  }
  return out as unknown as Settings;
}

/** 대화 보관 기준(원격 설정을 받기 전에도 쓴다) */
export function keepPolicy(raw: RawSettings): KeepPolicy {
  const s = normalizeSettings(raw);
  return { maxCount: s.sessionKeepCount, maxDays: s.sessionKeepDays };
}

/** 주소들. http(s)가 아니면 SettingsError. 빈 값은 빈 값 그대로 둔다(그 기능을 끈다는 뜻). */
export function readEndpoints(raw: RawSettings, label: SettingLabel = plainLabel): Endpoints {
  const s = normalizeSettings(raw);
  const out = {} as Endpoints;
  for (const key of ENDPOINT_KEYS) {
    const v = s[key];
    if (v && !/^https?:\/\/[^/\s]+/i.test(v)) {
      throw new SettingsError(`${label(key)} 주소가 올바르지 않습니다(http:// 또는 https://로 시작해야 함): ${v.slice(0, 100)}`, key);
    }
    out[key] = v;
  }
  return out;
}

/** 대화 하나에 쓰는 설정. 로컬 설정에 원격 설정을 덮은 결과 */
export interface AgentConfig extends Endpoints {
  model: string;
  blockedPaths: string[];
  /** 로컬과 원격 설정의 목록을 합친 것 */
  disabledTools: string[];
  /**
   * 원격 설정이 준 "할 수 있는 일" 목록(툴 이름: 로컬·load_skill·MCP 모두). 있으면 이 목록에 있는 툴만 모델에게 준다.
   * 없으면(원격 설정이 없거나 주지 않음) 모든 툴. 빈 목록이면 툴 없이 대화만.
   */
  allowedTools?: string[];
  maxIterations: number;
  maxToolResultChars: number;
  requestTimeoutSec: number;
  checkoutTimeoutSec: number;
  /** 대화 압축(대화를 시작할 때 정해 끝까지 유지) */
  compression: boolean;
  newChatSuggestTokens: number;
  /** 긴 대화 자동 정리 기준(토큰). 0이면 줄이지 않음 */
  contextTrimTokens: number;
  /** 세션 한도(토큰). 0이면 모델 크기(resolveContextWindow가 /v1/models에서 찾는다) */
  contextWindowTokens: number;
  /** 세션 한도를 어디서 정했는지. 원격 설정(정책)이 로컬 설정보다 우선한다. 값이 없으면 undefined */
  contextWindowFrom?: 'remote' | 'local';
  /** 작업 모드(정책을 씌운 결과). 대화 중에 로컬 설정이 바뀌면 호스트가 effectiveEditMode로 다시 정한다 */
  editMode: EditMode;
  /** 원격 설정이 정한 작업 모드 정책(없으면 undefined) */
  editPolicy?: EditPolicy;
  /** 대화 목록 보관 기준(대화 수·날짜) */
  keep: KeepPolicy;
  sessionHeader: string;
  /**
   * 실행 권한(원격 설정의 exec). 원격 설정이 없거나 주지 않으면 꺼져 있다(로컬 설정으로는 켤 수 없다).
   * 규칙은 core/policy/exec.ts, 문서는 docs/server-spec.md 12장
   */
  exec: ExecPolicy;
  /** 원격 설정이 준 하네스(없으면 내장 하네스) */
  harness?: string;
  harnessVersion?: string;
  /** 원격 설정이 준 업무 프로필(없으면 undefined). 고르기는 호스트가(core/profiles의 pickProfile) */
  profiles?: Profile[];
  /** 설정을 어디서 받았는지(패널 표시용) */
  source: string;
}

export interface ResolveOptions {
  /** 패널의 중단 버튼 */
  signal?: AbortSignal;
  /** 단계별 기록(출력 패널) */
  log?: (line: string) => void;
  /** 오류 문구에 쓸 설정 이름 */
  label?: SettingLabel;
  /** 원격 설정·모델 목록 대기 시간(ms) */
  timeoutMs?: number;
}

async function fetchJson(url: string, token: string | undefined, opts: ResolveOptions): Promise<unknown> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const t = Date.now();
  try {
    // fetch가 signal을 보기 전에 멈추는 경우도 있어 바깥에서 한 번 더 시간을 잰다.
    const res = await withTimeout(
      fetch(url, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        signal: AbortSignal.timeout(timeoutMs),
      }),
      timeoutMs + 1000,
      `${timeoutMs / 1000}초 안에 응답 없음`,
      opts.signal,
    );
    opts.log?.(`GET ${url} → ${res.status} (${Date.now() - t}ms)`);
    if (!res.ok) return undefined;
    return await withTimeout(res.json(), timeoutMs, '본문을 읽지 못함', opts.signal);
  } catch (e) {
    if (isAbortError(e) && opts.signal?.aborted) throw e;
    opts.log?.(`GET ${url} 실패 (${Date.now() - t}ms): ${errorText(e)}`);
    return undefined;
  }
}

/** 원격 설정에서 받을 수 있는 키. 주소와 대화 압축은 로컬에서만 정한다. */
const REMOTE_KEYS = [
  'model',
  'sessionHeader',
  'blockedPaths',
  'maxIterations',
  'maxToolResultChars',
  'requestTimeoutSec',
  'checkoutTimeoutSec',
  'newChatSuggestTokens',
  'contextTrimTokens',
  'contextWindowTokens',
  'sessionKeepCount',
  'sessionKeepDays',
] as const satisfies readonly SettingKey[];

/** 원격 설정에서 읽는 키 전부. 규격 문서(docs/server-spec.md)의 표·스키마와 같은지 시험이 본다. 나머지 키는 무시한다. */
export const REMOTE_CONFIG_KEYS = [
  ...REMOTE_KEYS,
  'editMode',
  'maxEditMode',
  'disabledTools',
  'allowedTools',
  'harness',
  'harnessVersion',
  'profiles',
  'exec',
] as const;

type RemoteKey = (typeof REMOTE_CONFIG_KEYS)[number];

/**
 * 원격 설정 값 하나가 규격(docs/remote-config.schema.json)에 맞는지. 맞으면 undefined, 아니면 무엇이 틀렸는지.
 * 틀린 값을 버리고 로컬 값을 쓰면 정책보다 넓게 열릴 수 있어(예: 글 하나로 준 allowedTools → 모든 툴),
 * 하나라도 틀리면 대화를 시작하지 않는다.
 */
export function remoteValueProblem(key: RemoteKey, v: unknown): string | undefined {
  switch (key) {
    case 'allowedTools':
    case 'disabledTools':
    case 'blockedPaths':
      return Array.isArray(v) && v.every(isText) ? undefined : '빈 글이 없는 글 목록이어야 함';
    case 'editMode':
    case 'maxEditMode':
      return isEditMode(v) ? undefined : `${EDIT_MODES.join(', ')} 가운데 하나여야 함`;
    case 'model':
    case 'sessionHeader':
    case 'harness':
    case 'harnessVersion':
      return typeof v === 'string' ? undefined : '글이어야 함';
    case 'exec':
      return execValueProblem(v);
    case 'profiles':
      return profilesProblem(v);
    default:
      return (COUNT_KEYS.has(key) ? isCount(v) : isPositive(v)) ? undefined : COUNT_KEYS.has(key) ? '0 이상 정수여야 함' : '양수여야 함';
  }
}

/**
 * 대화를 시작할 때 설정을 정한다. 로컬 설정을 기본값으로 두고, 원격 설정(configUrl)이 준 값이 있으면 그 값을 쓴다.
 * 원격 설정 주소가 있는데 받지 못하면 시작하지 않는다(할 수 있는 일을 원격 설정이 정하므로, 못 받은 채로 다 열고 가지 않는다).
 * 모델명이 끝까지 비어 있으면 /v1/models의 첫 번째 모델을 쓴다.
 * 토큰은 LLM API와 같은 출처인 주소에만 보낸다.
 */
export async function resolveConfig(raw: RawSettings, token: string | undefined, opts: ResolveOptions = {}): Promise<AgentConfig> {
  const label = opts.label ?? plainLabel;
  const local = normalizeSettings(raw);
  const endpoints = readEndpoints(local, label);
  if (!endpoints.llmUrl) {
    throw new SettingsError(`LLM API 주소가 비어 있습니다. 설정의 ${label('llmUrl')}에 주소를 넣으세요.`, 'llmUrl');
  }
  const authFor = (url: string) => tokenFor(endpoints.llmUrl, token, url);

  const merged: Settings = { ...local, ...endpoints };
  let source = '로컬 설정';
  let harness: string | undefined;
  let harnessVersion: string | undefined;
  let profiles: Profile[] | undefined;
  let allowedTools: string[] | undefined;
  // 세션 한도는 정책(원격 설정)이 먼저, 없으면 로컬 설정
  let contextWindowFrom: AgentConfig['contextWindowFrom'] = local.contextWindowTokens > 0 ? 'local' : undefined;
  let editPolicy: EditPolicy | undefined;
  // 실행 권한은 원격 설정에서만 받는다. 서버가 없으면 꺼져 있다(서버가 없을 때 모든 기능이 열린다는 규칙의 예외).
  let exec: ExecPolicy = { ...EXEC_OFF, tasks: [], allow: [] };
  const remote = endpoints.configUrl ? await fetchJson(endpoints.configUrl, authFor(endpoints.configUrl), opts) : undefined;
  const remoteOk = !!remote && typeof remote === 'object' && !Array.isArray(remote);
  if (endpoints.configUrl && !remoteOk) {
    throw new SettingsError(
      `원격 설정(${endpoints.configUrl})을 받지 못해 시작하지 않습니다. 원격 설정이 이 확장이 할 수 있는 일을 정하기 때문입니다. 서버가 켜져 있는지, 설정의 ${label('configUrl')}이 맞는지 확인하세요.`,
      'configUrl',
    );
  }
  if (remoteOk) {
    const r = remote as Record<string, unknown>;
    const problems = REMOTE_CONFIG_KEYS.flatMap((key) => {
      const p = key in r ? remoteValueProblem(key, r[key]) : undefined;
      return p ? [`${key}(${p})`] : [];
    });
    if (problems.length) {
      opts.log?.(`원격 설정 값이 규격에 맞지 않음: ${problems.join(', ')}`);
      throw new Error(
        `원격 설정(${endpoints.configUrl})의 값이 규격에 맞지 않아 시작하지 않습니다: ${problems.join(', ')}. 틀린 값을 버리고 이어 가면 정책보다 넓게 열릴 수 있기 때문입니다. 원격 설정 서버를 고쳐야 합니다.`,
      );
    }
    for (const key of REMOTE_KEYS) {
      const v = checkValue(key, r[key]);
      // 빈 글(모델·헤더)은 "주지 않음"으로 본다.
      if (v !== undefined && v !== '') (merged as unknown as Record<string, unknown>)[key] = v;
    }
    if (positiveInt(r.contextWindowTokens)) contextWindowFrom = 'remote';
    // 작업 모드: editMode는 고정, maxEditMode는 상한
    if (isEditMode(r.editMode) || isEditMode(r.maxEditMode)) {
      editPolicy = { ...(isEditMode(r.editMode) ? { forced: r.editMode } : {}), ...(isEditMode(r.maxEditMode) ? { max: r.maxEditMode } : {}) };
    }
    // 끌 툴은 덮어쓰지 않고 합친다. 원격 설정이 끈 툴을 로컬 설정이 다시 켤 수 없다.
    const off = checkValue('disabledTools', r.disabledTools);
    if (off) merged.disabledTools = [...new Set([...merged.disabledTools, ...off])];
    if (Array.isArray(r.allowedTools)) allowedTools = [...new Set(r.allowedTools.filter(isText))];
    if (isText(r.harness)) harness = r.harness;
    if (isText(r.harnessVersion)) harnessVersion = r.harnessVersion;
    if ('profiles' in r) profiles = readProfiles(r.profiles);
    if ('exec' in r) exec = readExecPolicy(r.exec);
    source = '원격 설정';
  }

  if (!merged.model) {
    const modelsUrl = v1Url(endpoints.llmUrl, 'models');
    const models = (await fetchJson(modelsUrl, authFor(modelsUrl), opts)) as { data?: Array<{ id?: unknown }> } | undefined;
    const first = models?.data?.find((m) => isText(m?.id))?.id;
    if (isText(first)) merged.model = first;
  }
  if (!merged.model) {
    throw new SettingsError(
      `모델을 정하지 못했습니다. LLM API(${endpoints.llmUrl})에 연결되는지 확인하거나, 설정의 ${label('model')}에 모델명을 넣으세요.`,
      'model',
    );
  }

  return {
    ...endpoints,
    model: merged.model,
    blockedPaths: merged.blockedPaths,
    disabledTools: merged.disabledTools,
    maxIterations: merged.maxIterations,
    maxToolResultChars: merged.maxToolResultChars,
    requestTimeoutSec: merged.requestTimeoutSec,
    checkoutTimeoutSec: merged.checkoutTimeoutSec,
    compression: merged.conversationCompression,
    newChatSuggestTokens: merged.newChatSuggestTokens,
    contextTrimTokens: merged.contextTrimTokens,
    contextWindowTokens: merged.contextWindowTokens,
    ...(merged.contextWindowTokens > 0 && contextWindowFrom ? { contextWindowFrom } : {}),
    editMode: effectiveEditMode(local.editMode, editPolicy),
    ...(editPolicy ? { editPolicy } : {}),
    keep: { maxCount: merged.sessionKeepCount, maxDays: merged.sessionKeepDays },
    sessionHeader: merged.sessionHeader,
    exec,
    ...(allowedTools ? { allowedTools } : {}),
    ...(harness ? { harness } : {}),
    ...(harnessVersion ? { harnessVersion } : {}),
    ...(profiles?.length ? { profiles } : {}),
    source,
  };
}

/**
 * 원격 설정에서 업무 프로필 목록만 받는다. 패널이 첫 질문 전에 고르는 목록을 보이려고 쓴다(대화는 resolveConfig로 다시 받는다).
 * 원격 설정 주소가 없으면 빈 목록, 받지 못했거나 값이 틀리면 undefined(다음 기회에 다시 받는다).
 */
export async function fetchProfiles(raw: RawSettings, token: string | undefined, opts: ResolveOptions = {}): Promise<Profile[] | undefined> {
  let endpoints: Endpoints;
  try {
    endpoints = readEndpoints(normalizeSettings(raw), opts.label ?? plainLabel);
  } catch {
    return undefined;
  }
  if (!endpoints.configUrl) return [];
  if (!endpoints.llmUrl) return undefined;
  const remote = await fetchJson(endpoints.configUrl, tokenFor(endpoints.llmUrl, token, endpoints.configUrl), opts);
  if (!remote || typeof remote !== 'object' || Array.isArray(remote)) return undefined;
  const v = (remote as Record<string, unknown>).profiles;
  if (v === undefined) return [];
  return profilesProblem(v) === undefined ? readProfiles(v) : undefined;
}

/** 양의 정수면 그 값, 아니면 0 */
const positiveInt = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : 0);
const field = (o: unknown, key: string): unknown => (o && typeof o === 'object' ? (o as Record<string, unknown>)[key] : undefined);

/**
 * /v1/models 항목 하나에서 모델의 컨텍스트 크기(토큰)를 읽는다. 모르면 0.
 * 서버마다 이름이 달라 알려진 것을 차례로 본다: limit.context(OpenCode), context_length(OpenRouter),
 * context_window, max_model_len(vLLM), max_context_length, top_provider.context_length.
 */
export function contextWindowOf(entry: unknown): number {
  const candidates = [
    field(field(entry, 'limit'), 'context'),
    field(entry, 'context_length'),
    field(entry, 'context_window'),
    field(entry, 'max_model_len'),
    field(entry, 'max_context_length'),
    field(field(entry, 'top_provider'), 'context_length'),
  ];
  for (const v of candidates) {
    const n = positiveInt(v);
    if (n) return n;
  }
  return 0;
}

/**
 * 세션 한도. 정책(원격 설정) > 로컬 설정 > 모델 크기 순으로 정한다. 정책과 설정은 모델보다 작게 잡을 수 있고
 * (세션을 일부러 작게), 모델보다 크게 잡으면 모델 크기를 쓴다. 모델 크기는 /v1/models에서 이 모델의 항목을 찾아 읽는다.
 * 토큰은 LLM API와 같은 출처에만 보낸다(모델 목록은 LLM API 아래이므로 늘 같은 출처).
 */
export async function resolveContextWindow(
  config: Pick<AgentConfig, 'llmUrl' | 'model' | 'contextWindowTokens' | 'contextWindowFrom'>,
  token: string | undefined,
  opts: ResolveOptions = {},
): Promise<ContextLimit> {
  const url = v1Url(config.llmUrl, 'models');
  const data = field(await fetchJson(url, tokenFor(config.llmUrl, token, url), opts), 'data');
  const modelSize = Array.isArray(data) ? contextWindowOf(data.find((m) => field(m, 'id') === config.model)) : 0;
  const set = positiveInt(config.contextWindowTokens);
  if (set && (!modelSize || set <= modelSize)) {
    return { size: set, source: config.contextWindowFrom === 'remote' ? 'policy' : 'setting', modelSize };
  }
  return modelSize ? { size: modelSize, source: 'model', modelSize } : { size: 0, source: 'none', modelSize: 0 };
}
