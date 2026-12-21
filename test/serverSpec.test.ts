// 서버 규격 문서(docs/server-spec.md)와 원격 설정 스키마(docs/remote-config.schema.json)가 코드와 같은지 본다.
// 요청·응답의 모양(docs/server-api.md)은 serverApi.test.ts가 본다.
// 문서의 표·예시·스키마를 실제 resolveConfig에 넣어, 문서가 말한 대로 받아들이고 버리는지 확인한다.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { EDIT_MODES } from '../src/core/policy/edit';
import { REMOTE_CONFIG_KEYS, resolveConfig, SETTING_DEFAULTS, type AgentConfig } from '../src/core/settings';
import { remoteConfigExamples, remoteConfigTableKeys } from './protocolDoc';

const root = path.join(__dirname, '..', '..');

interface Schema {
  type?: string;
  enum?: unknown[];
  items?: Schema;
  minLength?: number;
  minimum?: number;
  exclusiveMinimum?: number;
  uniqueItems?: boolean;
  pattern?: string;
  required?: string[];
  properties?: Record<string, Schema>;
  additionalProperties?: boolean;
}

const schema = JSON.parse(readFileSync(path.join(root, 'docs/remote-config.schema.json'), 'utf8')) as Schema;
const props = schema.properties ?? {};

/** 이 스키마가 쓰는 만큼만 보는 작은 검사기. 틀린 곳의 설명 목록(맞으면 빈 목록) */
function schemaErrors(s: Schema, v: unknown, at = '$'): string[] {
  if (s.enum && !s.enum.includes(v)) return [`${at}: ${JSON.stringify(v)}는 ${s.enum.join('|')} 가운데 하나가 아님`];
  switch (s.type) {
    case 'object': {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return [`${at}: 객체가 아님`];
      const o = v as Record<string, unknown>;
      const missing = (s.required ?? []).filter((k) => !(k in o)).map((k) => `${at}.${k}: 빠짐`);
      const extra = s.additionalProperties === false ? Object.keys(o).filter((k) => !(k in (s.properties ?? {}))).map((k) => `${at}.${k}: 모르는 키`) : [];
      return [...missing, ...extra, ...Object.entries(s.properties ?? {}).flatMap(([k, sub]) => (k in o ? schemaErrors(sub, o[k], `${at}.${k}`) : []))];
    }
    case 'array': {
      if (!Array.isArray(v)) return [`${at}: 목록이 아님`];
      const out = v.flatMap((x, i) => schemaErrors(s.items ?? {}, x, `${at}[${i}]`));
      if (s.uniqueItems && new Set(v).size !== v.length) out.push(`${at}: 겹치는 항목`);
      return out;
    }
    case 'string':
      if (typeof v !== 'string') return [`${at}: 글이 아님`];
      if (s.pattern && !new RegExp(s.pattern).test(v)) return [`${at}: ${s.pattern}에 맞지 않음`];
      return s.minLength && v.length < s.minLength ? [`${at}: ${s.minLength}자보다 짧음`] : [];
    case 'number':
    case 'integer':
      if (typeof v !== 'number' || !Number.isFinite(v) || (s.type === 'integer' && !Number.isInteger(v))) return [`${at}: ${s.type}가 아님`];
      if (s.minimum !== undefined && v < s.minimum) return [`${at}: ${s.minimum}보다 작음`];
      if (s.exclusiveMinimum !== undefined && v <= s.exclusiveMinimum) return [`${at}: ${s.exclusiveMinimum} 이하`];
      return [];
    default:
      return [];
  }
}

/** 원격 설정 키 하나가 AgentConfig의 어디에 반영되는지 */
function effectOf(key: string, c: AgentConfig): unknown {
  switch (key) {
    case 'editMode':
      return c.editPolicy?.forced;
    case 'maxEditMode':
      return c.editPolicy?.max;
    case 'sessionKeepCount':
      return c.keep.maxCount;
    case 'sessionKeepDays':
      return c.keep.maxDays;
    default:
      return (c as unknown as Record<string, unknown>)[key];
  }
}

