import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { compileGlobs, globToRegExp } from '../src/core/glob';
import { PathGuard } from '../src/core/pathGuard';
import { CompletionAccumulator, sseData } from '../src/core/sse';
import { applyReplacement, numberLines, planReplace } from '../src/core/textEdit';

const DEFAULT_BLOCKED = ['**/.git', '**/.git/**', '**/.env', '**/.env.*', '**/*.pem', '**/id_rsa*'];

describe('glob', () => {
  it('**/ 는 0개 이상의 디렉터리에 맞는다', () => {
    const re = globToRegExp('**/.git/**');
    assert.ok(re.test('.git/config'));
    assert.ok(re.test('sub/repo/.git/HEAD'));
    assert.ok(!re.test('src/git/file.ts'));
  });

  it('* 는 슬래시를 넘지 않는다', () => {
    const re = globToRegExp('src/*.ts');
    assert.ok(re.test('src/a.ts'));
    assert.ok(!re.test('src/x/a.ts'));
  });

  it('대소문자를 가리지 않고, 슬래시 없는 패턴은 어디서든 맞는다', () => {
    const [re] = compileGlobs(['*.PEM']);
    assert.ok(re.test('certs/server.pem'));
    assert.ok(globToRegExp('**/.env').test('config/.ENV'));
  });

  it('{a,b} 대안', () => {
    const re = globToRegExp('**/*.{ts,js}');
    assert.ok(re.test('a/b.ts'));
    assert.ok(re.test('b.js'));
    assert.ok(!re.test('b.py'));
  });
});

describe('PathGuard', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-'));
  const root = path.join(tmp, 'ws');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, '.git'));
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'x');
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=1');
  fs.writeFileSync(path.join(tmp, 'outside.txt'), 'nope');
  fs.symlinkSync(path.join(tmp, 'outside.txt'), path.join(root, 'link-out'));
  fs.symlinkSync(path.join(root, '.env'), path.join(root, 'env-link'));
  fs.symlinkSync(path.join(tmp, 'missing'), path.join(root, 'dangling'));
  const guard = new PathGuard(root, DEFAULT_BLOCKED);

  it('워크스페이스 안의 파일을 상대 경로로 푼다', () => {
    const r = guard.resolve('src/a.ts');
    assert.equal(r.rel, 'src/a.ts');
    assert.equal(r.exists, true);
    assert.equal(guard.resolve('./src/../src/a.ts').rel, 'src/a.ts');
  });

  it('돌려주는 절대 경로는 워크스페이스를 연 경로 형태를 유지한다', () => {
    const linkedRoot = path.join(tmp, 'ws-link');
    fs.symlinkSync(root, linkedRoot);
    const viaLink = new PathGuard(linkedRoot, DEFAULT_BLOCKED);
    assert.equal(viaLink.resolve('src/a.ts').abs, path.join(linkedRoot, 'src', 'a.ts'));
    assert.equal(viaLink.resolve(path.join(root, 'src', 'a.ts')).abs, path.join(linkedRoot, 'src', 'a.ts'));
    assert.equal(guard.resolve('src/a.ts').abs, path.join(root, 'src', 'a.ts'));
  });

  it('없는 파일도 경로를 푼다(write_file용)', () => {
    const r = guard.resolve('src/new/b.ts');
    assert.equal(r.rel, 'src/new/b.ts');
    assert.equal(r.exists, false);
  });

  it('../, 절대경로, 밖을 가리키는 심볼릭 링크를 막는다', () => {
    assert.throws(() => guard.resolve('../outside.txt'), /워크스페이스 밖/);
    assert.throws(() => guard.resolve(path.join(tmp, 'outside.txt')), /워크스페이스 밖/);
    assert.throws(() => guard.resolve('/etc/passwd'), /워크스페이스 밖/);
    assert.throws(() => guard.resolve('link-out'), /워크스페이스 밖/);
  });

  it('막힌 경로와 그걸 가리키는 링크를 막는다', () => {
    assert.throws(() => guard.resolve('.env'), /막힌 경로/);
    assert.throws(() => guard.resolve('env-link'), /막힌 경로/);
    assert.throws(() => guard.resolve('.git/config'), /막힌 경로/);
    assert.throws(() => guard.resolve('.git'), /막힌 경로/);
    assert.throws(() => guard.resolve('keys/server.pem'), /막힌 경로/);
  });

  it('대상이 없는 링크는 막는다', () => {
    assert.throws(() => guard.resolve('dangling'), /확인할 수 없습니다/);
  });

  it('빈 경로는 거절한다', () => {
    assert.throws(() => guard.resolve(''), /비어 있습니다/);
  });
});

