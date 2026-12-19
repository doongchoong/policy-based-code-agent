import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import {
  keepPolicy,
  normalizeSettings,
  readEndpoints,
  resolveConfig,
  SETTING_DEFAULTS,
  AGENT_NAME_MAX,
  AGENT_AVATARS,
  SETTING_KEYS,
  SettingsError,
} from '../src/core/settings';

describe('설정 목록', () => {
  it('package.json의 VS Code 설정과 키·기본값이 같다', () => {
    const pkg = JSON.parse(readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
    const props: Record<string, { default?: unknown }> = pkg.contributes.configuration.properties;
    assert.deepEqual(Object.keys(props).sort(), SETTING_KEYS.map((k) => `codeAgent.${k}`).sort());
    for (const key of SETTING_KEYS) assert.deepEqual(props[`codeAgent.${key}`].default, SETTING_DEFAULTS[key], key);
  });

  it('에이전트 이름: 앞뒤 공백·줄바꿈을 정리하고 40자에서 자른다', () => {
    assert.equal(normalizeSettings({}).agentName, '');
    assert.equal(normalizeSettings({ agentName: '  우리 팀\n 에이전트  ' }).agentName, '우리 팀 에이전트');
    assert.equal(normalizeSettings({ agentName: 'ㄱ'.repeat(50) }).agentName, 'ㄱ'.repeat(AGENT_NAME_MAX));
    assert.equal(normalizeSettings({ agentName: 42 }).agentName, '');
  });

  it('에이전트 그림: 목록에 있는 이름만, 아니면 기본 그림', () => {
    assert.equal(normalizeSettings({}).agentAvatar, 'robot');
    assert.equal(normalizeSettings({ agentAvatar: ' glasses ' }).agentAvatar, 'glasses');
    assert.equal(normalizeSettings({ agentAvatar: 'cat' }).agentAvatar, 'robot');
    assert.deepEqual([...AGENT_AVATARS], ['robot', 'glasses']);
  });

  it('에이전트 그림: package.json의 선택지와 화면의 그림 목록이 core 목록과 같다', () => {
    const pkg = JSON.parse(readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
    assert.deepEqual(pkg.contributes.configuration.properties['codeAgent.agentAvatar'].enum, [...AGENT_AVATARS]);
    const js = readFileSync(path.join(__dirname, '..', '..', 'media', 'chat.js'), 'utf8');
    const block = js.slice(js.indexOf('const AVATARS = {'), js.indexOf('const DEFAULT_AVATAR'));
    const keys = [...block.matchAll(/^ {4}(\w+): \[$/gm)].map((m) => m[1]);
    assert.deepEqual(keys, [...AGENT_AVATARS]);
  });

  it('빠진 키는 기본값, 타입이 틀린 값도 기본값으로 바꾼다', () => {
    const s = normalizeSettings({
      llmUrl: '  https://llm.example/v1/  ',
      maxIterations: -3,
      requestTimeoutSec: '120',
      conversationCompression: 'yes',
      blockedPaths: ['**/a', 3, ''],
      sessionKeepCount: 0,
      newChatSuggestTokens: 0,
      sessionHeader: ' x-session ',
    });
    assert.equal(s.llmUrl, 'https://llm.example/v1', '앞뒤 공백과 끝의 / 제거');
    assert.equal(s.maxIterations, SETTING_DEFAULTS.maxIterations);
    assert.equal(s.requestTimeoutSec, SETTING_DEFAULTS.requestTimeoutSec);
    assert.equal(s.conversationCompression, false);
    assert.deepEqual(s.blockedPaths, ['**/a']);
    assert.equal(s.sessionKeepCount, 0, '0은 "저장하지 않음"이라 받는다');
    assert.equal(s.newChatSuggestTokens, 0, '0은 "권하지 않음"');
    assert.equal(s.sessionHeader, 'x-session');
    assert.equal(s.configUrl, '');
    assert.deepEqual(keepPolicy({ sessionKeepDays: 7 }), { maxCount: SETTING_DEFAULTS.sessionKeepCount, maxDays: 7 });
    // 기본값 배열을 고쳐도 다음 결과에 번지지 않는다.
    normalizeSettings({}).blockedPaths.push('x');
    assert.deepEqual(normalizeSettings({}).blockedPaths, SETTING_DEFAULTS.blockedPaths);
  });

  it('주소가 http(s)가 아니면 그 설정 키와 IDE 쪽 이름으로 알린다. 빈 주소는 그대로 둔다', () => {
    assert.deepEqual(readEndpoints({ llmUrl: 'http://a' }), { llmUrl: 'http://a', configUrl: '', skillsUrl: '', mcpUrl: '' });
    assert.throws(
      () => readEndpoints({ llmUrl: 'http://a', mcpUrl: 'ftp://b' }, (k) => `codeAgent.${k}`),
      (e: unknown) => e instanceof SettingsError && e.key === 'mcpUrl' && /^codeAgent\.mcpUrl 주소가 올바르지 않습니다/.test(e.message),
    );
  });
});

describe('resolveConfig', () => {
  interface Hit {
    url: string;
    auth?: string;
  }
  const hits: Hit[] = [];
  let remote: unknown = {};
  let models: unknown = { data: [{ id: 'first-model' }] };
  const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
    hits.push({ url: req.url ?? '', auth: req.headers.authorization });
    const json = (obj: unknown) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(obj));
    if (req.url === '/config') return json(remote);
    if (req.url === '/v1/models') return json(models);
    res.writeHead(404).end();
  };
  // 포트가 다르면 다른 출처다(토큰 규칙 확인용).
  const llmServer = http.createServer(handler);
  const otherServer = http.createServer(handler);
  let llm = '';
  let other = '';

  before(async () => {
    for (const s of [llmServer, otherServer]) await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    llm = `http://127.0.0.1:${(llmServer.address() as AddressInfo).port}`;
    other = `http://127.0.0.1:${(otherServer.address() as AddressInfo).port}`;
  });
  after(() => {
    llmServer.close();
    otherServer.close();
  });
  beforeEach(() => {
    hits.length = 0;
    remote = {};
    models = { data: [{ id: 'first-model' }] };
  });

  it('LLM 주소가 비면 아무것도 부르지 않고 llmUrl 오류', async () => {
    await assert.rejects(
      resolveConfig({ configUrl: `${llm}/config` }, 't', { label: (k) => `codeAgent.${k}` }),
      (e: unknown) => e instanceof SettingsError && e.key === 'llmUrl' && /codeAgent\.llmUrl/.test(e.message),
    );
    assert.equal(hits.length, 0);
  });

  it('원격 설정 주소가 비면 로컬 설정만 쓰고, 모델이 없으면 /v1/models의 첫 모델', async () => {
    const c = await resolveConfig({ llmUrl: `${llm}/v1/`, maxIterations: 7 }, 't');
    assert.deepEqual(
      hits.map((h) => h.url),
      ['/v1/models'],
      '/config는 부르지 않음',
    );
    assert.equal(c.model, 'first-model');
    assert.equal(c.maxIterations, 7);
    assert.equal(c.source, '로컬 설정');
    assert.equal(c.llmUrl, `${llm}/v1`);
  });

  it('원격 설정은 맞는 값만 덮고, 주소·대화 압축은 로컬 값을 지킨다', async () => {
    remote = {
      model: 'remote-model',
      maxIterations: 0,
      maxToolResultChars: 999,
      blockedPaths: ['**/secret/**', 1],
      newChatSuggestTokens: 0,
      sessionKeepDays: 3,
      sessionHeader: '',
      harness: '원격 하네스',
      harnessVersion: 'h-1',
      llmUrl: 'http://evil.example',
      conversationCompression: true,
      disabledTools: ['delete_file', 'rename_file', 7],
    };
    const c = await resolveConfig(
      { llmUrl: llm, configUrl: `${llm}/config`, model: 'local-model', sessionHeader: 'x-local', disabledTools: ['get_problems', 'delete_file'] },
      't',
    );
    assert.deepEqual(c.disabledTools, ['get_problems', 'delete_file', 'rename_file'], '끌 툴은 로컬과 원격을 합친다');
    assert.equal(c.model, 'remote-model');
    assert.equal(c.maxIterations, SETTING_DEFAULTS.maxIterations, '0은 반복 횟수로 맞지 않아 무시');
    assert.equal(c.maxToolResultChars, 999);
    assert.deepEqual(c.blockedPaths, ['**/secret/**']);
    assert.equal(c.newChatSuggestTokens, 0, '원격에서도 0으로 끌 수 있다');
    assert.deepEqual(c.keep, { maxCount: SETTING_DEFAULTS.sessionKeepCount, maxDays: 3 });
    assert.equal(c.sessionHeader, 'x-local', '빈 글은 주지 않은 것으로 본다');
    assert.equal(c.harness, '원격 하네스');
    assert.equal(c.harnessVersion, 'h-1');
    assert.equal(c.llmUrl, llm, '주소는 원격 설정으로 바꾸지 않는다');
    assert.equal(c.compression, false);
    assert.equal(c.source, '원격 설정');
    assert.deepEqual(
      hits.map((h) => h.url),
      ['/config'],
      '모델이 정해졌으면 /v1/models는 부르지 않음',
    );
  });

  it('토큰은 LLM API와 같은 출처에만 보낸다', async () => {
    await resolveConfig({ llmUrl: llm, configUrl: `${other}/config` }, 'secret');
    const byUrl = Object.fromEntries(hits.map((h) => [h.url, h.auth]));
    assert.equal(byUrl['/config'], undefined, '다른 출처의 원격 설정에는 토큰 없이');
    assert.equal(byUrl['/v1/models'], 'Bearer secret');
  });

  it('원격 설정 주소가 있는데 받지 못하면 시작하지 않는다(configUrl 오류). 모델을 끝내 못 정하면 model 오류', async () => {
    const lines: string[] = [];
    await assert.rejects(
      resolveConfig({ llmUrl: llm, configUrl: `${llm}/nothing`, model: 'm' }, undefined, { log: (l) => lines.push(l) }),
      (e: unknown) => e instanceof SettingsError && e.key === 'configUrl' && /받지 못해 시작하지 않습니다/.test(e.message),
    );
    assert.match(lines.join('\n'), /GET .*\/nothing → 404/);
    remote = ['배열은 설정이 아님'];
    await assert.rejects(resolveConfig({ llmUrl: llm, configUrl: `${llm}/config`, model: 'm' }, undefined), (e: unknown) => e instanceof SettingsError && e.key === 'configUrl');

    models = { data: [] };
    await assert.rejects(resolveConfig({ llmUrl: llm }, undefined), (e: unknown) => e instanceof SettingsError && e.key === 'model');
  });

  it('원격 설정이 할 수 있는 일 목록을 주면 그대로 쓰고, 없으면 제한 없음', async () => {
    remote = { model: 'm', allowedTools: ['read_file', 'grep', 'read_file', 3, 'io_find'] };
    const c = await resolveConfig({ llmUrl: llm, configUrl: `${llm}/config` }, undefined);
    assert.deepEqual(c.allowedTools, ['read_file', 'grep', 'io_find'], '글자만, 겹치면 한 번');

    remote = { model: 'm', allowedTools: [] };
    const empty = await resolveConfig({ llmUrl: llm, configUrl: `${llm}/config` }, undefined);
    assert.deepEqual(empty.allowedTools, [], '빈 목록은 "툴 없음"');

    const local = await resolveConfig({ llmUrl: llm, model: 'm' }, undefined);
    assert.equal(local.allowedTools, undefined, '원격 설정이 없으면 목록 없음(모든 툴)');
  });
});
