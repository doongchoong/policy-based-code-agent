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
  resolveContextWindow,
  contextWindowOf,
  SETTING_DEFAULTS,
  AGENT_NAME_MAX,
  AGENT_AVATARS,
  SETTING_KEYS,
  SettingsError,
} from '../src/core/settings';
import { ContextLimitError, overContextLimit, thresholdsWithin } from '../src/core/policy/limit';
import { EDIT_MODES, effectiveEditMode } from '../src/core/policy/edit';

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

  it('작업 모드: 목록에 있는 값만, 아니면 검토(review)', () => {
    assert.equal(normalizeSettings({}).editMode, 'review');
    assert.equal(normalizeSettings({ editMode: ' auto ' }).editMode, 'auto');
    assert.equal(normalizeSettings({ editMode: 'yolo' }).editMode, 'review');
    assert.deepEqual([...EDIT_MODES], ['suggest', 'review', 'auto']);
  });

  it('작업 모드: 정책의 고정이 먼저, 그다음 상한(그보다 높으면 상한으로), 없으면 고른 모드', () => {
    assert.equal(effectiveEditMode('auto'), 'auto');
    assert.equal(effectiveEditMode('auto', { max: 'review' }), 'review');
    assert.equal(effectiveEditMode('suggest', { max: 'review' }), 'suggest', '상한보다 낮은 모드는 그대로');
    assert.equal(effectiveEditMode('review', { max: 'suggest' }), 'suggest');
    assert.equal(effectiveEditMode('suggest', { forced: 'auto' }), 'auto', '고정은 고른 모드와 상관없이');
    assert.equal(effectiveEditMode('auto', { forced: 'review', max: 'suggest' }), 'review', '고정이 상한보다 먼저');
  });

  it('작업 모드: package.json의 선택지와 화면의 모드 목록이 core 목록과 같다', () => {
    const pkg = JSON.parse(readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
    assert.deepEqual(pkg.contributes.configuration.properties['codeAgent.editMode'].enum, [...EDIT_MODES]);
    const js = readFileSync(path.join(__dirname, '..', '..', 'media', 'chat.js'), 'utf8');
    assert.match(js, new RegExp(`const EDIT_MODES = \\[${EDIT_MODES.map((m) => `'${m}'`).join(', ')}\\];`));
  });

  it('에이전트 그림: package.json의 선택지와 화면의 그림 목록이 core 목록과 같다', () => {
    const pkg = JSON.parse(readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
    assert.deepEqual(pkg.contributes.configuration.properties['codeAgent.agentAvatar'].enum, [...AGENT_AVATARS]);
    // 그림은 패널 공용 조각(panel-kit.js)에 있다.
    const js = readFileSync(path.join(__dirname, '..', '..', 'media', 'panel-kit.js'), 'utf8');
    const block = js.slice(js.indexOf('const AVATARS = {'), js.indexOf('const DEFAULT_AVATAR'));
    const keys = [...block.matchAll(/^ {6}(\w+): \[$/gm)].map((m) => m[1]);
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

  it('원격 설정은 준 키만 덮고, 주소·대화 압축은 로컬 값을 지킨다', async () => {
    remote = {
      model: 'remote-model',
      maxToolResultChars: 999,
      blockedPaths: ['**/secret/**'],
      newChatSuggestTokens: 0,
      sessionKeepDays: 3,
      sessionHeader: '',
      harness: '원격 하네스',
      harnessVersion: 'h-1',
      llmUrl: 'http://evil.example',
      conversationCompression: true,
      disabledTools: ['delete_file', 'rename_file'],
    };
    const c = await resolveConfig(
      { llmUrl: llm, configUrl: `${llm}/config`, model: 'local-model', sessionHeader: 'x-local', disabledTools: ['get_problems', 'delete_file'] },
      't',
    );
    assert.deepEqual(c.disabledTools, ['get_problems', 'delete_file', 'rename_file'], '끌 툴은 로컬과 원격을 합친다');
    assert.equal(c.model, 'remote-model');
    assert.equal(c.maxIterations, SETTING_DEFAULTS.maxIterations, '주지 않은 키는 로컬 값');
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
    remote = { model: 'm', allowedTools: ['read_file', 'grep', 'read_file', 'io_find'] };
    const c = await resolveConfig({ llmUrl: llm, configUrl: `${llm}/config` }, undefined);
    assert.deepEqual(c.allowedTools, ['read_file', 'grep', 'io_find'], '겹치면 한 번');

    remote = { model: 'm', allowedTools: [] };
    const empty = await resolveConfig({ llmUrl: llm, configUrl: `${llm}/config` }, undefined);
    assert.deepEqual(empty.allowedTools, [], '빈 목록은 "툴 없음"');

    const local = await resolveConfig({ llmUrl: llm, model: 'm' }, undefined);
    assert.equal(local.allowedTools, undefined, '원격 설정이 없으면 목록 없음(모든 툴)');
  });

  it('원격 설정 값이 규격에 맞지 않으면 시작하지 않는다(틀린 값을 버리면 정책보다 넓게 열릴 수 있으므로)', async () => {
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ allowedTools: 'read_file' }, /allowedTools\(빈 글이 없는 글 목록이어야 함\)/],
      [{ allowedTools: null }, /allowedTools\(/],
      [{ allowedTools: ['read_file', 3] }, /allowedTools\(/],
      [{ disabledTools: 'delete_file' }, /disabledTools\(/],
      [{ blockedPaths: ['**/secret/**', ''] }, /blockedPaths\(/],
      [{ maxIterations: 0 }, /maxIterations\(양수여야 함\)/],
      [{ contextWindowTokens: 1.5 }, /contextWindowTokens\(0 이상 정수여야 함\)/],
      [{ model: 3 }, /model\(글이어야 함\)/],
      [{ harness: ['x'] }, /harness\(글이어야 함\)/],
    ];
    for (const [r, re] of cases) {
      remote = { model: 'm', ...r };
      await assert.rejects(
        resolveConfig({ llmUrl: llm, configUrl: `${llm}/config` }, undefined),
        (e: unknown) => e instanceof Error && re.test(e.message) && /시작하지 않습니다/.test(e.message),
        JSON.stringify(r),
      );
    }
    // 빈 글(모델·헤더·하네스)은 주지 않은 것으로 보고, 모르는 키는 무시한다.
    remote = { model: '', sessionHeader: '', harness: '', harnessVersion: '', laterKey: { a: 1 } };
    const c = await resolveConfig({ llmUrl: llm, configUrl: `${llm}/config`, model: 'local' }, undefined);
    assert.deepEqual([c.model, c.sessionHeader, c.harness, c.harnessVersion], ['local', '', undefined, undefined]);
  });

  it('컨텍스트 크기: 서버마다 다른 이름(limit.context, context_length, max_model_len 등)을 읽고, 모르면 0', () => {
    assert.equal(contextWindowOf({ id: 'a', limit: { context: 1000000, output: 384000 } }), 1000000);
    assert.equal(contextWindowOf({ id: 'a', context_length: 200000 }), 200000);
    assert.equal(contextWindowOf({ id: 'a', context_window: 128000 }), 128000);
    assert.equal(contextWindowOf({ id: 'a', max_model_len: 32768 }), 32768);
    assert.equal(contextWindowOf({ id: 'a', top_provider: { context_length: 64000 } }), 64000);
    assert.equal(contextWindowOf({ id: 'a', context_length: '200000' }), 0, '글자는 안 읽음');
    assert.equal(contextWindowOf({ id: 'a' }), 0);
    assert.equal(contextWindowOf(undefined), 0);
  });

  it('세션 한도: 정책 > 로컬 설정 > 모델 크기. 정책·설정은 모델보다 작게만 잡을 수 있다', async () => {
    models = { data: [{ id: 'm1', limit: { context: 111 } }, { id: 'm2', context_length: 1000 }] };
    const base = { llmUrl: llm, model: 'm2' };
    assert.deepEqual(await resolveContextWindow({ ...base, contextWindowTokens: 0 }, 'secret'), { size: 1000, source: 'model', modelSize: 1000 });
    assert.deepEqual(hits.at(-1), { url: '/v1/models', auth: 'Bearer secret' });
    assert.deepEqual(
      await resolveContextWindow({ ...base, contextWindowTokens: 300, contextWindowFrom: 'remote' }, 't'),
      { size: 300, source: 'policy', modelSize: 1000 },
      '정책이 세션을 일부러 작게',
    );
    assert.deepEqual(await resolveContextWindow({ ...base, contextWindowTokens: 300, contextWindowFrom: 'local' }, 't'), { size: 300, source: 'setting', modelSize: 1000 });
    assert.deepEqual(
      await resolveContextWindow({ ...base, contextWindowTokens: 5000, contextWindowFrom: 'remote' }, 't'),
      { size: 1000, source: 'model', modelSize: 1000 },
      '모델보다 크게 잡으면 모델 크기',
    );
    assert.deepEqual(
      await resolveContextWindow({ llmUrl: `${llm}/nothing`, model: 'm2', contextWindowTokens: 5000, contextWindowFrom: 'remote' }, 't'),
      { size: 5000, source: 'policy', modelSize: 0 },
      '모델 크기를 모르면 정한 값 그대로',
    );
    assert.deepEqual(await resolveContextWindow({ llmUrl: llm, model: 'none', contextWindowTokens: 0 }, 't'), { size: 0, source: 'none', modelSize: 0 });
  });

  it('세션 한도는 원격 설정(정책)이 로컬 설정보다 우선한다', async () => {
    remote = { contextWindowTokens: 64000 };
    const c = await resolveConfig({ llmUrl: llm, configUrl: `${llm}/config`, model: 'm', contextWindowTokens: 200000 }, 't');
    assert.equal(c.contextWindowTokens, 64000);
    assert.equal(c.contextWindowFrom, 'remote');
    remote = {};
    const local = await resolveConfig({ llmUrl: llm, configUrl: `${llm}/config`, model: 'm', contextWindowTokens: 200000 }, 't');
    assert.deepEqual([local.contextWindowTokens, local.contextWindowFrom], [200000, 'local'], '정책이 주지 않으면 로컬 설정');
    const none = await resolveConfig({ llmUrl: llm, model: 'm' }, 't');
    assert.deepEqual([none.contextWindowTokens, none.contextWindowFrom], [0, undefined], '기본값은 0(모델 크기)');
  });

  it('작업 모드: 원격 설정의 maxEditMode는 상한, editMode는 고정. 잘못된 값이면 시작하지 않는다', async () => {
    const base = { llmUrl: llm, configUrl: `${llm}/config`, model: 'm', editMode: 'auto' };
    remote = { maxEditMode: 'review' };
    let c = await resolveConfig(base, 't');
    assert.deepEqual([c.editMode, c.editPolicy], ['review', { max: 'review' }]);
    remote = { editMode: 'suggest' };
    c = await resolveConfig(base, 't');
    assert.deepEqual([c.editMode, c.editPolicy], ['suggest', { forced: 'suggest' }]);
    remote = { maxEditMode: 'all', editMode: 3 };
    await assert.rejects(resolveConfig(base, 't'), /editMode\(suggest, review, auto 가운데 하나여야 함\), maxEditMode\(/, '잘못된 값이면 상한 없이 열지 않는다');
    remote = {};
    c = await resolveConfig(base, 't');
    assert.deepEqual([c.editMode, c.editPolicy], ['auto', undefined]);
    const none = await resolveConfig({ llmUrl: llm, model: 'm' }, 't');
    assert.equal(none.editMode, 'review', '기본값은 검토');
  });

  it('세션 한도가 작으면 긴 대화 정리·새 대화 권유 기준을 한도의 60%·80% 안으로 낮춘다. 끈 기준(0)은 그대로', () => {
    assert.deepEqual(thresholdsWithin(0, 40000, 60000), { trim: 40000, suggest: 60000 }, '한도를 모르면 그대로');
    assert.deepEqual(thresholdsWithin(1_000_000, 40000, 60000), { trim: 40000, suggest: 60000 }, '한도가 크면 그대로');
    assert.deepEqual(thresholdsWithin(32000, 40000, 60000), { trim: 19200, suggest: 25600 });
    assert.deepEqual(thresholdsWithin(50000, 40000, 60000), { trim: 30000, suggest: 40000 });
    assert.deepEqual(thresholdsWithin(32000, 0, 0), { trim: 0, suggest: 0 }, '끈 기능은 켜지 않는다');
    assert.deepEqual(thresholdsWithin(32000, 10000, 20000), { trim: 10000, suggest: 20000 }, '이미 작으면 그대로');
  });

  it('세션 한도에 닿았는지: 한도를 모르면(0) 막지 않는다', () => {
    assert.equal(overContextLimit(299, 300), false);
    assert.equal(overContextLimit(300, 300), true);
    assert.equal(overContextLimit(10 ** 9, 0), false);
    assert.match(new ContextLimitError(320, 300, 'policy').message, /정책이 정한 세션 한도\(300토큰\).*지금 320토큰.*새 대화/);
  });
});
