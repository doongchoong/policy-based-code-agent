import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Agent, pickTools, toolAllowed } from '../src/core/agent';
import { BASE_HARNESS } from '../src/core/harness';
import { attachmentsNote, composeQuestion, formatAttachments, makeAttachment } from '../src/core/attachments';
import { atLeast, formatProblems, type Problem } from '../src/core/problems';
import { formatTodos, parseTodos, todoTool, TODO_MAX_ITEMS, type TodoItem } from '../src/core/todos';
import { TRIMMED_MARK, trimOldToolResults } from '../src/core/trim';
import type { ChatMessage } from '../src/core/types';

describe('할 수 있는 일(allowedTools)과 툴 끄기(disabledTools)', () => {
  const tools = ['read_file', 'delete_file', 'rename_file', 'io_find'].map((name) => ({ name }));

  it('허용 목록이 없으면 끈 툴만 빼고, 뺀 이름을 알려 준다', () => {
    const r = pickTools(tools, { disabled: ['delete_file', 'rename_file', 'nope'] });
    assert.deepEqual(r.tools.map((t) => t.name), ['read_file', 'io_find']);
    assert.deepEqual(r.dropped, ['delete_file', 'rename_file']);
  });

  it('허용 목록이 있으면 목록에 있는 것만 주고, 그중에서도 끈 툴은 뺀다. 빈 목록이면 툴 없음', () => {
    const r = pickTools(tools, { allowed: ['read_file', 'io_find', 'delete_file'], disabled: ['delete_file'] });
    assert.deepEqual(r.tools.map((t) => t.name), ['read_file', 'io_find']);
    assert.deepEqual(pickTools(tools, { allowed: [], disabled: [] }).tools, []);
    assert.equal(toolAllowed('load_skill', { allowed: ['read_file'], disabled: [] }), false);
    assert.equal(toolAllowed('load_skill', { disabled: [] }), true);
  });

  it('내장 하네스는 끌 수 있는 툴을 언급하지 않는다(끄면 모델이 그 기능을 모르도록)', () => {
    const body = BASE_HARNESS.replace(/^\/\/.*$/gm, '');
    for (const name of ['get_problems', 'todo_write', 'delete_file', 'rename_file', 'load_skill']) {
      assert.ok(!body.includes(name), `${name}이(가) 하네스에 있음`);
    }
  });
});

describe('문제 목록', () => {
  const ps: Problem[] = [
    { path: 'src/B.java', line: 3, column: 1, severity: 'warning', message: '안 쓰는 변수', source: 'java' },
    { path: 'src/A.java', line: 9, column: 5, severity: 'error', message: '세미콜론이\n  빠졌습니다', source: 'javac', code: '1001' },
    { path: 'src/A.java', line: 2, column: 1, severity: 'info', message: '정보' },
    { path: 'src/A.java', line: 4, column: 2, severity: 'error', message: '타입이 맞지 않습니다' },
  ];

  it('오류부터 경로·줄 순서로, 여러 줄 메시지는 한 줄로 보여 준다', () => {
    const out = formatProblems(atLeast(ps, 'warning'));
    assert.deepEqual(out.split('\n'), [
      '워크스페이스에서 오류 2개, 경고 1개',
      'src/A.java:4:2 오류 타입이 맞지 않습니다',
      'src/A.java:9:5 오류 [javac 1001] 세미콜론이 빠졌습니다',
      'src/B.java:3:1 경고 [java] 안 쓰는 변수',
    ]);
  });

  it('등급 거르기, 빈 결과 안내, 상한', () => {
    assert.equal(atLeast(ps, 'error').length, 2);
    assert.equal(atLeast(ps, 'info').length, 4);
    assert.match(formatProblems([], 'src/C.java'), /^src\/C\.java에서 IDE가 알고 있는 문제가 없습니다/);
    const many = Array.from({ length: 5 }, (_, i): Problem => ({ path: 'a', line: i + 1, column: 1, severity: 'error', message: 'x' }));
    const out = formatProblems(many, undefined, 3);
    assert.equal(out.split('\n').length, 5);
    assert.match(out, /…외 2개/);
  });
});

