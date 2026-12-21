// IDE 설정 ↔ core 설정. 여기서는 IDE 설정(codeAgent.*)의 값을 읽어 넘기기만 한다.
// 키 목록·기본값·검사·원격 설정 합치기는 모두 core/settings.ts에 있다. 값을 어디에 두는지는 IDE가 정한다(SettingsStore).

import type { KeepPolicy } from '../core/sessions';
import type { Profile } from '../core/profiles';
import {
  fetchProfiles,
  keepPolicy,
  normalizeSettings,
  readEndpoints,
  resolveConfig,
  SETTING_KEYS,
  type AgentConfig,
  type Endpoints,
  type RawSettings,
  type ResolveOptions,
  type SettingKey,
  type Settings,
} from '../core/settings';
import type { SettingsStore } from './ide';

export { SettingsError, type AgentConfig } from '../core/settings';

const SECTION = 'codeAgent';

/** 설정 ID(오류 문구, 설정 열기 버튼). IDE마다 같다. 예: llmUrl → codeAgent.llmUrl */
export const settingId = (key: SettingKey): string => `${SECTION}.${key}`;

/** 패널이 열어 달라고 할 수 있는 설정 화면 검색어(우리 설정만) */
export const isSettingsQuery = (q: unknown): q is string => typeof q === 'string' && (q === SECTION || /^codeAgent\.[A-Za-z]+$/.test(q));

/** 지금 로컬 설정. 원격 설정을 받기 전에도, 받은 뒤에도 쓴다. */
export class LocalConfig {
  constructor(readonly store: SettingsStore) {}

  /** core가 아는 키의 값만 */
  private raw(): RawSettings {
    const all = this.store.read();
    return Object.fromEntries(SETTING_KEYS.map((key) => [key, all[key]]));
  }

  /** 기본값을 채우고 잘못된 값은 기본값으로 */
  settings(): Settings {
    return normalizeSettings(this.raw());
  }

  /** 대화 보관 기준(원격 설정을 받기 전에도 쓴다) */
  keepPolicy(): KeepPolicy {
    return keepPolicy(this.raw());
  }

  /** 설정의 주소들. 잘못된 주소면 SettingsError */
  endpoints(): Endpoints {
    return readEndpoints(this.raw(), settingId);
  }

  /** 대화를 시작할 때 설정을 정한다(원격 설정 합치기, 모델 고르기는 core). */
  load(token: string | undefined, opts: Omit<ResolveOptions, 'label'> = {}): Promise<AgentConfig> {
    return resolveConfig(this.raw(), token, { ...opts, label: settingId });
  }

  /** 원격 설정의 업무 프로필 목록만(첫 질문 전에 패널에 보이려고). 못 받으면 undefined */
  profiles(token: string | undefined, opts: Omit<ResolveOptions, 'label'> = {}): Promise<Profile[] | undefined> {
    return fetchProfiles(this.raw(), token, { ...opts, label: settingId });
  }
}
