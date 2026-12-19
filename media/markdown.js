// @ts-check
// 모델 답변용 마크다운 렌더러. IDE에 의존하지 않는다(VS Code 웹뷰, 이클립스 SWT Browser 공용).
//
// - parse(text) → 블록 트리. 순수 함수라 Node 단위 테스트에서 그대로 쓴다.
// - render(tree, opts) → DocumentFragment. HTML 문자열을 끼워 넣지 않고 요소를 하나씩 만든다.
//   모델 출력에 들어 있는 <script> 같은 HTML은 글자 그대로 보인다.
// - 스트리밍 중 닫히지 않은 코드 블록은 끝까지 코드로 본다.
//
// 지원: 문단(줄바꿈 유지), 제목, 코드 블록, 목록(중첩·번호·체크), 인용, 구분선, 표,
//       굵게·기울임·취소선·인라인 코드, 링크(http/https/mailto), 맨 URL.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else /** @type {any} */ (root).CodeAgentMarkdown = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /**
   * @typedef {{t:'text', v:string} | {t:'br'} | {t:'code', v:string} | {t:'strong'|'em'|'del', c:Inline[]} | {t:'link', href:string, c:Inline[]}} Inline
   * @typedef {{task: boolean, checked: boolean, blocks: Block[]}} ListItem
   * @typedef {{t:'p', c:Inline[]} | {t:'h', level:number, c:Inline[]} | {t:'code', lang:string, text:string, open:boolean}
   *   | {t:'list', ordered:boolean, start:number, items:ListItem[]} | {t:'quote', blocks:Block[]} | {t:'hr'}
   *   | {t:'table', align:string[], head:Inline[][], rows:Inline[][][]}} Block
   */

  const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
  const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
  const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
  const QUOTE = /^ {0,3}> ?(.*)$/;
  const LIST_ITEM = /^( *)([-*+]|\d{1,9}[.)])([ \t]+(.*)|$)/;
  const TABLE_DELIM = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
  const SAFE_URL = /^(https?:\/\/|mailto:)/i;

  /** @param {string} line */
  const isBlank = (line) => /^\s*$/.test(line);

  /**
   * 목록 표시가 있는 줄이면 [전체, 들여쓰기, 표시, _, 내용]. "2024. 12. 18"처럼
   * 번호 뒤에 또 번호가 오면 날짜로 보고 목록으로 치지 않는다.
   * @param {string} line
   */
  function listMarker(line) {
    const m = LIST_ITEM.exec(line);
    if (m && /\d/.test(m[2]) && /^\d{1,4}[.)](\s|$)/.test(m[4] ?? '')) return null;
    return m;
  }
  /** @param {string} line */
  const indentOf = (line) => (/^ */.exec(line) ?? [''])[0].length;

  /** @param {string} text @returns {Block[]} */
  function parse(text) {
    const lines = String(text ?? '')
      .replace(/\r\n?/g, '\n')
      .replace(/\t/g, '    ')
      .split('\n');
    return parseBlocks(lines);
  }

  /** 표 머리줄인가: 다음 줄이 같은 칸 수의 구분줄(---) @param {string} line @param {string | undefined} next */
  function isTableStart(line, next) {
    return (
      next !== undefined &&
      line.includes('|') &&
      next.includes('-') &&
      TABLE_DELIM.test(next) &&
      splitRow(line).length === splitRow(next).length
    );
  }

  /**
   * 문단을 끊고 새 블록을 시작하는 줄인가. 번호 목록은 1. 로 시작할 때만 문단을 끊는다
   * ("2024. 12. 18 회의" 같은 줄이 목록이 되지 않게).
   * @param {string} line @param {string} [next]
   */
  function startsBlock(line, next) {
    const li = listMarker(line);
    return (
      FENCE.test(line) ||
      HEADING.test(line) ||
      HR.test(line) ||
      QUOTE.test(line) ||
      (li !== null && !isBlank(li[4] ?? '') && (!/\d/.test(li[2]) || /^1[.)]$/.test(li[2]))) ||
      isTableStart(line, next)
    );
  }

  /** @param {string[]} lines @returns {Block[]} */
  function parseBlocks(lines) {
    /** @type {Block[]} */
    const blocks = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (isBlank(line)) {
        i++;
        continue;
      }

      const fence = FENCE.exec(line);
      if (fence) {
        const mark = fence[1];
        const body = [];
        let closed = false;
        i++;
        while (i < lines.length) {
          const l = lines[i];
          const t = l.trim();
          if (t.length >= mark.length && t[0] === mark[0] && /^(`+|~+)$/.test(t) && t.length >= mark.length) {
            closed = true;
            i++;
            break;
          }
          body.push(l);
          i++;
        }
        blocks.push({ t: 'code', lang: fence[2] ?? '', text: body.join('\n'), open: !closed });
        continue;
      }

      const heading = HEADING.exec(line);
      if (heading) {
        blocks.push({ t: 'h', level: heading[1].length, c: parseInline(heading[2] ?? '') });
        i++;
        continue;
      }

      if (HR.test(line)) {
        blocks.push({ t: 'hr' });
        i++;
        continue;
      }

      if (isTableStart(line, lines[i + 1])) {
        const head = splitRow(line);
        const align = splitRow(lines[i + 1]).map((c) => {
          const s = c.trim();
          return s.startsWith(':') && s.endsWith(':') ? 'center' : s.endsWith(':') ? 'right' : s.startsWith(':') ? 'left' : '';
        });
        i += 2;
        /** @type {Inline[][][]} */
        const rows = [];
        while (i < lines.length && !isBlank(lines[i]) && lines[i].includes('|')) {
          const cells = splitRow(lines[i]);
          rows.push(head.map((_, k) => parseInline((cells[k] ?? '').trim())));
          i++;
        }
        blocks.push({ t: 'table', align, head: head.map((c) => parseInline(c.trim())), rows });
        continue;
      }

      if (QUOTE.test(line)) {
        const body = [];
        while (i < lines.length && !isBlank(lines[i])) {
          const q = QUOTE.exec(lines[i]);
          if (q) body.push(q[1]);
          else if (startsBlock(lines[i], lines[i + 1])) break;
          else body.push(lines[i]); // 게으른 이어짐
          i++;
        }
        blocks.push({ t: 'quote', blocks: parseBlocks(body) });
        continue;
      }

      if (listMarker(line)) {
        i = parseList(lines, i, blocks);
        continue;
      }

      // 문단: 빈 줄이나 다른 블록이 시작될 때까지
      const para = [line.trim()];
      i++;
      while (i < lines.length && !isBlank(lines[i]) && !startsBlock(lines[i], lines[i + 1])) {
        para.push(lines[i].trim());
        i++;
      }
      blocks.push({ t: 'p', c: parseInline(para.join('\n')) });
    }
    return blocks;
  }

  /**
   * 목록 하나를 읽어 blocks에 넣고 다음 줄 번호를 돌려준다.
   * @param {string[]} lines @param {number} start @param {Block[]} blocks
   */
  function parseList(lines, start, blocks) {
    const first = /** @type {RegExpExecArray} */ (listMarker(lines[start]));
    const base = first[1].length;
    const ordered = /\d/.test(first[2]);
    /** @type {ListItem[]} */
    const items = [];
    let i = start;
    while (i < lines.length) {
      const m = listMarker(lines[i]);
      if (!m || m[1].length !== base || /\d/.test(m[2]) !== ordered) break;
      const contentIndent = base + m[2].length + 1;
      const body = [m[4] ?? ''];
      i++;
      while (i < lines.length) {
        const l = lines[i];
        if (isBlank(l)) {
          // 빈 줄 뒤에 들여쓴 내용이 이어지면 같은 항목이다.
          let j = i + 1;
          while (j < lines.length && isBlank(lines[j])) j++;
          if (j < lines.length && indentOf(lines[j]) > base) {
            for (; i < j; i++) body.push('');
            continue;
          }
          break;
        }
        const ind = indentOf(l);
        if (ind > base) {
          body.push(l.slice(Math.min(ind, contentIndent)));
          i++;
          continue;
        }
        // 들여쓰기 없는 줄: 새 항목이거나 다른 블록이면 끝, 아니면 문단 이어짐
        if (listMarker(l) || startsBlock(l, lines[i + 1])) break;
        body.push(l.trim());
        i++;
      }
      let task = false;
      let checked = false;
      const t = /^\[([ xX])\][ \t]+/.exec(body[0]);
      if (t) {
        task = true;
        checked = t[1] !== ' ';
        body[0] = body[0].slice(t[0].length);
      }
      items.push({ task, checked, blocks: parseBlocks(body) });
      // 항목 사이 빈 줄
      let j = i;
      while (j < lines.length && isBlank(lines[j])) j++;
      const next = j < lines.length ? listMarker(lines[j]) : null;
      if (next && next[1].length === base && /\d/.test(next[2]) === ordered) i = j;
      else break;
    }
    blocks.push({ t: 'list', ordered, start: ordered ? parseInt(first[2], 10) : 1, items });
    return i;
  }

  /** 표의 한 줄을 칸으로 나눈다. 인라인 코드 안과 \| 는 나누지 않는다. @param {string} line */
  function splitRow(line) {
    let s = line.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
    const cells = [];
    let cur = '';
    let inCode = false;
    for (let k = 0; k < s.length; k++) {
      const ch = s[k];
      if (ch === '\\' && s[k + 1] === '|') {
        cur += '|';
        k++;
      } else if (ch === '`') {
        inCode = !inCode;
        cur += ch;
      } else if (ch === '|' && !inCode) {
        cells.push(cur);
        cur = '';
      } else cur += ch;
    }
    cells.push(cur);
    return cells;
  }

  const ESCAPABLE = /[\\`*_{}[\]()#+\-.!|~<>]/;
  const WORD = /[\p{L}\p{N}]/u;

  /** @param {string} s @returns {Inline[]} */
  function parseInline(s) {
    /** @type {Inline[]} */
    const out = [];
    let buf = '';
    const flush = () => {
      if (buf) out.push({ t: 'text', v: buf });
      buf = '';
    };
    let i = 0;
    while (i < s.length) {
      const ch = s[i];

      if (ch === '\\' && i + 1 < s.length && ESCAPABLE.test(s[i + 1])) {
        buf += s[i + 1];
        i += 2;
        continue;
      }

      if (ch === '\n') {
        flush();
        out.push({ t: 'br' });
        i++;
        continue;
      }

      if (ch === '`') {
        let n = 1;
        while (s[i + n] === '`') n++;
        const fence = '`'.repeat(n);
        let j = s.indexOf(fence, i + n);
        while (j !== -1 && s[j + n] === '`') j = s.indexOf(fence, j + n + 1);
        if (j !== -1) {
          flush();
          let v = s.slice(i + n, j).replace(/\n/g, ' ');
          if (v.length > 2 && v.startsWith(' ') && v.endsWith(' ')) v = v.slice(1, -1);
          out.push({ t: 'code', v });
          i = j + n;
        } else {
          buf += fence;
          i += n;
        }
        continue;
      }

      if (ch === '[') {
        const link = matchLink(s, i);
        if (link) {
          flush();
          out.push({ t: 'link', href: link.href, c: parseInline(link.text) });
          i = link.end;
          continue;
        }
      }

      if (ch === '<') {
        const m = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(s.slice(i));
        if (m) {
          flush();
          out.push({ t: 'link', href: m[1], c: [{ t: 'text', v: m[1] }] });
          i += m[0].length;
          continue;
        }
      }

      if ((ch === 'h' || ch === 'H') && (i === 0 || !WORD.test(s[i - 1]))) {
        const m = /^https?:\/\/[^\s<>]*[^\s<>.,;:!?'")\]}]/i.exec(s.slice(i));
        if (m) {
          let url = m[0];
          // 괄호 짝이 맞지 않는 닫는 괄호는 URL에서 뺀다.
          while (url.endsWith(')') && count(url, '(') < count(url, ')')) url = url.slice(0, -1);
          flush();
          out.push({ t: 'link', href: url, c: [{ t: 'text', v: url }] });
          i += url.length;
          continue;
        }
      }

      if (ch === '~' && s[i + 1] === '~') {
        const j = findClose(s, i + 2, '~~');
        if (j !== -1) {
          flush();
          out.push({ t: 'del', c: parseInline(s.slice(i + 2, j)) });
          i = j + 2;
          continue;
        }
      }

      if ((ch === '*' || ch === '_') && s.startsWith(ch.repeat(3), i) && !/\s/.test(s[i + 3] ?? ' ')) {
        // ***굵은 기울임***
        const j = findClose(s, i + 3, ch.repeat(3));
        if (j !== -1) {
          flush();
          out.push({ t: 'strong', c: [{ t: 'em', c: parseInline(s.slice(i + 3, j)) }] });
          i = j + 3;
          continue;
        }
      }

      if (ch === '*' || ch === '_') {
        const prev = i > 0 ? s[i - 1] : '';
        const double = s[i + 1] === ch;
        const mark = double ? ch + ch : ch;
        const after = s[i + mark.length] ?? '';
        // _ 는 단어 안에서 강조로 보지 않는다(snake_case).
        const canOpen = after !== '' && !/\s/.test(after) && !(ch === '_' && WORD.test(prev));
        if (canOpen) {
          const j = findClose(s, i + mark.length, mark);
          if (j !== -1 && !(ch === '_' && WORD.test(s[j + mark.length] ?? ''))) {
            flush();
            const inner = parseInline(s.slice(i + mark.length, j));
            out.push(double ? { t: 'strong', c: inner } : { t: 'em', c: inner });
            i = j + mark.length;
            continue;
          }
        }
        // 짝이 없으면 글자 그대로(** 는 한 번에 넘겨 * 로 다시 열리지 않게 한다)
        buf += mark;
        i += mark.length;
        continue;
      }

      buf += ch;
      i++;
    }
    flush();
    return out;
  }

  /** @param {string} s @param {string} c */
  function count(s, c) {
    return s.split(c).length - 1;
  }

  /**
   * 강조를 닫는 위치. 바로 앞이 공백이면 닫지 않는다. 인라인 코드 안은 건너뛴다.
   * 단일 * 를 찾을 때는 ** 를 건너뛴다.
   * @param {string} s @param {number} from @param {string} mark
   */
  function findClose(s, from, mark) {
    for (let j = from; j < s.length; j++) {
      const ch = s[j];
      if (ch === '\\') {
        j++;
        continue;
      }
      if (ch === '`') {
        const k = s.indexOf('`', j + 1);
        if (k !== -1) j = k;
        continue;
      }
      if (s.startsWith(mark, j)) {
        if (mark.length === 1 && s[j + 1] === mark) {
          // 단일 표시를 찾는 중에 만난 이중 표시: 그 안쪽 강조를 통째로 건너뛴다.
          const k = findClose(s, j + 2, mark + mark);
          if (k !== -1) {
            j = k + 1;
            continue;
          }
          j++;
          continue;
        }
        if (j > from && !/\s/.test(s[j - 1])) return j;
      }
    }
    return -1;
  }

  /** [글](주소) @param {string} s @param {number} i */
  function matchLink(s, i) {
    let depth = 0;
    let j = i;
    for (; j < s.length; j++) {
      if (s[j] === '\\') {
        j++;
        continue;
      }
      if (s[j] === '[') depth++;
      else if (s[j] === ']') {
        depth--;
        if (depth === 0) break;
      }
    }
    if (j >= s.length || s[j + 1] !== '(') return null;
    const m = /^\(\s*<?([^\s<>()]*(?:\([^\s<>()]*\)[^\s<>()]*)*)>?(?:\s+"[^"]*")?\s*\)/.exec(s.slice(j + 1));
    if (!m) return null;
    const href = m[1];
    const text = s.slice(i + 1, j);
    if (!SAFE_URL.test(href)) {
      // 허용하지 않는 주소(javascript: 등)는 링크로 만들지 않고 글만 남긴다.
      return { href: '', text, end: j + 1 + m[0].length, unsafe: true };
    }
    return { href, text, end: j + 1 + m[0].length };
  }

  // ───────────────────────── DOM ─────────────────────────

  /**
   * @typedef {object} RenderOptions
   * @property {(href: string) => void} [onLink]        링크 클릭(호스트가 외부 브라우저로 연다)
   * @property {(text: string) => void} [onCopy]        코드 블록 복사
   * @property {(code: string) => {path: string, line?: number} | null} [fileRef]  인라인 코드가 파일 참조인지
   * @property {(path: string, line?: number) => void} [onFile]
   * @property {(code: string, lang: string) => {label: string, guessed: boolean, lang: string | null, node: Node | null} | null} [highlight]
   *   코드 블록 칠하기(highlight.js). 없으면 글자 그대로.
   */

  /**
   * @param {Block[]} blocks
   * @param {RenderOptions} [opts]
   * @returns {DocumentFragment}
   */
  function render(blocks, opts = {}) {
    const frag = document.createDocumentFragment();
    for (const b of blocks) frag.append(renderBlock(b, opts));
    return frag;
  }

  /** @param {string} tag @param {string} [cls] @param {string} [text] */
  function h(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  /** @param {Block} b @param {RenderOptions} opts @returns {Node} */
  function renderBlock(b, opts) {
    switch (b.t) {
      case 'p': {
        const p = h('p');
        p.append(renderInline(b.c, opts));
        return p;
      }
      case 'h': {
        const e = h(`h${Math.min(b.level + 2, 6)}`, `md-h md-h${b.level}`);
        e.append(renderInline(b.c, opts));
        return e;
      }
      case 'code': {
        const wrap = h('div', 'md-code');
        const head = h('div', 'md-code-head');
        const hl = opts.highlight ? opts.highlight(b.text, b.lang) : null;
        const label = h('span', 'md-code-lang', hl ? hl.label : b.lang || 'text');
        if (hl && hl.guessed) {
          label.title = '언어 표시가 없거나 모르는 언어라 내용으로 추정했습니다';
          label.append(h('span', 'md-code-guess', ' 추정'));
        }
        head.append(label);
        if (opts.onCopy) {
          const copy = /** @type {HTMLButtonElement} */ (h('button', 'md-code-copy', '복사'));
          copy.type = 'button';
          copy.title = '코드 복사';
          copy.addEventListener('click', () => {
            opts.onCopy?.(b.text);
            copy.textContent = '복사됨';
            setTimeout(() => (copy.textContent = '복사'), 1500);
          });
          head.append(copy);
        }
        const pre = h('pre');
        const code = h('code', hl?.lang ? `language-${hl.lang}` : undefined);
        if (hl && hl.node) code.append(hl.node);
        else code.textContent = b.text;
        pre.append(code);
        wrap.append(head, pre);
        return wrap;
      }
      case 'list': {
        const list = h(b.ordered ? 'ol' : 'ul', 'md-list');
        if (b.ordered && b.start !== 1) list.setAttribute('start', String(b.start));
        for (const it of b.items) {
          const li = h('li', it.task ? 'md-task' : undefined);
          if (it.task) {
            const box = /** @type {HTMLInputElement} */ (h('input'));
            box.type = 'checkbox';
            box.checked = it.checked;
            box.disabled = true;
            li.append(box);
          }
          for (const c of it.blocks) li.append(renderBlock(c, opts));
          list.append(li);
        }
        return list;
      }
      case 'quote': {
        const q = h('blockquote');
        for (const c of b.blocks) q.append(renderBlock(c, opts));
        return q;
      }
      case 'hr':
        return h('hr');
      case 'table': {
        const wrap = h('div', 'md-table');
        const table = h('table');
        const thead = h('thead');
        const tr = h('tr');
        b.head.forEach((cell, k) => {
          const th = h('th');
          if (b.align[k]) th.style.textAlign = b.align[k];
          th.append(renderInline(cell, opts));
          tr.append(th);
        });
        thead.append(tr);
        const tbody = h('tbody');
        for (const row of b.rows) {
          const r = h('tr');
          row.forEach((cell, k) => {
            const td = h('td');
            if (b.align[k]) td.style.textAlign = b.align[k];
            td.append(renderInline(cell, opts));
            r.append(td);
          });
          tbody.append(r);
        }
        table.append(thead, tbody);
        wrap.append(table);
        return wrap;
      }
    }
    return document.createTextNode('');
  }

  /** @param {Inline[]} nodes @param {RenderOptions} opts @returns {DocumentFragment} */
  function renderInline(nodes, opts) {
    const frag = document.createDocumentFragment();
    for (const n of nodes) {
      switch (n.t) {
        case 'text':
          frag.append(document.createTextNode(n.v));
          break;
        case 'br':
          frag.append(h('br'));
          break;
        case 'code': {
          const ref = opts.fileRef?.(n.v);
          if (ref && opts.onFile) {
            const c = h('code', 'md-file', n.v);
            c.setAttribute('role', 'link');
            c.tabIndex = 0;
            c.title = ref.line ? `${ref.path} ${ref.line}행 열기` : `${ref.path} 열기`;
            const open = () => opts.onFile?.(ref.path, ref.line);
            c.addEventListener('click', open);
            c.addEventListener('keydown', (e) => {
              if (e.key === 'Enter') open();
            });
            frag.append(c);
          } else frag.append(h('code', undefined, n.v));
          break;
        }
        case 'strong':
        case 'em':
        case 'del': {
          const e = h(n.t === 'strong' ? 'strong' : n.t === 'em' ? 'em' : 'del');
          e.append(renderInline(n.c, opts));
          frag.append(e);
          break;
        }
        case 'link': {
          if (!n.href) {
            frag.append(renderInline(n.c, opts));
            break;
          }
          const a = /** @type {HTMLAnchorElement} */ (h('a'));
          a.href = n.href;
          a.title = n.href;
          a.append(renderInline(n.c, opts));
          a.addEventListener('click', (e) => {
            e.preventDefault();
            opts.onLink?.(n.href);
          });
          frag.append(a);
          break;
        }
      }
    }
    return frag;
  }

  // 코드 참조로 볼 확장자. 오탐(order.status 같은 필드 접근)을 줄이려고 목록으로 제한한다.
  const FILE_EXT =
    'java|kt|kts|scala|groovy|gradle|xml|properties|yml|yaml|json|md|txt|sql|jsp|html|htm|css|scss|less|js|jsx|ts|tsx|mjs|cjs|vue|py|go|rs|c|h|cc|cpp|hpp|cs|sh|bat|ps1|toml|ini|cfg|conf|env|tf|proto|graphql|rb|php|swift|m|mm';
  const FILE_REF = new RegExp(`^((?:\\.{1,2}\\/)?[\\w@.\\-/]*\\w\\.(?:${FILE_EXT}))(?::(\\d+)(?:[-:]\\d+)?|#L(\\d+)(?:-L?\\d+)?)?$`, 'i');

  /** 인라인 코드가 워크스페이스 파일 참조(경로[:줄])로 보이면 나눠 준다. @param {string} code */
  function fileRef(code) {
    const s = code.trim();
    if (/^[a-z]+:\/\//i.test(s)) return null;
    const m = FILE_REF.exec(s);
    if (!m) return null;
    const line = m[2] ?? m[3];
    return { path: m[1], line: line ? Number(line) : undefined };
  }

  return { parse, parseInline, render, fileRef };
});
