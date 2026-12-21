// 실행 권한(docs/server-spec.md 12장): 판단(core/policy/exec), 결과 추리기(core/runOutput), 프로세스 실행(host/exec), run_task 툴.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { Tool } from '../src/core/agent';
import { PathGuard } from '../src/core/pathGuard';
import type { ChangeView } from '../src/core/policy/changeMachine';
import type { EditMode } from '../src/core/policy/edit';
import {
  EXEC_OFF,
  execValueProblem,
  isMissingTool,
  needsRunConfirm,
  programAllowed,
  readExecPolicy,
  splitCommand,
  type ExecPolicy,
} from '../src/core/policy/exec';
import { cleanOutput, formatRunReport, keepEnds, mergeJUnit, parseJUnit } from '../src/core/runOutput';
import { resolveConfig } from '../src/core/settings';
import { childEnv, commandSpec, findProgram, readJUnitReports, runProcess, type ProcessResult, type ProcessSpec } from '../src/host/exec';
import type { RunAnswer, RunRequest } from '../src/host/runConfirm';
import { availableExec, createRunTool, RUN_TOOL, withRunConfirm, type RunToolContext } from '../src/host/runTask';

const POSIX = process.platform !== 'win32';
const signal = new AbortController().signal;
const node = JSON.stringify(process.execPath);

describe('실행 권한 판단', () => {
  it('실행 확인: 자동은 모델이 쓴 명령까지 묻지 않고, 검토·제안만은 명령만 묻고, confirm always는 늘 묻는다', () => {
    const table: Array<[Parameters<typeof needsRunConfirm>, boolean]> = [
      [['task', 'suggest'], false],
      [['task', 'review'], false],
      [['task', 'auto'], false],
      [['mcp', 'review'], false],
      [['mcp', 'auto'], false],
      [['command', 'suggest'], true],
      [['command', 'review'], true],
      [['command', 'auto'], false],
      [['task', 'review', 'always'], true],
      [['mcp', 'suggest', 'always'], true],
      [['task', 'auto', 'always'], true],
      [['command', 'auto', 'always'], true],
    ];
    for (const [args, want] of table) assert.equal(needsRunConfirm(...args), want, JSON.stringify(args));
  });

  it('명령 나누기: 따옴표로 묶은 인자를 받고, 셸 기호·안 닫힌 따옴표·인자 속 따옴표는 거절한다', () => {
    assert.deepEqual(splitCommand('ctest --test-dir build -R "order calc"'), { argv: ['ctest', '--test-dir', 'build', '-R', 'order calc'] });
    assert.deepEqual(splitCommand("make  test ''"), { argv: ['make', 'test', ''] });
    for (const bad of ['make && rm -rf /', 'make | tee x', 'make; ls', 'make > out', 'echo $HOME', 'echo `id`', 'echo $(id)', 'echo %PATH%', 'a\nb', 'x ^& y']) {
      assert.ok('problem' in splitCommand(bad), bad);
    }
    assert.match((splitCommand('make "a') as { problem: string }).problem, /닫히지/);
    assert.match((splitCommand(`make "it's"`) as { problem: string }).problem, /따옴표/);
    assert.ok('problem' in splitCommand('   '));
  });

  it('허용 목록: 글자 그대로 견주고, 윈도는 대소문자와 .exe·.cmd·.bat을 가리지 않는다', () => {
    assert.ok(programAllowed('make', ['make'], false));
    assert.ok(!programAllowed('/usr/bin/make', ['make'], false));
    assert.ok(!programAllowed('./make', ['make'], false));
    assert.ok(!programAllowed('Make', ['make'], false));
    assert.ok(programAllowed('./gradlew', ['./gradlew'], false));
    assert.ok(programAllowed('MVN.cmd', ['mvn'], true));
    assert.ok(programAllowed('gradlew.bat', ['gradlew'], true));
    assert.ok(!programAllowed('mvnx', ['mvn'], true));
  });

  it('도구가 없다는 실패: 셸은 127(윈도 9009), 셸 없이는 ENOENT', () => {
    assert.ok(isMissingTool({ exitCode: 127 }, true, false));
    assert.ok(!isMissingTool({ exitCode: 127 }, false, false));
    assert.ok(isMissingTool({ exitCode: 9009 }, true, true));
    assert.ok(isMissingTool({ exitCode: null, spawnError: 'ENOENT' }, false, false));
    assert.ok(!isMissingTool({ exitCode: 1 }, true, false));
  });

  it('원격 설정 값 검사: 겹친 작업 이름도 거르고, 빠진 하위 키는 기본값으로 채운다', () => {
    const t = { name: 'test', command: 'mvn test' };
    assert.match(execValueProblem({ level: 'tasks', tasks: [t, { ...t }] }) ?? '', /겹침/);
    assert.equal(execValueProblem({ level: 'tasks', tasks: [t], extra: 1 }), undefined, '모르는 하위 키는 무시');
    const p = readExecPolicy({ level: 'tasks', tasks: [{ ...t, command: '  mvn test  ', requires: ['mvn', 'mvn'] }] });
    assert.deepEqual(p, { level: 'tasks', tasks: [{ name: 'test', description: '', command: 'mvn test', requires: ['mvn'] }], allow: [], timeoutSec: 300 });
    assert.deepEqual(readExecPolicy({ level: 'command', allow: ['make'], timeoutSec: 60, confirm: 'always' }), {
      level: 'command',
      tasks: [],
      allow: ['make'],
      timeoutSec: 60,
      confirm: 'always',
    });
  });

  it('원격 설정이 없으면 실행 권한은 꺼져 있다', async () => {
    const c = await resolveConfig({ llmUrl: 'http://127.0.0.1:9', model: 'm' }, undefined);
    assert.equal(c.exec.level, 'off');
    assert.deepEqual(EXEC_OFF.tasks, []);
  });
});

