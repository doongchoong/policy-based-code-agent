// 업무 프로필: 원격 설정(profiles)이 준 업무 유형별 지침과, 그 유형에서 보여 줄 스킬·실행 작업.
// 개발자가 패널에서 고르고(워크스페이스마다 기억), 대화는 시작할 때의 프로필을 끝까지 쓴다(바꾸면 새 대화). 문서는 docs/server-spec.md 6장 "업무 프로필".
//
// 프로필은 권한을 바꾸지 않는다. 확장이 고른 프로필은 고친 확장이면 속일 수 있으므로,
// 할 수 있는 일·실행 권한·작업 모드 상한은 사람(토큰)별 정책이 정하고, 프로필은 그 안에서 좁히기만 한다.

/** 프로필 지침의 최대 글자 수(AGENTS.md와 같음). 넘으면 앞부분만 쓴다. */
export const PROFILE_INSTRUCTIONS_MAX = 20000;

export interface Profile {
  /** 고유 이름. 영문·숫자로 시작하고 영문·숫자·`_.-`로 된 64자 이하 */
  name: string;
  /** 패널에 보일 이름 */
  title: string;
  /** 패널의 고르기 목록에 보일 설명 */
  description?: string;
  /** 시스템 프롬프트에 넣을 지침 */
  instructions: string;
  /** 이 프로필에서 모델에게 보여 줄 스킬 이름. 없으면 받은 스킬 모두 */
  skills?: string[];
  /** 이 프로필에서 모델에게 보여 줄 실행 작업 이름(exec.tasks). 없으면 모두 */
  tasks?: string[];
  /** 개발자가 고르지 않았을 때 쓸 프로필. 많아야 하나 */
  default?: true;
}

/** 패널에 보일 것(지침은 보내지 않는다) */
export type ProfileInfo = Pick<Profile, 'name' | 'title' | 'description' | 'default'>;

const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const isNameList = (v: unknown): v is string[] => Array.isArray(v) && v.every(isText);
const PROFILE_KEYS = new Set(['name', 'title', 'description', 'instructions', 'skills', 'tasks', 'default']);

/** 원격 설정의 profiles 값이 규격에 맞는지. 맞으면 undefined, 아니면 무엇이 틀렸는지 */
export function profilesProblem(v: unknown): string | undefined {
  if (!Array.isArray(v)) return '프로필 목록이어야 함';
  const seen = new Set<string>();
  let defaults = 0;
  for (const [i, p] of v.entries()) {
    const at = `${i + 1}번째 프로필`;
    if (!p || typeof p !== 'object' || Array.isArray(p)) return `${at}: 객체여야 함`;
    const o = p as Record<string, unknown>;
    const unknown = Object.keys(o).filter((k) => !PROFILE_KEYS.has(k));
    if (unknown.length) return `${at}: 모르는 키 ${unknown.join(', ')}`;
    if (typeof o.name !== 'string' || !NAME.test(o.name)) return `${at}: name은 영문·숫자로 시작하고 영문·숫자·_.-로 된 64자 이하여야 함`;
    if (seen.has(o.name)) return `${at}: name(${o.name})이 겹침`;
    seen.add(o.name);
    if (!isText(o.title)) return `${at}(${o.name}): title은 빈 글이 아니어야 함`;
    if ('description' in o && typeof o.description !== 'string') return `${at}(${o.name}): description은 글이어야 함`;
    if (!isText(o.instructions)) return `${at}(${o.name}): instructions는 빈 글이 아니어야 함`;
    for (const key of ['skills', 'tasks'] as const) {
      if (key in o && !isNameList(o[key])) return `${at}(${o.name}): ${key}는 빈 글이 없는 글 목록이어야 함`;
    }
    if ('default' in o && o.default !== true) return `${at}(${o.name}): default는 true만 씀`;
    if (o.default === true) defaults++;
  }
  return defaults > 1 ? 'default: true인 프로필은 하나만 둘 수 있음' : undefined;
}

