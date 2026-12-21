// @ts-check
// 수정 내용(diff) 카드. 툴 결과의 diff를 줄마다 칠하고, 짝을 이룬 -/+ 줄에서 바뀐 글자는 진하게 표시한다.
// IDE에 의존하지 않는다. chat.js가 create(kit, 하이라이터)로 만든다.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else /** @type {any} */ (root).CodeAgentDiffView = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /** @param {any} kit panel-kit.js의 create() @param {any} HL highlight.js(없으면 null: 칠하지 않음) */
  function create(kit, HL) {
    const { el, button, host, appendPathLabel } = kit;
    // ───────────── 수정 내용(diff) ─────────────
    // 화면에 처음 보여 줄 줄 수. 넘으면 'N줄 더 보기'로 접는다. 카드 전체(코드 부분)는 머리줄의 화살표로 접는다.
    const DIFF_SHOW = 12;
    const DIFF_COLLAPSE_OVER = 18;

    /** +3 −1 @param {any} d @param {string} cls */
    function diffStat(d, cls) {
      const s = el('span', cls);
      if (d.added) s.append(el('span', 'ca-add', `+${d.added}`));
      if (d.removed) s.append(el('span', 'ca-del', `−${d.removed}`));
      return s;
    }

    /**
     * 파일 하나의 수정 내용 카드. 줄은 파일 확장자로 고른 언어로 칠하고(모르면 내용으로 추정),
     * 짝을 이룬 -/+ 줄에서 바뀐 글자는 진하게 표시한다.
     * @param {{path: string, added: number, removed: number, truncated: boolean, isNew?: boolean, pending?: boolean,
     *   deleted?: boolean, saved?: boolean,
     *   hunks: {a: number, b: number, lines: {k: string, s: string, a?: number, b?: number, m?: [number, number]}[]}[]}} d
     */
    function renderDiff(d) {
      const card = el('div', `ca-diff${d.pending ? ' ca-diff-pending' : ''}`);
      const head = el('div', 'ca-diff-head');
      const firstChange = d.hunks.flatMap((h) => h.lines).find((l) => l.k !== ' ');
      // 코드 부분만 접는다. 머리줄(파일 이름·+N −M·표시·비교)은 남아 접은 카드끼리 파일 목록처럼 보인다.
      const fold = button('ca-diff-fold', undefined, 'chevron', '코드 접기');
      fold.setAttribute('aria-expanded', 'true');
      fold.addEventListener('click', () => {
        const folded = card.classList.toggle('ca-folded');
        const label = folded ? '코드 펼치기' : '코드 접기';
        fold.setAttribute('aria-expanded', String(!folded));
        fold.title = label;
        fold.setAttribute('aria-label', label);
      });
      const file = button('ca-diff-file', undefined, d.deleted ? 'trash' : 'file', `${d.path} 열기`);
      appendPathLabel(file, d.path, undefined, 'ca-diff-name', 'ca-diff-dir');
      file.addEventListener('click', () => host.post({ type: 'openFile', path: d.path, line: firstChange?.b ?? firstChange?.a }));
      head.append(fold, file, diffStat(d, 'ca-diff-stat'));
      if (d.isNew) head.append(el('span', 'ca-badge', '새 파일'));
      if (d.saved) {
        const b = el('span', 'ca-badge ca-badge-ok', '저장함');
        b.title = '작업 모드가 자동이라 반영하고 저장까지 했습니다';
        head.append(b);
      }
      if (d.deleted && !d.pending) {
        const b = el('span', 'ca-badge ca-badge-ok', '지움');
        b.title = '작업 모드가 자동이라 바로 지웠습니다. IDE 설정에 따라 휴지통이나 로컬 기록에 남습니다';
        head.append(b);
      }
      if (d.pending) {
        const b = el('span', 'ca-badge ca-badge-warn', d.deleted ? '삭제 제안' : '제안');
        b.title = d.deleted
          ? '파일은 그대로 두고 변경 세트에 삭제 제안으로 쌓았습니다. 변경 세트에서 적용해야 지워집니다'
          : '파일에는 반영하지 않고 변경 세트에 제안으로 쌓았습니다. 변경 세트에서 적용해야 반영됩니다';
        head.append(b);
      }
      const cmp = button('ca-text-btn', '비교', undefined, '파일 전체를 비교 화면으로 열기');
      cmp.addEventListener('click', () => host.post({ type: 'diff', rel: d.path }));
      head.append(cmp);

      const lang = diffLanguage(d);
      const body = el('div', 'ca-diff-body');
      const rows = el('div', 'ca-diff-lines');
      const widest = Math.max(1, ...d.hunks.flatMap((h) => h.lines.map((l) => l.b ?? l.a ?? 0)));
      rows.style.setProperty('--ca-num-w', `${String(widest).length}ch`);
      const total = d.hunks.reduce((n, h) => n + h.lines.length, 0);
      const collapse = total > DIFF_COLLAPSE_OVER;
      let shown = 0;
      d.hunks.forEach((hk, idx) => {
        if (idx > 0) {
          const sep = el('div', 'ca-dl ca-dl-sep');
          sep.append(el('span', 'ca-dl-num'), el('span', 'ca-dl-sign'), el('span', 'ca-dl-code', '⋯'));
          if (collapse && shown >= DIFF_SHOW) sep.classList.add('ca-dl-more');
          rows.append(sep);
        }
        const toks = hunkTokens(hk.lines, lang);
        hk.lines.forEach((l, k) => {
          const kind = l.k === '+' ? 'add' : l.k === '-' ? 'del' : 'ctx';
          const row = el('div', `ca-dl ca-dl-${kind}`);
          const code = el('span', 'ca-dl-code');
          paintLine(code, toks[k], l.m);
          row.append(el('span', 'ca-dl-num', String((l.k === '-' ? l.a : l.b) ?? '')), el('span', 'ca-dl-sign', l.k === ' ' ? '' : l.k), code);
          if (collapse && shown >= DIFF_SHOW) row.classList.add('ca-dl-more');
          shown++;
          rows.append(row);
        });
      });
      body.append(rows);
      card.append(head, body);
      if (collapse) {
        const rest = total - DIFF_SHOW;
        const more = button('ca-diff-toggle', `${rest}줄 더 보기`, 'chevron');
        more.addEventListener('click', () => {
          const open = card.classList.toggle('ca-open');
          /** @type {HTMLElement} */ (more.querySelector('.ca-btn-label')).textContent = open ? '접기' : `${rest}줄 더 보기`;
        });
        card.append(more);
      }
      if (d.truncated) card.append(el('div', 'ca-diff-note', '변경이 커서 앞부분만 보여 줍니다. 전체는 비교를 누르세요.'));
      return card;
    }

    /** 파일 확장자로 언어를 고르고, 모르면 고친 뒤 내용으로 추정한다. @param {any} d */
    function diffLanguage(d) {
      if (!HL) return null;
      const byPath = HL.fromPath(d.path);
      if (byPath) return byPath;
      const after = d.hunks.flatMap((/** @type {any} */ h) => h.lines.filter((/** @type {any} */ l) => l.k !== '-').map((/** @type {any} */ l) => l.s));
      return HL.guess(after.join('\n'));
    }

    /**
     * 묶음 하나의 줄들을 칠한다. 고치기 전 줄(' ', '-')과 고친 뒤 줄(' ', '+')을 각각 이어서 칠해야
     * 여러 줄 주석·문자열이 맞게 칠해진다.
     * @param {{k: string, s: string}[]} lines @param {string | null} lang
     * @returns {{t: string | null, v: string}[][]}
     */
    function hunkTokens(lines, lang) {
      if (!HL || !lang || lang === 'text') return lines.map((l) => [{ t: null, v: l.s }]);
      const side = (/** @type {string} */ skip) =>
        HL.splitLines(HL.tokenize(lines.filter((l) => l.k !== skip).map((l) => l.s).join('\n'), lang));
      const before = side('+');
      const after = side('-');
      let bi = 0;
      let ai = 0;
      return lines.map((l) => {
        if (l.k === '-') return before[bi++] ?? [];
        if (l.k === '+') return after[ai++] ?? [];
        bi++;
        return after[ai++] ?? [];
      });
    }

    /**
     * 토큰을 그리면서 [시작, 끝) 범위는 진하게 감싼다.
     * @param {HTMLElement} target @param {{t: string | null, v: string}[]} tokens @param {[number, number] | undefined} mark
     */
    function paintLine(target, tokens, mark) {
      const marked = mark && mark[1] > mark[0] ? mark : null;
      let off = 0;
      for (const tk of tokens) {
        const start = off;
        const end = off + tk.v.length;
        off = end;
        const cuts = new Set([start, end]);
        if (marked) for (const c of marked) if (c > start && c < end) cuts.add(c);
        const pts = [...cuts].sort((x, y) => x - y);
        for (let k = 0; k < pts.length - 1; k++) {
          const a = pts[k];
          const b = pts[k + 1];
          const text = tk.v.slice(a - start, b - start);
          /** @type {Node} */
          let node = tk.t ? el('span', `tk-${tk.t}`, text) : document.createTextNode(text);
          if (marked && a >= marked[0] && b <= marked[1]) {
            const m = el('span', 'ca-mark');
            m.append(node);
            node = m;
          }
          target.append(node);
        }
      }
    }

    return { render: renderDiff, stat: diffStat };
  }

  return { create };
});
