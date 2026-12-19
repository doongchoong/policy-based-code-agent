import assert from 'node:assert/strict';
import * as path from 'node:path';
import { describe, it } from 'node:test';

// media/markdown.js는 웹뷰용 스크립트라 TS로 컴파일하지 않는다. 실행 위치(out/test)에서 원본을 읽는다.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const md = require(path.join(__dirname, '..', '..', 'media', 'markdown.js'));

/* eslint-disable @typescript-eslint/no-explicit-any */
const parse = (s: string): any[] => md.parse(s);
const inline = (s: string): any[] => md.parseInline(s);
const text = (nodes: any[]): string =>
  nodes.map((n) => (n.t === 'text' ? n.v : n.t === 'br' ? '\n' : n.t === 'code' ? n.v : text(n.c ?? []))).join('');

describe('마크다운 블록', () => {
  it('문단 안의 줄바꿈은 그대로 살린다', () => {
    const [p] = parse('첫 줄\n둘째 줄');
    assert.equal(p.t, 'p');
    assert.deepEqual(p.c.map((n: any) => n.t), ['text', 'br', 'text']);
  });

  it('빈 줄로 문단을 나눈다', () => {
    assert.deepEqual(parse('하나\n\n둘').map((b) => b.t), ['p', 'p']);
  });

  it('제목 수준과 끝의 # 을 처리한다', () => {
    const [h] = parse('## 변경 요약 ##');
    assert.equal(h.level, 2);
    assert.equal(text(h.c), '변경 요약');
    assert.equal(parse('#해시태그')[0].t, 'p');
  });

  it('코드 블록은 언어와 내용을 그대로 담는다', () => {
    const [c] = parse('```java\nif (a < b) {\n  **x**\n}\n```');
    assert.equal(c.t, 'code');
    assert.equal(c.lang, 'java');
    assert.equal(c.text, 'if (a < b) {\n  **x**\n}');
    assert.equal(c.open, false);
  });

  it('스트리밍 중 닫히지 않은 코드 블록은 끝까지 코드로 본다', () => {
    const [p, c] = parse('설명\n```ts\nconst a = 1;');
    assert.equal(p.t, 'p');
    assert.equal(c.t, 'code');
    assert.equal(c.open, true);
    assert.equal(c.text, 'const a = 1;');
  });

  it('중첩 목록, 번호 시작값, 체크 항목', () => {
    const [ul, ol] = parse('- [x] 끝냄\n- [ ] 남음\n  - 하위\n\n3. 셋\n4. 넷');
    assert.equal(ul.t, 'list');
    assert.equal(ul.ordered, false);
    assert.deepEqual(ul.items.map((i: any) => [i.task, i.checked]), [[true, true], [true, false]]);
    assert.equal(ul.items[1].blocks[1].t, 'list');
    assert.equal(ol.ordered, true);
    assert.equal(ol.start, 3);
    assert.equal(ol.items.length, 2);
  });

  it('항목 사이 빈 줄이 있어도 같은 목록이다', () => {
    const [ol] = parse('1. 첫\n\n2. 둘\n\n   이어지는 설명');
    assert.equal(ol.items.length, 2);
    assert.deepEqual(ol.items[1].blocks.map((b: any) => b.t), ['p', 'p']);
  });

  it('"2024. 12. 18" 같은 날짜 줄은 목록이 아니다', () => {
    assert.equal(parse('2024. 12. 18 회의')[0].t, 'p');
    assert.equal(parse('회의는\n2. 오후에')[0].t, 'p');
  });

  it('표: 정렬과 칸, 인라인 코드 안의 | 는 나누지 않는다', () => {
    const [t] = parse('| 이름 | 설명 |\n|:-----|:---:|\n| `a|b` | 둘 |\n| c |');
    assert.equal(t.t, 'table');
    assert.deepEqual(t.align, ['left', 'center']);
    assert.equal(text(t.rows[0][0]), 'a|b');
    assert.equal(t.rows[1].length, 2);
    assert.equal(text(t.rows[1][1]), '');
  });

  it('칸 수가 다르면 표가 아니다', () => {
    assert.deepEqual(parse('a | b\n---').map((b) => b.t), ['p', 'hr']);
  });

  it('인용과 구분선', () => {
    assert.deepEqual(parse('> 인용\n> 둘째\n\n---').map((b) => b.t), ['quote', 'hr']);
  });
});

describe('마크다운 인라인', () => {
  it('굵게·기울임·취소선·코드', () => {
    assert.deepEqual(inline('**a** *b* ~~c~~ `d` ***e***').filter((n) => n.t !== 'text').map((n) => n.t), [
      'strong',
      'em',
      'del',
      'code',
      'strong',
    ]);
  });

  it('단어 안의 _ 는 강조가 아니다', () => {
    assert.deepEqual(inline('snake_case_name'), [{ t: 'text', v: 'snake_case_name' }]);
  });

  it('짝이 없거나 공백에 붙은 * 는 글자 그대로', () => {
    assert.equal(text(inline('2 * 3 * 4')), '2 * 3 * 4');
    assert.equal(text(inline('**열림만')), '**열림만');
  });

  it('역슬래시로 이스케이프한다', () => {
    assert.equal(text(inline('\\*별\\*')), '*별*');
  });

  it('코드 안의 마크다운은 해석하지 않는다', () => {
    assert.deepEqual(inline('`**x**`'), [{ t: 'code', v: '**x**' }]);
  });

  it('링크와 맨 URL, 끝의 문장부호와 짝 없는 괄호는 뺀다', () => {
    const nodes = inline('[문서](https://a.com/x) 참고 (https://b.com/y). 끝');
    const links = nodes.filter((n) => n.t === 'link');
    assert.deepEqual(links.map((l) => l.href), ['https://a.com/x', 'https://b.com/y']);
  });

  it('javascript: 같은 주소는 링크로 만들지 않는다', () => {
    const [n] = inline('[눌러](javascript:alert(1))');
    assert.equal(n.t, 'link');
    assert.equal(n.href, '');
    assert.equal(text(n.c), '눌러');
  });

  it('HTML 태그는 글자 그대로 남는다', () => {
    assert.deepEqual(inline('<script>alert(1)</script>'), [{ t: 'text', v: '<script>alert(1)</script>' }]);
  });
});

describe('파일 참조', () => {
  it('경로와 줄 번호를 나눈다', () => {
    assert.deepEqual(md.fileRef('src/order/OrderService.java:88'), { path: 'src/order/OrderService.java', line: 88 });
    assert.deepEqual(md.fileRef('OrderService.java#L12-L20'), { path: 'OrderService.java', line: 12 });
    assert.deepEqual(md.fileRef('README.md'), { path: 'README.md', line: undefined });
  });

  it('필드 접근·메서드 호출·URL은 파일로 보지 않는다', () => {
    assert.equal(md.fileRef('order.status'), null);
    assert.equal(md.fileRef('ord.isClosed()'), null);
    assert.equal(md.fileRef('https://a.com/x.js'), null);
  });
});
