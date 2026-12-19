import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  clipSelection,
  formatEditorContext,
  summarizeEditorContext,
  withEditorContext,
} from '../src/core/editorContext';

describe('현재 정보(열린 파일)', () => {
  it('정보가 없으면 질문을 그대로 보낸다', () => {
    assert.equal(withEditorContext('안녕', null), '안녕');
    assert.equal(withEditorContext('안녕'), '안녕');
  });

  it('커서만 있으면 파일·언어·커서 줄을 붙이고, 질문은 [질문] 뒤에 둔다', () => {
    const t = withEditorContext('이 메서드 설명해줘', { path: 'src/A.java', language: 'java', line: 14 });
    assert.match(t, /^\[IDE 현재 정보\]/);
    assert.match(t, /- 파일: src\/A\.java \(java\)\n- 커서: 14줄/);
    assert.ok(t.endsWith('\n\n[질문]\n이 메서드 설명해줘'));
    assert.doesNotMatch(t, /- 선택/);
  });

  it('선택이 있으면 줄 범위와 선택한 글을 코드 블록으로 붙인다', () => {
    const t = formatEditorContext({
      path: 'src/A.java',
      language: 'java',
      line: 16,
      dirty: true,
      selection: { start: 12, end: 16, text: 'if (a) {\n  b();\n}\n' },
    });
    assert.match(t, /- 선택: 12–16줄/);
    assert.doesNotMatch(t, /- 커서/);
    assert.match(t, /- 저장하지 않은 수정이 있습니다\./);
    assert.match(t, /선택한 부분:\n```java\nif \(a\) \{\n  b\(\);\n\}\n```$/);
  });

  it('한 줄 선택은 한 줄로, 공백만 고른 것은 선택이 아닌 것으로 본다', () => {
    assert.match(formatEditorContext({ path: 'a.ts', line: 3, selection: { start: 3, end: 3, text: 'foo' } }), /- 선택: 3줄/);
    const blank = formatEditorContext({ path: 'a.ts', line: 3, selection: { start: 3, end: 4, text: '  \n ' } });
    assert.match(blank, /- 커서: 3줄/);
    assert.doesNotMatch(blank, /선택한 부분:/);
  });

  it('plaintext는 언어로 적지 않고, tsx 같은 이름은 짧게 바꾼다', () => {
    assert.match(formatEditorContext({ path: 'a.txt', language: 'plaintext', line: 1 }), /- 파일: a\.txt\n/);
    assert.match(formatEditorContext({ path: 'a.tsx', language: 'typescriptreact', line: 1 }), /\(tsx\)/);
  });

  it('선택한 글에 ``` 이 있으면 더 긴 펜스로 감싼다', () => {
    const t = formatEditorContext({ path: 'README.md', line: 1, selection: { start: 1, end: 3, text: '```js\nx\n```' } });
    assert.match(t, /````\n```js\nx\n```\n````/);
  });

  it('긴 선택은 50줄·4000자까지만 넣고 read_file을 안내한다', () => {
    const long = Array.from({ length: 80 }, (_, i) => `line ${i + 1}`).join('\n');
    const t = formatEditorContext({ path: 'a.txt', line: 1, selection: { start: 1, end: 80, text: long } });
    assert.match(t, /line 50\n```\n\(선택이 길어 앞 50줄만 넣었습니다/);
    assert.doesNotMatch(t, /line 51/);

    const wide = clipSelection(`${'x'.repeat(3000)}\n${'y'.repeat(3000)}`);
    assert.deepEqual([wide.lines, wide.truncated, wide.text.length], [1, true, 3000]);
    const oneHuge = clipSelection('z'.repeat(9000));
    assert.deepEqual([oneHuge.lines, oneHuge.truncated, oneHuge.text.length], [1, true, 4000]);
    assert.deepEqual(clipSelection('a\r\nb\r\n'), { text: 'a\nb', lines: 2, truncated: false });
  });

  it('화면용 요약에는 선택한 글을 담지 않는다', () => {
    assert.deepEqual(summarizeEditorContext({ path: 'a.ts', line: 7 }), { path: 'a.ts', line: 7, selected: false });
    assert.deepEqual(
      summarizeEditorContext({ path: 'a.ts', line: 9, selection: { start: 5, end: 9, text: 'secret' } }),
      { path: 'a.ts', line: 5, endLine: 9, selected: true },
    );
    assert.deepEqual(
      summarizeEditorContext({ path: 'a.ts', line: 5, selection: { start: 5, end: 5, text: 'x' } }),
      { path: 'a.ts', line: 5, selected: true },
    );
  });
});
