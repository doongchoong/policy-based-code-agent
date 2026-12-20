import assert from 'node:assert/strict';
import * as path from 'node:path';
import { describe, it } from 'node:test';

// media/diff-view.js는 웹뷰용 스크립트라 TS로 컴파일하지 않는다. 실행 위치(out/test)에서 원본을 읽는다.
// 화면 모양(CSS)은 미리보기(scripts/webview-preview.html)로 보고, 여기서는 접기 상태만 본다.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const diffView = require(path.join(__dirname, '..', '..', 'media', 'diff-view.js'));

/** 카드가 쓰는 만큼만 흉내 낸 요소 */
class FakeEl {
  readonly classes: Set<string>;
  readonly children: FakeEl[] = [];
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, (() => void)[]>();
  readonly style = { setProperty: () => undefined };
  title = '';
  type = '';
  constructor(cls = '', public textContent = '') {
    this.classes = new Set(cls.split(' ').filter(Boolean));
  }
  readonly classList = {
    add: (c: string) => this.classes.add(c),
    remove: (c: string) => this.classes.delete(c),
    contains: (c: string) => this.classes.has(c),
    toggle: (c: string) => (this.classes.has(c) ? (this.classes.delete(c), false) : (this.classes.add(c), true)),
  };
  append(...c: (FakeEl | string)[]) {
    for (const x of c) this.children.push(typeof x === 'string' ? new FakeEl('', x) : x);
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, v);
  }
  addEventListener(type: string, f: () => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), f]);
  }
  click() {
    for (const f of this.listeners.get('click') ?? []) f();
  }
  /** '.이름' 한 가지만 찾는다 */
  querySelector(sel: string): FakeEl | null {
    for (const c of this.children) {
      if (c.classes.has(sel.slice(1))) return c;
      const hit = c.querySelector(sel);
      if (hit) return hit;
    }
    return null;
  }
}

function makeKit(posted: unknown[]) {
  const el = (_tag: string, cls?: string, text?: string) => new FakeEl(cls, text);
  return {
    el,
    button: (cls: string, label?: string, _icon?: string, title?: string) => {
      const b = el('button', cls);
      if (label !== undefined) b.append(el('span', 'ca-btn-label', label));
      if (title) {
        b.title = title;
        b.setAttribute('aria-label', title);
      }
      return b;
    },
    host: { post: (m: unknown) => posted.push(m) },
    appendPathLabel: (box: FakeEl, p: string) => box.append(el('span', 'ca-diff-name', p)),
  };
}

// 칠하지 않은 글은 document.createTextNode로 넣는다.
(globalThis as Record<string, unknown>).document ??= { createTextNode: (t: string) => new FakeEl('', t) };

const lines = (n: number) => Array.from({ length: n }, (_, i) => ({ k: '+', s: `line ${i + 1}`, b: i + 1 }));

describe('수정 내용 카드 접기', () => {
  it('머리줄의 화살표로 코드 부분을 접고 편다. 머리줄은 그대로 남는다', () => {
    const posted: unknown[] = [];
    const view = diffView.create(makeKit(posted), null);
    const card: FakeEl = view.render({ path: 'src/a.ts', added: 30, removed: 0, truncated: false, isNew: true, hunks: [{ a: 0, b: 1, lines: lines(30) }] });
    const head = card.querySelector('.ca-diff-head')!;
    const fold = head.children[0];
    assert.ok(fold.classes.has('ca-diff-fold'), '화살표가 머리줄 맨 앞');
    assert.equal(fold.attrs.get('aria-expanded'), 'true');
    assert.ok(card.querySelector('.ca-diff-toggle'), '긴 카드는 N줄 더 보기도 있음');

    fold.click();
    assert.ok(card.classes.has('ca-folded'));
    assert.equal(fold.attrs.get('aria-expanded'), 'false');
    assert.equal(fold.title, '코드 펼치기');
    assert.equal(fold.attrs.get('aria-label'), '코드 펼치기');
    assert.ok(head.querySelector('.ca-diff-name'), '접어도 파일 이름은 머리줄에 남음');

    fold.click();
    assert.ok(!card.classes.has('ca-folded'));
    assert.equal(fold.attrs.get('aria-expanded'), 'true');
    assert.equal(fold.title, '코드 접기');
  });

  it('접기와 N줄 더 보기는 따로 기억한다(펼치면 보던 만큼 다시 보인다)', () => {
    const view = diffView.create(makeKit([]), null);
    const card: FakeEl = view.render({ path: 'a.ts', added: 30, removed: 0, truncated: false, hunks: [{ a: 0, b: 1, lines: lines(30) }] });
    const fold = card.querySelector('.ca-diff-fold')!;
    card.querySelector('.ca-diff-toggle')!.click();
    assert.ok(card.classes.has('ca-open'));
    fold.click();
    fold.click();
    assert.ok(card.classes.has('ca-open'), '접었다 펴도 다 보기 상태 유지');
    assert.ok(!card.classes.has('ca-folded'));
  });
});