/** 받아들인 값이 반영됐는지. disabledTools는 로컬 목록과 합치므로 들어 있기만 하면 된다. */
function assertApplied(key: string, value: unknown, c: AgentConfig, where: string): void {
  const got = effectOf(key, c);
  if (key === 'exec') {
    // 빠진 하위 키는 기본값으로 채우므로, 준 값만 견준다.
    const v = value as { level: string; tasks?: Array<{ name: string; command: string }>; allow?: string[]; timeoutSec?: number; confirm?: string };
    assert.equal(c.exec.level, v.level, `${where}: exec.level`);
    assert.deepEqual(c.exec.tasks.map((t) => [t.name, t.command]), (v.tasks ?? []).map((t) => [t.name, t.command.trim()]), `${where}: exec.tasks`);
    assert.deepEqual(c.exec.allow, v.allow ?? [], `${where}: exec.allow`);
    if (v.timeoutSec) assert.equal(c.exec.timeoutSec, v.timeoutSec, `${where}: exec.timeoutSec`);
    assert.equal(c.exec.confirm, v.confirm, `${where}: exec.confirm`);
    return;
  }
  if (key === 'disabledTools') {
    for (const name of value as string[]) assert.ok((got as string[]).includes(name), `${where}: disabledTools에 ${name}이 없음`);
    return;
  }
  const want = typeof value === 'string' ? value.trim() : value;
  assert.deepEqual(got, want, `${where}: ${key}가 반영되지 않음`);
}

/** 스키마 한 칸에서 "맞는 값"과 "틀린 값"을 만든다. 틀린 값을 받으면 확장은 대화를 시작하지 않아야 한다. */
function samplesFor(key: string, s: Schema): { valid: unknown[]; invalid: unknown[] } {
  if (key === 'exec') {
    const task = { name: 'test', description: '단위 테스트', command: 'mvn -q test', requires: ['mvn'], timeoutSec: 300 };
    return {
      valid: [{ level: 'off' }, { level: 'tasks', tasks: [task] }, { level: 'command', allow: ['make', 'ctest'], timeoutSec: 120, confirm: 'always' }],
      invalid: [
        'tasks',
        null,
        [],
        {},
        { level: 'shell' },
        { level: 'tasks', tasks: 'test' },
        { level: 'tasks', tasks: [{ name: 'test' }] },
        { level: 'tasks', tasks: [{ ...task, name: 'run tests' }] },
        { level: 'tasks', tasks: [{ ...task, requires: ['mvn', ''] }] },
        { level: 'tasks', tasks: [{ ...task, timeoutSec: 0 }] },
        { level: 'command', allow: ['make', 3] },
        { level: 'command', timeoutSec: -1 },
        { level: 'tasks', confirm: 'never' },
      ],
    };
  }
  if (key === 'profiles') {
    // 이름 겹침과 기본 둘은 스키마로 쓸 수 없어 profiles.test.ts가 본다.
    const p = { name: 'batch', title: '배치 개발', instructions: '다시 돌려도 결과가 같게 짠다.' };
    return {
      valid: [[p, { name: 'web.ui_2', title: '화면', description: '설명', instructions: '규칙', skills: ['a'], tasks: [], default: true }]],
      invalid: [
        p,
        'batch',
        null,
        [{ name: 'batch' }],
        [{ ...p, name: '배치' }],
        [{ ...p, title: '' }],
        [{ ...p, instructions: '' }],
        [{ ...p, skills: 'a' }],
        [{ ...p, tasks: [''] }],
        [{ ...p, default: false }],
        [{ ...p, skill: ['a'] }],
      ],
    };
  }
  if (s.enum) return { valid: [...s.enum], invalid: ['readonly', 1, null] };
  switch (s.type) {
    case 'array':
      return { valid: [['read_file', 'grep']], invalid: ['read_file', 3, null, ['read_file', ''], ['read_file', 3]] };
    case 'string':
      return { valid: ['값-1'], invalid: [3, ['x'], null] };
    case 'integer':
      return { valid: [0, 7], invalid: [-1, 1.5, '7', null] };
    case 'number':
      return { valid: [2.5, 7], invalid: [0, -1, '7', null] };
    default:
      throw new Error(`${key}: 시험이 모르는 스키마 형식`);
  }
}