describe('할 일 목록', () => {
  it('목록을 검사해 화면에 넘기고, 모델에게 갱신한 목록을 돌려준다', async () => {
    let shown: TodoItem[] = [];
    const tool = todoTool((items) => (shown = items));
    const out = await tool.run(
      {
        items: [
          { text: '  파일   읽기 ', status: 'done' },
          { text: '고치기', status: 'in_progress' },
          { text: '확인', status: 'pending' },
        ],
      },
      new AbortController().signal,
    );
    assert.deepEqual(shown, [
      { text: '파일 읽기', status: 'done' },
      { text: '고치기', status: 'in_progress' },
      { text: '확인', status: 'pending' },
    ]);
    assert.equal(out, '할 일 목록을 갱신했습니다(완료 1/3).\n[x] 파일 읽기\n[>] 고치기\n[ ] 확인');
  });

  it('잘못된 목록은 이유를 담아 거절하고, 진행 중이 여럿이면 알려 준다', () => {
    assert.throws(() => parseTodos({}), /items 인자/);
    assert.throws(() => parseTodos({ items: [{ text: '', status: 'done' }] }), /items\[0\]\.text/);
    assert.throws(() => parseTodos({ items: [{ text: 'a', status: 'doing' }] }), /items\[0\]\.status/);
    assert.throws(() => parseTodos({ items: Array.from({ length: TODO_MAX_ITEMS + 1 }, () => ({ text: 'a', status: 'pending' })) }), /30개까지/);
    assert.match(
      formatTodos([
        { text: 'a', status: 'in_progress' },
        { text: 'b', status: 'in_progress' },
      ]),
      /진행 중이 2개입니다/,
    );
    assert.equal(formatTodos([]), '할 일 목록을 비웠습니다.');
  });
});

describe('파일 첨부', () => {
  it('read_file과 같은 줄 번호로 붙이고, 길면 줄 단위로 자른다', () => {
    const a = makeAttachment('src/A.java', 'class A {\n}\n', 1000);
    assert.equal(a.body, '1\tclass A {\n2\t}');
    assert.equal(a.truncated, false);

    const long = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n');
    const b = makeAttachment('big.txt', long, 200);
    assert.ok(b.truncated);
    const shown = b.body.split('\n').filter((l) => /^\s*\d+\t/.test(l));
    assert.ok(shown.length > 5 && shown.length < 100);
    assert.match(b.body, new RegExp(`앞 ${shown.length}줄만 붙였습니다`));
  });

  it('질문 앞에 현재 파일 정보와 첨부를 붙이고, 압축 기록에는 경로만 남긴다', () => {
    const att = formatAttachments([makeAttachment('a.txt', 'x', 100)]);
    assert.match(att, /^\[첨부 파일\]/);
    assert.match(att, /### a\.txt\n1\tx/);
    assert.equal(composeQuestion('질문', [null, false, '']), '질문');
    assert.equal(composeQuestion('질문', ['정보', att]), `정보\n\n${att}\n\n[질문]\n질문`);
    assert.equal(attachmentsNote(['a.txt', 'b.txt']), '(질문에 붙인 파일: a.txt, b.txt)');
  });
});

describe('긴 대화 자동 정리', () => {
  const big = 'x'.repeat(1000);
  const call = (id: string, name: string, args: string): ChatMessage => ({
    role: 'assistant',
    content: null,
    tool_calls: [{ id, type: 'function', function: { name, arguments: args } }],
  });
  const convo = (): ChatMessage[] => [
    { role: 'system', content: 's' },
    { role: 'user', content: '1' },
    call('a', 'read_file', '{"path":"src/A.java"}'),
    { role: 'tool', tool_call_id: 'a', content: big },
    call('b', 'grep', '{"pattern":"x"}'),
    { role: 'tool', tool_call_id: 'b', content: '짧음' },
    { role: 'assistant', content: '답1' },
    { role: 'user', content: '2' },
    call('c', 'read_file', '{"path":"src/B.java"}'),
    { role: 'tool', tool_call_id: 'c', content: big },
    { role: 'assistant', content: '답2' },
  ];

  it('최근 턴은 두고 지난 턴의 긴 툴 결과만 줄인다. 툴 이름과 인자는 남긴다', () => {
    const m = convo();
    const before = m[3];
    const r = trimOldToolResults(m, 1);
    assert.equal(r.count, 1);
    assert.ok(r.saved > 800);
    const t = m[3] as { content: string };
    assert.ok(t.content.startsWith(TRIMMED_MARK));
    assert.match(t.content, /read_file \{"path":"src\/A\.java"\} → 원래 1,000자/);
    assert.notEqual(m[3], before, '새 객체로 바꾼다(실행 기록 비교용)');
    assert.equal((m[5] as { content: string }).content, '짧음');
    assert.equal((m[9] as { content: string }).content, big, '마지막 턴은 그대로');
    assert.equal(m.length, 11, '메시지 수와 순서는 그대로');

    assert.deepEqual(trimOldToolResults(m, 1), { count: 0, saved: 0 }, '이미 줄인 것은 다시 줄이지 않음');
    assert.equal(trimOldToolResults(m, 0).count, 1, 'keepTurns 0이면 마지막 턴까지');
  });

  it('Agent에서 부르면 다음 요청부터 줄인 기록이 간다', () => {
    const agent = new Agent('s', { history: convo().slice(1) });
    assert.equal(agent.trimOldToolResults().count, 1);
    assert.ok((agent.history()[2] as { content: string }).content.startsWith(TRIMMED_MARK));
  });
});
