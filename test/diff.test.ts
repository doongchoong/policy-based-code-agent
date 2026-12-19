import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { diffLines, splitLines, type DiffLine } from '../src/core/diff';

const lines = (n: number, prefix = 'line') => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`);
const text = (ls: string[]) => `${ls.join('\n')}\n`;
const kinds = (ls: DiffLine[]) => ls.map((l) => l.k).join('');

describe('splitLines', () => {
  it('끝 줄바꿈은 빈 줄로 치지 않고, CRLF도 나눈다', () => {
    assert.deepEqual(splitLines(''), []);
    assert.deepEqual(splitLines('a\nb\n'), ['a', 'b']);
    assert.deepEqual(splitLines('a\r\nb'), ['a', 'b']);
    assert.deepEqual(splitLines('a\n\n'), ['a', '']);
  });
});

describe('diffLines', () => {
  it('같으면 묶음이 없다', () => {
    const d = diffLines('a\nb\n', 'a\nb\n');
    assert.deepEqual(d, { added: 0, removed: 0, hunks: [], truncated: false });
  });

  it('한 줄 바꾸면 앞뒤 3줄과 함께, 줄 번호를 붙인다', () => {
    const before = lines(10);
    const after = [...before];
    after[4] = 'line 5 changed';
    const d = diffLines(text(before), text(after));
    assert.equal(d.added, 1);
    assert.equal(d.removed, 1);
    assert.equal(d.hunks.length, 1);
    const h = d.hunks[0];
    assert.deepEqual([h.a, h.al, h.b, h.bl], [2, 7, 2, 7]);
    assert.equal(kinds(h.lines), '   -+   ');
    assert.deepEqual(h.lines[3], { k: '-', s: 'line 5', a: 5, m: [6, 6] });
    assert.deepEqual(h.lines[4], { k: '+', s: 'line 5 changed', b: 5, m: [6, 14] });
    assert.deepEqual([h.lines[0].a, h.lines[0].b], [2, 2]);
  });

  it('멀리 떨어진 변경은 묶음을 나누고, 가까우면 합친다', () => {
    const before = lines(30);
    const far = [...before];
    far[2] = 'x';
    far[25] = 'y';
    assert.equal(diffLines(text(before), text(far)).hunks.length, 2);
    const near = [...before];
    near[2] = 'x';
    near[8] = 'y'; // 사이 같은 줄 5개 ≤ 앞뒤 3+3
    assert.equal(diffLines(text(before), text(near)).hunks.length, 1);
  });

  it('줄을 넣고 지운 위치를 맞게 센다', () => {
    const d = diffLines('a\nb\nc\n', 'a\nx\ny\nb\n');
    assert.equal(d.added, 2);
    assert.equal(d.removed, 1);
    const ls = d.hunks[0].lines;
    assert.deepEqual(
      ls.map((l) => `${l.k}${l.s}:${l.a ?? ''}/${l.b ?? ''}`),
      [' a:1/1', '+x:/2', '+y:/3', ' b:2/4', '-c:3/'],
    );
  });

  it('바뀐 구간에서는 지운 줄이 넣은 줄보다 먼저 온다', () => {
    const d = diffLines('a\nold1\nold2\nz\n', 'a\nnew1\nnew2\nnew3\nz\n');
    assert.equal(kinds(d.hunks[0].lines), ' --+++ ');
  });

  it('새 파일은 모두 넣은 줄', () => {
    const d = diffLines('', 'one\ntwo\n');
    assert.equal(d.added, 2);
    assert.deepEqual([d.hunks[0].a, d.hunks[0].al, d.hunks[0].b, d.hunks[0].bl], [0, 0, 1, 2]);
  });

  it('많이 다른 두 줄에는 글자 범위를 표시하지 않는다', () => {
    const d = diffLines('completely different\n', 'xyz\n');
    assert.ok(d.hunks[0].lines.every((l) => l.m === undefined));
  });

  it('CRLF와 LF가 섞여도 내용이 같으면 같은 줄이다', () => {
    assert.equal(diffLines('a\r\nb\r\n', 'a\nb\n').hunks.length, 0);
  });

  it('최대 줄 수를 넘으면 자르되, 넣고 지운 수는 전체를 센다', () => {
    const d = diffLines('', text(lines(500)), { maxLines: 50 });
    assert.equal(d.added, 500);
    assert.equal(d.truncated, true);
    assert.equal(d.hunks.reduce((n, h) => n + h.lines.length, 0), 50);
    assert.equal(d.hunks[0].bl, 50);
  });

  it('너무 긴 줄은 자르고 글자 범위도 맞춘다', () => {
    const long = 'a'.repeat(1000);
    const d = diffLines(`${long}\n`, `${long}b\n`, { maxLineChars: 100 });
    const plus = d.hunks[0].lines.find((l) => l.k === '+')!;
    assert.equal(plus.s.length, 101);
    assert.ok(plus.s.endsWith('…'));
    assert.deepEqual(plus.m, [100, 100]);
  });

  it('비교 표가 너무 크면 바뀐 구간을 통째로 바꾼 것으로 본다', () => {
    const d = diffLines(text(lines(100, 'a')), text(lines(100, 'b')), { maxCells: 100, maxLines: 1000 });
    assert.equal(d.removed, 100);
    assert.equal(d.added, 100);
  });
});
