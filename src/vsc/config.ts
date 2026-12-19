// VS Code 설정 ↔ core 설정. 여기서는 VS Code 설정(codeAgent.*)의 값을 읽어 넘기기만 한다.
// 키 목록·기본값·검사·원격 설정 합치기는 모두 core/settings.ts에 있다(이클립스도 같은 것을 쓴다).

import * as vscode from 'vscode';
import type { KeepPolicy } from '../core/sessions';
import {
  keepPolicy,
  normalizeSettings,
  readEndpoints as endpointsOf,
  resolveConfig,
  SETTING_KEYS,
  type AgentConfig,
  type Endpoints,
  type RawSettings,
  type ResolveOptions,
  type SettingKey,
  type Settings,
} from '../core/settings';

export { SettingsError, type AgentConfig } from '../core/settings';

const SECTION = 'codeAgent';

/** VS Code 설정 ID(오류 문구, 설정 열기 버튼). 예: llmUrl → codeAgent.llmUrl */
export const settingId = (key: SettingKey): string => `${SECTION}.${key}`;

/** core가 아는 키의 값만 VS Code 설정에서 읽는다. */
function readRaw(): RawSettings {
  const s = vscode.workspace.getConfiguration(SECTION);
  return Object.fromEntries(SETTING_KEYS.map((key) => [key, s.get(key)]));
}

/** 지금 로컬 설정(기본값 채움, 잘못된 값은 기본값) */
export function localSettings(): Settings {
  return normalizeSettings(readRaw());
}

/** 로컬 설정의 대화 보관 기준(원격 설정을 받기 전에도 쓴다) */
export function localKeepPolicy(): KeepPolicy {
  return keepPolicy(readRaw());
}

/** 설정의 주소들. 잘못된 주소면 SettingsError */
export function readEndpoints(): Endpoints {
  return endpointsOf(readRaw(), settingId);
}

/** 대화를 시작할 때 설정을 정한다(원격 설정 합치기, 모델 고르기는 core). */
export function loadConfig(token: string | undefined, opts: Omit<ResolveOptions, 'label'> = {}): Promise<AgentConfig> {
  return resolveConfig(readRaw(), token, { ...opts, label: settingId });
}