/** 검사를 통과한 profiles 값을 읽는다. 틀린 값이면 빈 목록 */
export function readProfiles(v: unknown): Profile[] {
  if (profilesProblem(v) !== undefined) return [];
  return (v as Array<Record<string, unknown>>).map((o) => ({
    name: o.name as string,
    title: (o.title as string).trim(),
    ...(isText(o.description) ? { description: o.description.trim() } : {}),
    instructions: (o.instructions as string).trim().slice(0, PROFILE_INSTRUCTIONS_MAX),
    ...(o.skills ? { skills: [...new Set(o.skills as string[])] } : {}),
    ...(o.tasks ? { tasks: [...new Set(o.tasks as string[])] } : {}),
    ...(o.default === true ? { default: true as const } : {}),
  }));
}

export const profileInfo = (p: ProfileInfo): ProfileInfo => ({
  name: p.name,
  title: p.title,
  ...(p.description ? { description: p.description } : {}),
  ...(p.default ? { default: true as const } : {}),
});

/** 저장해 둔 프로필 목록(ProfileInfo[])이 맞는 모양인지 */
export function isProfileInfoList(v: unknown): v is ProfileInfo[] {
  return (
    Array.isArray(v) &&
    v.every((p) => p && typeof p === 'object' && typeof p.name === 'string' && NAME.test(p.name) && isText(p.title))
  );
}

/**
 * 그 프로필을 쓰는 까닭. chosen: 개발자가 고름, default: 기본 프로필, only: 프로필이 하나뿐,
 * none: '프로필 없음'을 골랐거나 프로필이 없음, unchosen: 프로필이 둘 이상인데 고르지 않았고 기본 프로필도 없음
 */
export type ProfileWhy = 'chosen' | 'default' | 'only' | 'none' | 'unchosen';

/**
 * 쓸 프로필을 정한다. chosen은 개발자가 고른 이름('' = 프로필 없음, undefined = 고른 적 없음).
 * 고른 것이 목록에 있으면 그것, 없으면 기본 프로필, 그것도 없고 프로필이 하나뿐이면 그것.
 */
export function pickProfile<P extends ProfileInfo>(profiles: readonly P[], chosen: string | undefined): { profile?: P; why: ProfileWhy } {
  if (!profiles.length) return { why: 'none' };
  if (chosen === '') return { why: 'none' };
  const mine = chosen === undefined ? undefined : profiles.find((p) => p.name === chosen);
  if (mine) return { profile: mine, why: 'chosen' };
  const fallback = profiles.find((p) => p.default);
  if (fallback) return { profile: fallback, why: 'default' };
  if (profiles.length === 1) return { profile: profiles[0], why: 'only' };
  return { why: 'unchosen' };
}

/**
 * 다시 연 대화가 시작할 때 쓴 프로필. kept는 저장해 둔 이름('' = 프로필 없이, undefined = 모름: 새 대화·이 기능 전 저장본).
 * 그 프로필을 그대로 쓸 수 있으면 { profile }(프로필 없이면 profile 없음), 모르거나 목록에서 빠졌으면 undefined(새 대화처럼 고른다).
 */
export function keptProfile<P extends ProfileInfo>(profiles: readonly P[], kept: string | undefined): { profile?: P } | undefined {
  if (kept === undefined) return undefined;
  if (kept === '') return {};
  const profile = profiles.find((p) => p.name === kept);
  return profile ? { profile } : undefined;
}

/** 프로필이 정한 이름만 남긴다. 이름 목록이 없으면 모두. 목록에 있는데 받은 것에 없는 이름도 돌려준다(로그용) */
export function filterByProfile<T extends { name: string }>(items: readonly T[], names: readonly string[] | undefined): { kept: T[]; missing: string[] } {
  if (!names) return { kept: [...items], missing: [] };
  const want = new Set(names);
  const have = new Set(items.map((t) => t.name));
  return { kept: items.filter((t) => want.has(t.name)), missing: names.filter((n) => !have.has(n)) };
}
