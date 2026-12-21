// 업무 프로필: 원격 설정 값 검사, 쓸 프로필 고르기, 스킬·실행 작업 좁히기, 시스템 프롬프트, 호스트의 기억(ProfileView).
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { buildSystemPrompt, PROJECT_FIRST } from '../src/core/harness';
import { MessageRouter } from '../src/core/messageRouter';
import { filterByProfile, keptProfile, pickProfile, PROFILE_INSTRUCTIONS_MAX, profilesProblem, readProfiles, type Profile } from '../src/core/profiles';
import { SessionStore, type SessionRecord } from '../src/core/sessions';
import { buildSubagentPrompt } from '../src/core/subagent';
import type { PanelPort } from '../src/host/chat/panelPort';
import { ProfileView } from '../src/host/chat/profileView';
import { newConversation, restoredConversation, type Conversation } from '../src/host/chat/state';

const backend = { name: 'backend', title: '서버 개발', instructions: '서비스에 업무 규칙을 둔다.', skills: ['java-review'], tasks: ['test'], default: true as const };
const batch = { name: 'batch', title: '배치 개발', description: '대량 처리', instructions: '다시 돌려도 결과가 같게 짠다.' };

describe('업무 프로필: 원격 설정 값', () => {
  it('맞는 목록은 받아들이고, 글을 다듬고 이름 목록의 중복을 뺀다', () => {
    assert.equal(profilesProblem([backend, batch]), undefined);
    assert.equal(profilesProblem([]), undefined);
    const [p] = readProfiles([{ ...batch, title: ' 배치 ', instructions: `  규칙\n`, skills: ['a', 'a', 'b'] }]);
    assert.deepEqual(p, { name: 'batch', title: '배치', description: '대량 처리', instructions: '규칙', skills: ['a', 'b'] });
    const long = readProfiles([{ ...batch, instructions: 'x'.repeat(PROFILE_INSTRUCTIONS_MAX + 10) }]);
    assert.equal(long[0].instructions.length, PROFILE_INSTRUCTIONS_MAX);
  });

  it('틀린 값은 무엇이 틀렸는지 말한다(이름 규칙·겹침·모르는 키·빈 지침·기본 둘)', () => {
    const cases: Array<[unknown, RegExp]> = [
      [{ ...batch }, /목록이어야/],
      [[null], /객체여야/],
      [[{ ...batch, name: '배치' }], /name은/],
      [[{ ...batch, name: '-x' }], /name은/],
      [[batch, { ...batch }], /겹침/],
      [[{ ...batch, title: '  ' }], /title/],
      [[{ ...batch, instructions: '' }], /instructions/],
      [[{ ...batch, skill: ['a'] }], /모르는 키 skill/],
      [[{ ...batch, tasks: 'test' }], /tasks는/],
      [[{ ...batch, skills: ['a', ''] }], /skills는/],
      [[{ ...batch, default: false }], /default는 true만/],
      [[backend, { ...batch, default: true }], /하나만/],
      [[{ ...batch, description: 3 }], /description/],
    ];
    for (const [v, re] of cases) assert.match(profilesProblem(v) ?? '', re, JSON.stringify(v));
    assert.deepEqual(readProfiles([batch, batch]), [], '틀린 값은 읽지 않는다');
  });
});