describe('textEdit', () => {
  it('한 곳만 바꾼다', () => {
    const src = 'a\nb\nc\n';
    const r = planReplace(src, 'b', 'B');
    assert.equal(applyReplacement(src, r), 'a\nB\nc\n');
  });

  it('여러 곳이거나 없으면 거절한다', () => {
    assert.throws(() => planReplace('x x', 'x', 'y'), /2곳/);
    assert.throws(() => planReplace('abc', 'z', 'y'), /찾지 못했습니다/);
    assert.throws(() => planReplace('abc', '', 'y'), /비어 있습니다/);
  });

  it('CRLF 파일에 LF로 보낸 old_string도 맞춘다', () => {
    const src = 'one\r\ntwo\r\nthree\r\n';
    const r = planReplace(src, 'one\ntwo', 'ONE\nTWO');
    assert.equal(applyReplacement(src, r), 'ONE\r\nTWO\r\nthree\r\n');
  });

  it('줄 번호와 범위', () => {
    const text = Array.from({ length: 12 }, (_, i) => `line${i + 1}`).join('\n') + '\n';
    const out = numberLines(text, 10, 2);
    assert.match(out, /^10\tline10\n11\tline11/);
    assert.match(out, /12줄 중 10–11줄/);
    assert.equal(numberLines(''), '(빈 파일)');
    assert.match(numberLines('a\n', 5), /범위를 벗어납니다/);
  });
});

async function* chunks(...parts: string[]) {
  const enc = new TextEncoder();
  for (const p of parts) yield enc.encode(p);
}

describe('sse', () => {
  it('청크 경계가 줄 중간에 걸려도 이벤트를 꺼낸다', async () => {
    const got: string[] = [];
    for await (const d of sseData(chunks('data: {"a"', ':1}\n\n: comment\n', 'data: [DONE]\r\n\r\n'))) got.push(d);
    assert.deepEqual(got, ['{"a":1}', '[DONE]']);
  });

  it('여러 바이트 글자가 청크 사이에서 잘려도 깨지지 않는다', async () => {
    const bytes = new TextEncoder().encode('data: 한글\n\n');
    async function* split() {
      yield bytes.slice(0, 8);
      yield bytes.slice(8);
    }
    const got: string[] = [];
    for await (const d of sseData(split())) got.push(d);
    assert.deepEqual(got, ['한글']);
  });

  it('tool_calls 조각을 index별로 모은다', () => {
    const acc = new CompletionAccumulator();
    acc.push({ choices: [{ delta: { content: '찾아볼게요' } }] });
    acc.push({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"pa' } }] } }] });
    acc.push({ choices: [{ delta: { tool_calls: [{ index: 1, id: 'c2', function: { name: 'glob', arguments: '{"pattern":"*"}' } }] } }] });
    acc.push({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.ts"}' } }] } }] });
    acc.push({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
    acc.push({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
    const r = acc.result();
    assert.equal(r.content, '찾아볼게요');
    assert.equal(r.finishReason, 'tool_calls');
    assert.equal(r.usage?.total_tokens, 15);
    assert.deepEqual(
      r.toolCalls.map((c) => [c.id, c.function.name, c.function.arguments]),
      [
        ['c1', 'read_file', '{"path":"a.ts"}'],
        ['c2', 'glob', '{"pattern":"*"}'],
      ],
    );
  });

  it('스트리밍이 아닌 응답(message)도 받는다', () => {
    const acc = new CompletionAccumulator();
    acc.push({
      choices: [
        { message: { content: null, tool_calls: [{ id: 'x', type: 'function', function: { name: 'glob', arguments: '{}' } }] }, finish_reason: 'tool_calls' },
      ],
    });
    assert.equal(acc.result().toolCalls[0].id, 'x');
  });
});