describe('실행 결과 추리기', () => {
  it('색 코드와 \\r로 덮어쓴 진행 줄을 정리한다', () => {
    assert.equal(cleanOutput('\u001b[31mFAIL\u001b[0m x\r\n10%\r50%\r100%\ndone'), 'FAIL x\n100%\ndone');
  });

  const surefire = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites>
<testsuite name="com.x.OrderTest" tests="4" failures="1" errors="1" skipped="1">
  <testcase name="adds" classname="com.x.OrderTest" time="0.01"/>
  <testcase name="total" classname="com.x.OrderTest" time="0.02">
    <failure message="expected:&lt;3&gt; but was:&lt;2&gt;" type="org.opentest4j.AssertionFailedError"><![CDATA[org.opentest4j.AssertionFailedError: expected:<3> but was:<2>
	at com.x.OrderTest.total(OrderTest.java:21)
	at java.base/java.lang.reflect.Method.invoke(Method.java:580)]]></failure>
  </testcase>
  <testcase name="io" classname="com.x.OrderTest"><error type="java.io.IOException">java.io.IOException: 디스크 없음
	at com.x.OrderTest.io(OrderTest.java:30)</error></testcase>
  <testcase name="later" classname="com.x.OrderTest"><skipped/></testcase>
</testsuite>
</testsuites>`;

  it('JUnit XML: testcase를 세고(testsuites로 감싸도 두 번 세지 않음) 실패 메시지와 스택 앞부분을 뽑는다', () => {
    const s = parseJUnit(surefire);
    assert.ok(s);
    assert.deepEqual([s.tests, s.failures, s.errors, s.skipped], [4, 1, 1, 1]);
    assert.equal(s.failed[0].name, 'com.x.OrderTest.total');
    assert.equal(s.failed[0].message, 'expected:<3> but was:<2>');
    assert.match(s.failed[0].detail, /OrderTest\.java:21/);
    assert.equal(s.failed[1].message, 'java.io.IOException: 디스크 없음', 'message가 없으면 본문 첫 줄');
    assert.equal(parseJUnit('<testsuite tests="0"></testsuite>'), undefined);
    const m = mergeJUnit([s, s]);
    assert.deepEqual([m?.files, m?.tests, m?.failed.length], [2, 8, 4]);
  });

  it('결과 글: 첫 줄은 JSON, 길면 앞을 조금·끝을 많이 남기고, max자를 넘지 않는다', () => {
    const output = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join('\n') + '\nTests failed: 3';
    const text = formatRunReport({ what: { task: 'test' }, status: 'failed', exitCode: 1, ms: 1200, output, notes: ['참고'] }, 3000);
    assert.ok(text.length <= 3000, String(text.length));
    assert.equal(text.split('\n')[0], '{"status":"failed","task":"test","exit_code":1,"ms":1200}');
    assert.match(text, /line 0\n/);
    assert.match(text, /Tests failed: 3$/);
    assert.match(text, /가운데 \d+자 생략/);
    assert.match(text, /참고/);
  });

  it('결과 글: 가운데 묻힌 실패 줄은 따로 모아 잃지 않는다. JUnit 요약이 있으면 그것을 먼저 보인다', () => {
    const lines = Array.from({ length: 3000 }, (_, i) => `ok ${i}`);
    lines[1500] = 'FAILED: order_calc_test (expected 3)';
    const text = formatRunReport({ what: { task: 'ctest' }, status: 'failed', exitCode: 8, ms: 5, output: lines.join('\n'), notes: [] }, 4000);
    assert.match(text, /실패·오류 줄:\nFAILED: order_calc_test/);
    const withJUnit = formatRunReport(
      { what: { task: 'test' }, status: 'failed', exitCode: 1, ms: 5, output: 'BUILD FAILURE', junit: parseJUnit(surefire), notes: [] },
      4000,
    );
    assert.match(withJUnit, /테스트 4개: 실패 1, 오류 1, 건너뜀 1 \(JUnit 결과 파일 1개\)\n실패한 테스트:\n- com\.x\.OrderTest\.total: expected:<3> but was:<2>/);
    assert.equal(keepEnds('short', 100), 'short');
  });
});

describe('프로세스 실행', { skip: !POSIX && 'POSIX 셸 시험' }, () => {
  let dir = '';
  before(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'exec-test-')));
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const spec = (command: string, extra: Partial<ProcessSpec> = {}): ProcessSpec => ({ command, shell: true, cwd: dir, timeoutMs: 10000, env: childEnv(), ...extra });
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it('종료 코드와 출력(표준 출력·오류)을 모은다', async () => {
    const ok = await runProcess(spec(`${node} -e "console.log('out'); console.error('err')"`), signal);
    assert.equal(ok.exitCode, 0);
    assert.match(ok.output, /out/);
    assert.match(ok.output, /err/);
    const bad = await runProcess(spec(`${node} -e "process.exit(3)"`), signal);
    assert.deepEqual([bad.exitCode, bad.timedOut, bad.aborted], [3, false, false]);
  });

  it('도구가 없으면 셸은 127로 끝나고, 셸 없이는 ENOENT', async () => {
    const r = await runProcess(spec('no-such-tool-xyz --version'), signal);
    assert.ok(isMissingTool(r, true, false), JSON.stringify(r));
    const r2 = await runProcess(spec('/no/such/tool', { shell: false }), signal);
    assert.equal(r2.spawnError, 'ENOENT');
  });

  it('자식 프로세스에는 확장의 토큰 관련 환경 변수를 넘기지 않는다', async () => {
    const env = childEnv({ ...process.env, CODE_AGENT_TOKEN: 'secret-xyz', ELECTRON_RUN_AS_NODE: '1', KEEP_ME: 'yes' });
    assert.equal(env.CODE_AGENT_TOKEN, undefined);
    assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
    const r = await runProcess(spec(`${node} -e "console.log(process.env.CODE_AGENT_TOKEN || 'none', process.env.KEEP_ME)"`, { env }), signal);
    assert.match(r.output, /none yes/);
  });

  it('시간 한도를 넘으면 손자 프로세스까지 끈다', async () => {
    const pidFile = path.join(dir, 'grandchild.pid');
    const script = `const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); setInterval(() => {}, 1000);`;
    const r = await runProcess(spec(`${node} -e ${JSON.stringify(script)}`, { timeoutMs: 800 }), signal);
    assert.equal(r.timedOut, true);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    await new Promise((res) => setTimeout(res, 300));
    assert.equal(alive(pid), false, '손자 프로세스가 남아 있음');
  });

  it('멈추면(signal) 끄고, 끝난 뒤 남은 백그라운드 프로세스도 끈다', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const r = await runProcess(spec(`${node} -e "setInterval(() => {}, 1000)"`), ac.signal);
    assert.equal(r.aborted, true);

    const pidFile = path.join(dir, 'bg.pid');
    const script = `const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); c.unref(); require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));`;
    const left = await runProcess(spec(`${node} -e ${JSON.stringify(script)}`), signal);
    assert.equal(left.exitCode, 0);
    assert.equal(left.leftover, true);
    await new Promise((res) => setTimeout(res, 300));
    assert.equal(alive(Number(fs.readFileSync(pidFile, 'utf8'))), false, '남은 프로세스를 꺼야 함');
  });

  it('도구 찾기: PATH와 작업 폴더 기준 경로. 실행 권한이 없는 파일은 찾지 않는다', () => {
    assert.ok(findProgram('sh', dir));
    assert.equal(findProgram('no-such-tool-xyz', dir), undefined);
    fs.writeFileSync(path.join(dir, 'gradlew'), '#!/bin/sh\necho hi\n');
    assert.equal(findProgram('./gradlew', dir), undefined);
    fs.chmodSync(path.join(dir, 'gradlew'), 0o755);
    assert.equal(findProgram('./gradlew', dir), path.join(dir, 'gradlew'));
    assert.deepEqual(commandSpec('/bin/echo', ['a b'], { cwd: dir, timeoutMs: 1, env: {} }), {
      cwd: dir,
      timeoutMs: 1,
      env: {},
      command: '/bin/echo',
      args: ['a b'],
      shell: false,
    });
  });

  it('JUnit 결과 파일: 실행 뒤에 쓰인 surefire·test-results만, 막힌 경로는 빼고 읽는다', async () => {
    const at = (rel: string, text = '<testsuite><testcase name="a"/></testsuite>', old = false) => {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, text);
      if (old) fs.utimesSync(abs, new Date(2000, 0, 1), new Date(2000, 0, 1));
    };
    at('mod/target/surefire-reports/TEST-a.xml');
    at('build/test-results/test/TEST-b.xml');
    at('mod/target/surefire-reports/TEST-old.xml', undefined, true);
    at('mod/target/other/TEST-c.xml');
    at('secret/target/surefire-reports/TEST-s.xml');
    at('node_modules/x/target/surefire-reports/TEST-n.xml');
    const guard = new PathGuard(dir, ['secret/**']);
    const found = await readJUnitReports(dir, guard, Date.now() - 1000);
    assert.equal(found.length, 2);
  });
});

describe('run_task 툴', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'run-tool-')));
  const guard = new PathGuard(root, []);
  after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ok: ProcessResult = { exitCode: 0, timedOut: false, aborted: false, leftover: false, output: 'BUILD SUCCESS', ms: 10 };

  function setup(
    exec: ExecPolicy,
    opts: {
      mode?: EditMode;
      answers?: RunAnswer[];
      changes?: ChangeView[];
      /** 저장에 실패할 파일 */
      saveFails?: string[];
      /** 확인을 기다리는 동안 일어날 일 */
      onAsk?: (views: ChangeView[]) => void;
      result?: Partial<ProcessResult>;
      find?: (n: string) => string | undefined;
    } = {},
  ) {
    const asked: RunRequest[] = [];
    const ran: ProcessSpec[] = [];
    const notices: string[] = [];
    const saves: string[] = [];
    const answers = [...(opts.answers ?? [])];
    const views = (opts.changes ?? []).map((c) => ({ ...c }));
    const ctx: RunToolContext = {
      root,
      guard,
      exec,
      changes: {
        list: () => views,
        saveApplied: async (rel) => {
          saves.push(rel);
          if (opts.saveFails?.includes(rel)) return false;
          const v = views.find((c) => c.rel === rel);
          if (v) v.saved = true;
          return true;
        },
      },
      confirm: {
        ask: async (req) => {
          asked.push(req);
          opts.onAsk?.(views);
          return answers.shift() ?? 'skip';
        },
      },
      mode: () => opts.mode ?? 'review',
      maxChars: 5000,
      notify: (t) => notices.push(t),
      runner: async (s) => {
        ran.push(s);
        return { ...ok, ...opts.result };
      },
      find: opts.find ?? ((n) => `/usr/bin/${n}`),
    };
    const tool = createRunTool(ctx) as Tool;
    return { tool, asked, ran, notices, saves };
  }
  const tasks = (extra: Partial<ExecPolicy> = {}): ExecPolicy => ({
    level: 'tasks',
    tasks: [{ name: 'test', description: '단위 테스트', command: 'mvn -q test', requires: ['mvn'] }],
    allow: [],
    timeoutSec: 300,
    ...extra,
  });

  it('꺼져 있거나 보여 줄 작업이 없으면 툴을 만들지 않는다', () => {
    assert.equal(setup({ ...EXEC_OFF, tasks: [], allow: [] }).tool, undefined);
    assert.equal(setup(tasks({ tasks: [] })).tool, undefined);
    assert.equal(setup({ ...tasks(), level: 'command', allow: [] }).tool, undefined);
  });

  it('도구가 없는 작업·프로그램은 빼고 알릴 목록을 돌려준다', () => {
    const exec = tasks({
      tasks: [
        { name: 'test', description: '', command: 'mvn test', requires: ['mvn'] },
        { name: 'c', description: '', command: 'make test', requires: ['make', 'cc'] },
      ],
    });
    const r = availableExec(exec, (n) => (n === 'mvn' || n === 'make' ? n : undefined));
    assert.deepEqual(r.exec.tasks.map((t) => t.name), ['test']);
    assert.deepEqual(r.missing, [{ what: '작업 c', tools: ['cc'] }]);
    const c = availableExec({ ...exec, level: 'command', allow: ['make', 'ctest'] }, (n) => (n === 'make' ? n : undefined));
    assert.deepEqual([c.exec.allow, c.missing], [['make'], [{ what: '명령 실행', tools: ['ctest'] }]]);
  });

  it('정한 작업: 이름으로 고르고, 검토 모드면 묻지 않고 돌린다. 결과 첫 줄은 JSON', async () => {
    const { tool, asked, ran } = setup(tasks());
    assert.equal(tool.name, RUN_TOOL);
    assert.deepEqual((tool.parameters as { properties: { name: { enum: string[] } } }).properties.name.enum, ['test']);
    assert.match(tool.description, /- test: 단위 테스트/);
    const out = (await tool.run({ name: 'test' }, signal)) as string;
    assert.equal(asked.length, 0);
    assert.deepEqual([ran[0].command, ran[0].shell, ran[0].cwd, ran[0].timeoutMs], ['mvn -q test', true, root, 300000]);
    assert.match(out, /^\{"status":"passed","task":"test","exit_code":0,"ms":10\}/);
    await assert.rejects(tool.run({ name: 'deploy' }, signal), /없는 작업입니다: deploy/);
  });

  it('자동 모드는 묻지 않고 돌린다', async () => {
    const auto = setup(tasks(), { mode: 'auto' });
    assert.match((await auto.tool.run({ name: 'test' }, signal)) as string, /"status":"passed"/);
    assert.deepEqual([auto.asked.length, auto.ran.length], [0, 1]);
  });

  it('confirm always면 자동 모드라도 묻고, 건너뛰거나 답이 없으면 돌리지 않는다', async () => {
    const always = setup(tasks({ confirm: 'always' }), { mode: 'auto', answers: ['skip', 'timeout', 'run'] });
    assert.match((await always.tool.run({ name: 'test' }, signal)) as string, /"status":"not_run","reason":"declined"/);
    assert.match((await always.tool.run({ name: 'test' }, signal)) as string, /"reason":"no_answer"/);
    assert.match((await always.tool.run({ name: 'test' }, signal)) as string, /"status":"passed"/);
    assert.equal(always.ran.length, 1);
    assert.deepEqual([always.asked[0].title, always.asked[0].command], ['작업 test', 'mvn -q test']);
    assert.match(always.asked[0].reason, /조직 정책/);
    const suggest = setup(tasks({ confirm: 'always' }), { mode: 'suggest', answers: ['run'] });
    await suggest.tool.run({ name: 'test' }, signal);
    assert.match(suggest.asked[0].reason, /조직 정책/);
  });

  it('모델이 고치고 저장하지 않은 파일이 있으면 검토 모드라도 \'저장하고 실행\'으로 묻고, 실행이면 카드의 파일만 저장하고 돌린다', async () => {
    const unsaved: ChangeView = { rel: 'src/A.java', status: 'applied', isNew: false, kind: 'edit', saved: false };
    const devDirty: ChangeView = { rel: 'src/Old.java', status: 'applied', isNew: false, kind: 'edit', discarded: true };
    const run = setup(tasks(), { mode: 'review', changes: [unsaved, devDirty], answers: ['run'] });
    const out = (await run.tool.run({ name: 'test' }, signal)) as string;
    assert.deepEqual(run.asked.map((a) => a.save), [['src/A.java']], '버려진 수정은 저장 목록에 넣지 않음');
    assert.match(run.asked[0].reason, /저장하지 않은 파일이 있습니다/);
    assert.deepEqual(run.saves, ['src/A.java']);
    assert.equal(run.ran.length, 1);
    assert.match(out, /"status":"passed"/);

    const skip = setup(tasks(), { mode: 'review', changes: [unsaved], answers: ['skip'] });
    assert.match((await skip.tool.run({ name: 'test' }, signal)) as string, /"reason":"declined"/);
    assert.equal(skip.saves.length + skip.ran.length, 0, '건너뛰면 저장도 실행도 하지 않음');
  });

  it('저장하지 못했거나, 기다리는 동안 다른 파일이 저장 전 상태가 되면 돌리지 않는다', async () => {
    const unsaved: ChangeView = { rel: 'src/A.java', status: 'applied', isNew: false, kind: 'edit', saved: false };
    const fail = setup(tasks(), { changes: [unsaved], answers: ['run'], saveFails: ['src/A.java'] });
    await assert.rejects(fail.tool.run({ name: 'test' }, signal), /저장하지 못해 돌리지 않았습니다: src\/A\.java/);
    assert.equal(fail.ran.length, 0);

    const savedB: ChangeView = { rel: 'src/B.java', status: 'applied', isNew: false, kind: 'edit', saved: true };
    const late = setup(tasks({ confirm: 'always' }), {
      mode: 'auto',
      changes: [savedB],
      answers: ['run'],
      onAsk: (views) => {
        views[0].saved = false;
      },
    });
    await assert.rejects(late.tool.run({ name: 'test' }, signal), /저장하지 않은 파일이 있어 돌리지 않았습니다: src\/B\.java/);
    assert.deepEqual(late.asked.map((a) => a.save), [undefined], '물을 때는 저장할 파일이 없었음');
    assert.equal(late.saves.length + late.ran.length, 0, '카드에 보이지 않은 파일은 저장하지 않음');
  });

  it('적용하지 않은 제안은 이번 실행에 들어가지 않았다고 알린다', async () => {
    const unsaved: ChangeView = { rel: 'src/A.java', status: 'applied', isNew: false, kind: 'edit', saved: false };
    const pending: ChangeView = { rel: 'src/B.java', status: 'pending', isNew: false, kind: 'edit', suggested: true };
    const saved: ChangeView = { ...unsaved, saved: true };
    const out = (await setup(tasks(), { changes: [saved, pending] }).tool.run({ name: 'test' }, signal)) as string;
    assert.match(out, /적용하지 않은 제안 1개\(src\/B\.java\)는 디스크에 없어/);
  });

  it('실패·시간 초과·남은 프로세스를 상태와 안내로 돌려준다', async () => {
    const fail = (await setup(tasks(), { result: { exitCode: 1, output: 'Tests run: 3, Failures: 1' } }).tool.run({ name: 'test' }, signal)) as string;
    assert.match(fail, /^\{"status":"failed"[^\n]*"exit_code":1/);
    assert.match(fail, /Tests run: 3, Failures: 1/);
    const slow = (await setup(tasks({ timeoutSec: 5 }), { result: { exitCode: null, timedOut: true } }).tool.run({ name: 'test' }, signal)) as string;
    assert.match(slow, /"status":"timeout"/);
    assert.match(slow, /시간 한도\(5초\)를 넘어/);
    const left = (await setup(tasks(), { result: { leftover: true } }).tool.run({ name: 'test' }, signal)) as string;
    assert.match(left, /서버를 띄워 둔 채 두는 작업은 받지 않습니다/);
  });

  it('도구가 없다는 실패는 개발자에게 알리고, 같은 작업은 다시 돌리지 않는다', async () => {
    const { tool, ran, notices } = setup(tasks(), { result: { exitCode: POSIX ? 127 : 9009 } });
    await assert.rejects(tool.run({ name: 'test' }, signal), /도구를 찾지 못해 돌리지 못했습니다: test/);
    await assert.rejects(tool.run({ name: 'test' }, signal), /앞에서 도구를 찾지 못한 실행입니다/);
    assert.equal(ran.length, 1);
    assert.equal(notices.length, 1);
  });

  it('명령 단계: 허용한 프로그램만, 셸 기호 없이, 제안만·검토 모드면 매번 묻는다. 작업 폴더는 워크스페이스 안만', async () => {
    const exec: ExecPolicy = { level: 'command', tasks: [], allow: ['make', 'ctest'], timeoutSec: 60 };
    const { tool, asked, ran } = setup(exec, { mode: 'suggest', answers: ['run'] });
    assert.match(tool.description, /부를 수 있는 프로그램: make, ctest/);
    await assert.rejects(tool.run({ command: 'rm -rf build' }, signal), /허용하지 않은 프로그램입니다: rm/);
    await assert.rejects(tool.run({ command: 'make test && rm -rf /' }, signal), /셸 기호/);
    await assert.rejects(tool.run({ command: 'make', cwd: '../..' }, signal));
    const out = (await tool.run({ command: 'ctest -R "order calc"' }, signal)) as string;
    assert.equal(asked.length, 1);
    assert.match(asked[0].reason, /모델이 쓴 명령/);
    assert.equal(asked[0].command, 'ctest -R "order calc"');
    assert.deepEqual([ran[0].command, ran[0].args, ran[0].shell, ran[0].timeoutMs], ['/usr/bin/ctest', ['-R', 'order calc'], false, 60000]);
    assert.match(out, /^\{"status":"passed","command":"ctest -R order calc"/);
    const missing = setup(exec, { mode: 'review', answers: ['run'], find: () => undefined });
    await assert.rejects(missing.tool.run({ command: 'make' }, signal), /도구를 찾지 못해/);
    assert.equal(missing.asked.length, 0, '도구가 없으면 묻지 않는다');
    const auto = setup(exec, { mode: 'auto' });
    assert.match((await auto.tool.run({ command: 'make test' }, signal)) as string, /"status":"passed"/);
    assert.deepEqual([auto.asked.length, auto.ran.length], [0, 1], '자동 모드는 모델이 쓴 명령도 묻지 않는다');
    await assert.rejects(auto.tool.run({ command: 'rm -rf build' }, signal), /허용하지 않은 프로그램입니다: rm/, '허용 목록과 셸 기호 검사는 그대로');
  });

  it('시험 실행 MCP 툴: run_task와 같은 기준으로 묻고, 건너뛰면 서버를 부르지 않는다', async () => {
    let calls = 0;
    const mcp: Tool = { name: 'run_remote_test', description: '', parameters: {}, run: async () => `called ${++calls}` };
    const asked: RunRequest[] = [];
    let mode: EditMode = 'review';
    const answers: RunAnswer[] = ['skip', 'run'];
    const wrap = (policy: ExecPolicy['confirm']) =>
      withRunConfirm(mcp, '원격 테스트', { confirm: { ask: async (r) => (asked.push(r), answers.shift() ?? 'skip') }, mode: () => mode, policy });
    const plain = wrap(undefined);
    assert.equal(await plain.run({ suite: 'order' }, signal), 'called 1');
    mode = 'auto';
    assert.equal(await plain.run({ suite: 'order' }, signal), 'called 2');
    assert.equal(asked.length, 0, '검토·자동 모드는 묻지 않는다');
    const always = wrap('always');
    assert.match((await always.run({ suite: 'order' }, signal)) as string, /declined/);
    assert.equal(await always.run({ suite: 'order' }, signal), 'called 3');
    assert.deepEqual([asked.length, asked[0].title, asked[0].command], [2, '원격 테스트', '{"suite":"order"}']);
  });
});