describe('서버 규격 문서와 원격 설정 스키마', () => {
  let remote: unknown = {};
  let base = '';
  const server = http.createServer((req, res) => {
    if (req.url === '/config') return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(remote));
    res.writeHead(404).end();
  });
  before(async () => {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  const resolveWith = (r: unknown) => {
    remote = r;
    return resolveConfig({ llmUrl: base, configUrl: `${base}/config`, model: 'local-model' }, undefined);
  };

  it('스키마의 키, 문서 "응답 키" 표, 코드가 읽는 키가 같다', () => {
    const code = [...REMOTE_CONFIG_KEYS].sort();
    assert.deepEqual(Object.keys(props).sort(), code, '스키마');
    assert.deepEqual([...remoteConfigTableKeys(root)].sort(), code, '문서 표');
  });

  it('작업 모드의 값은 스키마와 코드가 같다', () => {
    assert.deepEqual(props.editMode.enum, [...EDIT_MODES]);
    assert.deepEqual(props.maxEditMode.enum, [...EDIT_MODES]);
  });

  it('스키마가 받는 값은 코드도 반영하고, 스키마가 거르는 값이면 대화를 시작하지 않는다', async () => {
    for (const key of REMOTE_CONFIG_KEYS) {
      const { valid, invalid } = samplesFor(key, props[key]);
      for (const v of valid) {
        assert.deepEqual(schemaErrors(props[key], v), [], `${key}=${JSON.stringify(v)}는 스키마에 맞아야 함`);
        assertApplied(key, v, await resolveWith({ [key]: v }), `${key}=${JSON.stringify(v)}`);
      }
      for (const v of invalid) {
        assert.notDeepEqual(schemaErrors(props[key], v), [], `${key}=${JSON.stringify(v)}는 스키마가 걸러야 함`);
        await assert.rejects(resolveWith({ [key]: v }), new RegExp(`${key}\\(.*시작하지 않습니다|시작하지 않습니다: .*${key}\\(`), `${key}=${JSON.stringify(v)}면 시작하지 않아야 함`);
      }
    }
  });

  it('문서의 원격 설정 예시는 스키마에 맞고, 키마다 실제로 반영된다', async () => {
    const examples = remoteConfigExamples(root);
    assert.ok(examples.length >= 8, `예시가 ${examples.length}개뿐(<!-- 원격 설정 예시 --> 표시를 확인)`);
    for (const [i, ex] of examples.entries()) {
      assert.deepEqual(schemaErrors(schema, ex), [], `예시 ${i + 1}`);
      const c = await resolveWith(ex);
      for (const [key, v] of Object.entries(ex as Record<string, unknown>)) {
        assert.ok((REMOTE_CONFIG_KEYS as readonly string[]).includes(key), `예시 ${i + 1}: 코드가 읽지 않는 키 ${key}`);
        assertApplied(key, v, c, `예시 ${i + 1}`);
      }
    }
  });

  it('막을 경로를 바꾸는 예시는 기본 목록을 모두 지킨다(문서가 그렇게 하라고 하므로)', () => {
    const withPaths = remoteConfigExamples(root).filter((ex) => 'blockedPaths' in (ex as object)) as Array<{ blockedPaths: string[] }>;
    assert.ok(withPaths.length > 0);
    for (const ex of withPaths) for (const p of SETTING_DEFAULTS.blockedPaths) assert.ok(ex.blockedPaths.includes(p), `기본 경로 ${p}가 빠짐`);
  });
});
