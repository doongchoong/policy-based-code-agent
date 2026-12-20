// 서버 샘플(server-sample/)의 데이터가 확장의 규칙과 맞는지 본다. 게이트웨이 자체의 시험은 server-sample/test_gateway.py.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { REMOTE_CONFIG_KEYS, remoteValueProblem, SETTING_DEFAULTS } from '../src/core/settings';

const root = path.join(__dirname, '..', '..');
const sample = path.join(root, 'server-sample', 'data');
const readJson = (p: string): any => JSON.parse(readFileSync(p, 'utf8'));
const policy = readJson(path.join(sample, 'policy.json'));

describe('서버 샘플 데이터', () => {
  it('팀마다 원격 설정 파일이 있고, 값이 모두 확장의 검사를 통과한다', () => {
    const teams = Object.entries<any>(policy.teams);
    assert.ok(teams.length >= 2);
    for (const [team, info] of teams) {
      const cfg = readJson(path.join(sample, info.config));
      for (const key of REMOTE_CONFIG_KEYS) {
        if (key in cfg) assert.equal(remoteValueProblem(key, cfg[key]), undefined, `${team}: ${key}`);
      }
      const unknown = Object.keys(cfg).filter((k) => !(REMOTE_CONFIG_KEYS as readonly string[]).includes(k));
      assert.deepEqual(unknown, [], `${team}: 확장이 모르는 키`);
    }
  });

  it('blockedPaths를 내려 주는 팀은 기본 목록을 지킨다(통째로 바꾸기 때문)', () => {
    for (const [team, info] of Object.entries<any>(policy.teams)) {
      const cfg = readJson(path.join(sample, info.config));
      if (!cfg.blockedPaths) continue;
      const missing = SETTING_DEFAULTS.blockedPaths.filter((p) => !cfg.blockedPaths.includes(p));
      assert.deepEqual(missing, [], team);
    }
  });

  it('run_task를 허용한 팀은 exec도 켰고, 사용자는 있는 팀에만 속한다', () => {
    for (const [team, info] of Object.entries<any>(policy.teams)) {
      const cfg = readJson(path.join(sample, info.config));
      if (cfg.allowedTools?.includes('run_task')) assert.notEqual(cfg.exec?.level ?? 'off', 'off', team);
    }
    for (const [user, info] of Object.entries<any>(policy.users)) assert.ok(info.team in policy.teams, user);
  });

  it('스킬은 이름 규칙에 맞고 설명이 있으며, 팀이 가리키는 스킬은 모두 있다', () => {
    const dir = path.join(sample, 'skills');
    const names = readdirSync(dir).filter((n) => existsSync(path.join(dir, n, 'SKILL.md')));
    for (const name of names) {
      assert.match(name, /^[a-z0-9][a-z0-9-]{0,63}$/);
      const head = readFileSync(path.join(dir, name, 'SKILL.md'), 'utf8').split('\n---')[0];
      assert.match(head, new RegExp(`^---\\nname: ${name}\\ndescription: \\S`), name);
    }
    for (const [team, info] of Object.entries<any>(policy.teams)) {
      if (info.skills === '*') continue;
      for (const s of info.skills) assert.ok(names.includes(s), `${team}: 없는 스킬 ${s}`);
    }
  });
});