describe('업무 프로필: 고르기와 좁히기', () => {
  const list = readProfiles([backend, batch]);

  it('고른 것 → 기본 프로필 → 하나뿐인 것 차례로 쓰고, 둘 이상인데 고르지 않았으면 쓰지 않는다', () => {
    assert.deepEqual(pickProfile(list, 'batch').profile?.name, 'batch');
    assert.equal(pickProfile(list, 'batch').why, 'chosen');
    assert.deepEqual(pickProfile(list, undefined), { profile: list[0], why: 'default' });
    assert.deepEqual(pickProfile(list, 'gone'), { profile: list[0], why: 'default' }, '고른 것이 목록에서 빠졌으면 기본');
    assert.deepEqual(pickProfile(list, ''), { why: 'none' }, "'' = 프로필 없음을 고름");
    const noDefault = readProfiles([batch, { name: 'web', title: '화면 개발', instructions: '화면 규칙' }]);
    assert.deepEqual(pickProfile(noDefault, undefined), { why: 'unchosen' });
    assert.deepEqual(pickProfile([list[1]], undefined), { profile: list[1], why: 'only' });
    assert.deepEqual(pickProfile([], 'batch'), { why: 'none' });
  });

  it('다시 연 대화는 그 대화가 시작할 때 쓴 프로필을 쓴다. 모르거나 목록에서 빠졌으면 새 대화처럼 고른다', () => {
    assert.equal(keptProfile(list, undefined), undefined, '새 대화·이 기능 전 저장본');
    assert.deepEqual(keptProfile(list, ''), {}, '프로필 없이 시작한 대화');
    assert.deepEqual(keptProfile(list, 'batch'), { profile: list[1] });
    assert.equal(keptProfile(list, 'gone'), undefined);
  });

  it('대화 저장본에 프로필 이름을 남기고, 다시 열면 읽는다(이 기능 전 저장본은 모름)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-rec-'));
    try {
      const store = new SessionStore(dir);
      const rec = (id: string, extra: Partial<SessionRecord>): SessionRecord => ({
        version: 1, id, title: 't', createdAt: 1, updatedAt: 2, turns: 1,
        history: [{ role: 'user', content: 'q' }], summarized: false, transcript: [], ...extra,
      });
      store.save(rec('code-agent-a', { profile: 'batch' }));
      store.save(rec('code-agent-b', { profile: '' }));
      store.save(rec('code-agent-c', {}));
      const profileOf = (id: string) => restoredConversation(store.load(id)!).profile;
      assert.deepEqual([profileOf('code-agent-a'), profileOf('code-agent-b'), profileOf('code-agent-c')], ['batch', '', undefined]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('프로필이 정한 이름만 남기고, 없는 이름은 따로 알려 준다. 이름 목록이 없으면 모두', () => {
    const items = [{ name: 'test' }, { name: 'batch_test' }];
    assert.deepEqual(filterByProfile(items, ['batch_test', 'nope']), { kept: [{ name: 'batch_test' }], missing: ['nope'] });
    assert.deepEqual(filterByProfile(items, undefined).kept, items);
    assert.deepEqual(filterByProfile(items, []).kept, []);
  });
});

describe('업무 프로필: 시스템 프롬프트', () => {
  const profile = { title: '배치 개발', instructions: '다시 돌려도 결과가 같게 짠다.' };

  it('하네스 → 작업 폴더 → 업무 프로필 → AGENTS.md 순서이고, 둘 다 있으면 저장소 지침을 따르게 한다', () => {
    const sys = buildSystemPrompt({ workspaceName: 'w', harness: '하네스', profile, agentsMd: '저장소 규칙', skills: [{ name: 's', description: 'd' }] });
    const at = (t: string) => sys.indexOf(t);
    assert.ok(at('하네스') < at('작업 폴더: w') && at('작업 폴더: w') < at('## 업무 프로필: 배치 개발'));
    assert.ok(at('다시 돌려도') < at('## 프로젝트 지침 (AGENTS.md)') && at(PROJECT_FIRST) < at('저장소 규칙'));
    assert.ok(at('저장소 규칙') < at('스킬'), '스킬 목록은 그 뒤');
    assert.ok(!buildSystemPrompt({ workspaceName: 'w', agentsMd: '저장소 규칙' }).includes(PROJECT_FIRST), '프로필이 없으면 붙이지 않는다');
    assert.ok(!buildSystemPrompt({ workspaceName: 'w', profile }).includes('AGENTS.md'));
  });

  it('하위 에이전트도 같은 업무 프로필과 AGENTS.md를 받는다', () => {
    const sub = buildSubagentPrompt('w', '저장소 규칙', profile);
    assert.ok(sub.includes('## 업무 프로필: 배치 개발') && sub.includes(PROJECT_FIRST) && sub.includes('저장소 규칙'));
    assert.ok(!buildSubagentPrompt('w').includes('업무 프로필'));
  });
});

describe('업무 프로필: 호스트(ProfileView)', () => {
  function setup(dir: string | undefined, fetched: Profile[] | undefined = undefined) {
    const posted: Array<Record<string, unknown>> = [];
    const notices: string[] = [];
    const port = { post: (m: Record<string, unknown>) => posted.push(m), notice: (t: string) => notices.push(t) } as unknown as PanelPort;
    const log = { info() {}, warn() {}, error() {}, show() {} };
    let fetches = 0;
    // 화면의 대화. 새 대화를 열면 호스트처럼 대화를 바꾸고 칩을 다시 보낸다.
    let convo: Conversation = newConversation();
    let busy = false;
    let newChats = 0;
    const chat = {
      convo: () => convo,
      busy: () => busy,
      newChat: () => {
        newChats++;
        convo = newConversation();
        view.post();
      },
    };
    const view = new ProfileView(port, log as never, dir, chat, async () => {
      fetches++;
      return fetched;
    });
    const router = new MessageRouter();
    view.register(router);
    return {
      view,
      router,
      posted,
      notices,
      last: () => posted.filter((m) => m.type === 'profiles').at(-1),
      convo: () => convo,
      /** 질문한다(세션을 만들며 이 대화의 프로필을 적어 둔다) */
      ask: (profile: string) => {
        convo.turns++;
        convo.profile = profile;
        view.post();
      },
      /** 저장해 둔 대화를 다시 연다(profile이 없으면 프로필을 적지 않은 예전 기록) */
      reopen: (profile?: string) => {
        convo = { ...newConversation(), turns: 2, ...(profile !== undefined ? { profile } : {}) };
        view.post();
      },
      setBusy: (b: boolean) => (busy = b),
      newChats: () => newChats,
      fetches: () => fetches,
    };
  }
  const list = readProfiles([batch, { name: 'web', title: '화면 개발', instructions: '화면 규칙' }]);

  it('고른 것을 워크스페이스마다 파일로 기억한다. 빈 대화면 그 대화에 쓰고, 질문한 대화면 그 프로필로 새 대화를 연다. 목록 밖 이름은 무시', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-'));
    try {
      const a = setup(dir);
      assert.equal(a.view.pick(list), undefined, '둘 이상인데 고르지 않았으면 프로필 없이');
      assert.match(a.notices.join(), /업무 프로필을 고르지 않아/);
      a.view.pick(list);
      assert.equal(a.notices.length, 1, '고르라는 알림은 한 번만');
      assert.deepEqual(a.last(), { type: 'profiles', profiles: list.map(({ name, title, description }) => ({ name, title, ...(description ? { description } : {}) })), current: '', why: 'unchosen', started: false });
      assert.ok(!JSON.stringify(a.last()).includes('다시 돌려도'), '지침은 패널에 보내지 않는다');

      await a.router.dispatch({ type: 'setProfile', name: 'nope' });
      assert.equal(a.last()?.current, '');
      // 질문 전의 빈 대화: 그 대화에 쓴다(새 대화를 열지 않음).
      const empty = a.convo();
      await a.router.dispatch({ type: 'setProfile', name: 'batch' });
      assert.deepEqual([a.last()?.current, a.last()?.why, a.newChats()], ['batch', 'chosen', 0]);
      assert.equal(a.convo(), empty);
      // 질문한 대화: 칩은 그 대화의 프로필. 같은 것을 고르면 그대로, 답변 중에는 바꾸지 않는다.
      a.ask('batch');
      assert.deepEqual([a.last()?.current, a.last()?.why, a.last()?.started], ['batch', 'kept', true]);
      await a.router.dispatch({ type: 'setProfile', name: 'batch' });
      assert.equal(a.newChats(), 0, '같은 프로필이면 새 대화를 열지 않는다');
      a.setBusy(true);
      await a.router.dispatch({ type: 'setProfile', name: 'web' });
      assert.deepEqual([a.newChats(), a.last()?.current], [0, 'batch'], '답변 중에는 바꾸지 않고 칩을 되돌린다');
      a.setBusy(false);
      // 다른 프로필을 고르면 그 프로필로 새 대화를 연다.
      await a.router.dispatch({ type: 'setProfile', name: 'web' });
      assert.equal(a.newChats(), 1);
      assert.notEqual(a.convo(), empty);
      assert.deepEqual([a.last()?.current, a.last()?.why, a.last()?.started], ['web', 'chosen', false]);
      assert.equal(a.notices.length, 1, '바꿨다는 알림은 따로 없다(새 대화가 열린다)');

      // 다시 열어도(새 호스트) 기억한다. 목록을 받은 적이 있으니 미리 받지 않는다.
      const b = setup(dir);
      b.view.ready();
      assert.deepEqual([b.last()?.current, b.last()?.why], ['web', 'chosen']);
      assert.equal(b.fetches(), 0);
      assert.equal(b.view.pick(list)?.name, 'web');
      await b.router.dispatch({ type: 'setProfile', name: '' });
      assert.deepEqual([b.last()?.current, b.last()?.why], ['', 'none']);
      assert.equal(setup(dir).view.pick(list), undefined, '프로필 없음도 기억한다');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('목록을 받은 적이 없으면 패널을 열 때 미리 받아 보여 주고, 못 받으면 다음에 다시 받는다', async () => {
    const none = setup(undefined, undefined);
    none.view.ready();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(none.last()?.profiles, []);
    none.view.ready();
    await new Promise((r) => setImmediate(r));
    assert.equal(none.fetches(), 2, '못 받았으면 다음 기회에 다시');

    const got = setup(undefined, list);
    got.view.ready();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(got.last()?.profiles, list.map(({ name, title, description }) => ({ name, title, ...(description ? { description } : {}) })));
    got.view.ready();
    assert.equal(got.fetches(), 1, '받은 뒤에는 대화를 시작할 때 받은 것으로 바꾼다');
  });

  it('다시 연 대화는 그 대화의 프로필로 이어 가고 칩도 그 프로필을 보인다. 그 프로필이 빠졌으면 지금 고른 것으로 이어 가고 알린다', async () => {
    const a = setup(undefined);
    a.view.pick(list);
    await a.router.dispatch({ type: 'setProfile', name: 'web' });
    const before = a.notices.length;
    a.reopen('batch');
    assert.deepEqual([a.last()?.current, a.last()?.why, a.last()?.started], ['batch', 'kept', true], '칩은 다시 연 대화의 프로필');
    assert.equal(a.view.pick(list, 'batch')?.name, 'batch');
    assert.equal(a.notices.length, before, '칩에 보이니 따로 알리지 않는다');
    a.reopen('');
    assert.deepEqual([a.last()?.current, a.last()?.why], ['', 'kept']);
    assert.equal(a.view.pick(list, ''), undefined, '프로필 없이 시작한 대화는 프로필 없이');
    a.reopen('gone');
    assert.deepEqual([a.last()?.current, a.last()?.why], ['web', 'chosen'], '빠진 프로필이면 칩은 지금 고른 것');
    assert.equal(a.view.pick(list, 'gone')?.name, 'web');
    assert.match(a.notices.at(-1) ?? '', /이 대화를 시작할 때 쓴 업무 프로필\(gone\)을 서버가 더 주지 않아, 지금 고른 프로필\(화면 개발\)로 이어 갑니다/);
    a.reopen();
    assert.deepEqual([a.last()?.current, a.last()?.why], ['web', 'chosen'], '프로필을 적지 않은 예전 대화는 지금 고른 것');
    // 다시 연 대화에서 다른 프로필을 고르면 새 대화
    a.reopen('batch');
    await a.router.dispatch({ type: 'setProfile', name: 'web' });
    assert.deepEqual([a.newChats(), a.last()?.current, a.last()?.started], [1, 'web', false]);
  });

  it('원격 설정 주소나 토큰이 바뀌면 예전 목록을 버리고 다시 받는다. 바뀌기 전에 보낸 요청의 답은 버린다', async () => {
    const answers: Array<(v: Profile[] | undefined) => void> = [];
    const posted: Array<Record<string, unknown>> = [];
    const port = { post: (m: Record<string, unknown>) => posted.push(m), notice() {} } as unknown as PanelPort;
    const log = { info() {}, warn() {}, error() {}, show() {} };
    const convo = newConversation();
    const chat = { convo: () => convo, busy: () => false, newChat() {} };
    const view = new ProfileView(port, log as never, undefined, chat, () => new Promise((r) => answers.push(r)));
    const shown = () => (posted.filter((m) => m.type === 'profiles').at(-1)?.profiles as Profile[]).map((p) => p.name);
    const tick = () => new Promise((r) => setImmediate(r));

    view.ready();
    view.ready();
    assert.equal(answers.length, 1, '받는 중이면 다시 보내지 않는다');
    view.sourceChanged();
    assert.equal(answers.length, 2, '받는 곳이 바뀌면 새로 보낸다');
    answers[0](list);
    await tick();
    assert.deepEqual(shown(), [], '바뀌기 전 서버의 늦은 답은 버린다');
    answers[1]([list[0]]);
    await tick();
    assert.deepEqual(shown(), ['batch']);

    view.sourceChanged();
    assert.deepEqual(shown(), [], '예전 목록은 바로 숨긴다');
    answers[2](list);
    await tick();
    assert.deepEqual(shown(), ['batch', 'web']);
  });
});
