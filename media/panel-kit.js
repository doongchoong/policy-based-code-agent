// @ts-check
// 채팅 화면 공용 조각: 호스트 연결, 아이콘·답변 머리 그림, DOM 도우미, 경로 이름, 숫자 줄이기.
// IDE에 의존하지 않는다(VS Code 웹뷰, 이클립스 SWT Browser 공용). chat.js가 create()를 한 번 불러 쓴다
// (VS Code의 acquireVsCodeApi는 한 번만 부를 수 있어서, 실리는 것만으로는 아무 일도 하지 않는다).
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else /** @type {any} */ (root).CodeAgentPanelKit = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function create() {
    /** @type {any} */
    const w = window;
    // ───────────── 호스트 연결 ─────────────
    // VS Code: acquireVsCodeApi().postMessage / window 'message' 이벤트
    // 이클립스: BrowserFunction codeAgentHostPost(json) / browser.execute("codeAgent.receive(...)")
    // 그 밖(브라우저 미리보기): 콘솔에 찍는다.
    const host = (() => {
      if (typeof w.acquireVsCodeApi === 'function') {
        const api = w.acquireVsCodeApi();
        return { kind: 'vscode', post: (/** @type {any} */ m) => api.postMessage(m) };
      }
      // BrowserFunction이 페이지보다 늦게 붙어도 되도록 보낼 때마다 찾는다.
      return {
        kind: typeof w.codeAgentHostPost === 'function' ? 'eclipse' : 'none',
        post: (/** @type {any} */ m) => {
          if (typeof w.codeAgentHostPost === 'function') w.codeAgentHostPost(JSON.stringify(m));
          else console.log('[host]', m);
        },
      };
    })();
    document.documentElement.dataset.host = host.kind;

    // ───────────── 아이콘(16×16, 선) ─────────────
    /** @type {Record<string, string[]>} */
    const ICONS = {
      symbol: ['M6 3.5H5.2c-.8 0-1.4.6-1.4 1.4v1.6L2.6 8l1.2 1.5v1.6c0 .8.6 1.4 1.4 1.4H6', 'M10 3.5h.8c.8 0 1.4.6 1.4 1.4v1.6L13.4 8l-1.2 1.5v1.6c0 .8-.6 1.4-1.4 1.4H10'],
      goto: ['M2.5 8h7.5', 'M7.2 5.2 10 8l-2.8 2.8', 'M13 3.5v9'],
      agent: ['M8 7.2a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4Z', 'M3.8 13.2c.6-2.3 2.2-3.6 4.2-3.6s3.6 1.3 4.2 3.6'],
      undo: ['M5.6 3.6 2.8 6.4l2.8 2.8', 'M3 6.4h6.2a3.3 3.3 0 0 1 0 6.6H7'],
      open: ['M9.2 2.5h4.3v4.3', 'M13.5 2.5 7.6 8.4', 'M12 9.6v3.1c0 .5-.4.8-.8.8H3.3c-.5 0-.8-.3-.8-.8V4.8c0-.5.3-.8.8-.8h3.1'],
      send: ['M8 13V3.5', 'M3.8 7.5 8 3.3l4.2 4.2'],
      stop: ['M4.5 4.5h7v7h-7Z'],
      plus: ['M8 3.2v9.6', 'M3.2 8h9.6'],
      copy: ['M5.5 5.5h7v7h-7Z', 'M3.5 10.5v-7h7'],
      check: ['M3.5 8.5 6.5 11.5 12.5 4.8'],
      x: ['M4.5 4.5l7 7', 'M11.5 4.5l-7 7'],
      file: ['M4 2.5h5l3 3v8H4Z', 'M9 2.5v3h3'],
      filePlus: ['M4 2.5h5l3 3v8H4Z', 'M9 2.5v3h3', 'M8 7.5v4', 'M6 9.5h4'],
      folder: ['M2.5 4.5h4l1.5 1.5h5.5v6.5h-11Z'],
      search: ['M10.2 10.2 13.5 13.5', 'M7 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z'],
      pencil: ['M10.5 3 13 5.5 6 12.5H3.5V10Z'],
      move: ['M2.5 8h10', 'M9 4.5 12.5 8 9 11.5'],
      list: ['M6 4.5h7.5', 'M6 8h7.5', 'M6 11.5h7.5', 'M2.8 4.5h.4', 'M2.8 8h.4', 'M2.8 11.5h.4'],
      pulse: ['M1.5 8h3l1.5-4 3 8 1.5-4h4'],
      chevron: ['M6 4l4 4-4 4'],
      chevronDown: ['M4 6l4 4 4-4'],
      trash: ['M2.8 4.5h10.4', 'M6.2 4.5V2.8h3.6v1.7', 'M4.3 4.5l.6 8.7h6.2l.6-8.7', 'M6.8 7v4', 'M9.2 7v4'],
      down: ['M8 3.5v9', 'M3.8 8.3 8 12.5l4.2-4.2'],
      warn: ['M8 2.5 14 13.2H2Z', 'M8 6.5v3', 'M8 11.3v.2'],
      info: ['M8 14a6 6 0 1 0 0-12 6 6 0 0 0 0 12Z', 'M8 7.3v3.7', 'M8 5v.2'],
      lock: ['M5 7V5.2a3 3 0 0 1 6 0V7', 'M3.8 7h8.4v6.5H3.8Z'],
      play: ['M5 3.3v9.4L12.5 8Z'],
      bolt: ['M9.2 1.8 3.8 9h4l-1 5.2L12.2 7h-4Z'],
      tool: ['M9.8 3.2a3 3 0 0 0 3 4.1l-5.5 5.5a1.5 1.5 0 0 1-2.1-2.1l5.5-5.5a3 3 0 0 0-.9-2Z'],
      book: ['M3 3.2h4a1.5 1.5 0 0 1 1 .4v9.6a1.5 1.5 0 0 0-1-.4H3Z', 'M13 3.2H9a1.5 1.5 0 0 0-1 .4v9.6a1.5 1.5 0 0 1 1-.4h4Z'],
      plug: ['M6 2.5v3', 'M10 2.5v3', 'M4.5 5.5h7v2.5a3.5 3.5 0 0 1-7 0Z', 'M8 11.5v2'],
      at: ['M8 10.3a2.3 2.3 0 1 0 0-4.6 2.3 2.3 0 0 0 0 4.6Z', 'M10.3 5.9v3.2a1.6 1.6 0 0 0 3.2 0V8a5.5 5.5 0 1 0-2.2 4.4'],
      circle: ['M8 12.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9Z'],
      dot: ['M8 12.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9Z', 'M8 9.6a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2Z'],
      more: ['M3.5 8.6a.6.6 0 1 0 0-1.2.6.6 0 0 0 0 1.2Z', 'M8 8.6a.6.6 0 1 0 0-1.2.6.6 0 0 0 0 1.2Z', 'M12.5 8.6a.6.6 0 1 0 0-1.2.6.6 0 0 0 0 1.2Z'],
    };
    const SVG = 'http://www.w3.org/2000/svg';

    /** @param {string} name @param {string} [cls] */
    function icon(name, cls) {
      const svg = document.createElementNS(SVG, 'svg');
      svg.setAttribute('viewBox', '0 0 16 16');
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('class', `ca-icon${cls ? ` ${cls}` : ''}`);
      for (const d of ICONS[name] ?? []) {
        const p = document.createElementNS(SVG, 'path');
        p.setAttribute('d', d);
        svg.append(p);
      }
      return svg;
    }

    // 답변 머리의 그림(이 프로젝트에서 그린 것). 설정 codeAgent.agentAvatar로 고른다.
    // 32×32 칸, 색은 테마와 상관없이 고정. [태그, 속성] 목록을 위에서부터 겹쳐 그린다.
    /** @type {Record<string, Array<[string, Record<string, string|number>]>>} */
    const AVATARS = {
      // 경비 로봇: 강철 헬멧에 검은 바이저
      robot: [
        ['rect', { x: 3.5, y: 13, width: 4, height: 8, rx: 1.5, fill: '#5B6575' }], // 왼쪽 귀판
        ['rect', { x: 24.5, y: 13, width: 4, height: 8, rx: 1.5, fill: '#5B6575' }], // 오른쪽 귀판
        ['path', { d: 'M6 14C6 7.6 10.5 3.5 16 3.5S26 7.6 26 14V20C26 24.6 21.8 28.5 16 28.5S6 24.6 6 20Z', fill: '#98A3B3' }], // 헬멧
        ['path', { d: 'M9.2 9.4C10.2 7.2 12.2 5.6 14.4 5.1', stroke: '#DDE3EA', 'stroke-width': 1.4, 'stroke-linecap': 'round', fill: 'none' }], // 헬멧 광택
        ['rect', { x: 15.1, y: 3.6, width: 1.8, height: 7, rx: 0.9, fill: '#6F7A8B' }], // 정수리 능선
        ['rect', { x: 6, y: 11.2, width: 20, height: 6.2, rx: 2.6, fill: '#161A22' }], // 바이저
        ['rect', { x: 8.6, y: 13.6, width: 14.8, height: 1.5, rx: 0.75, fill: '#4FD8FF' }], // 바이저 빛줄
        ['path', { d: 'M10.2 19.8H21.8C21.8 23.9 19.3 26.4 16 26.4S10.2 23.9 10.2 19.8Z', fill: '#C8D0DA' }], // 턱판
        ['rect', { x: 13.6, y: 22.3, width: 4.8, height: 1.2, rx: 0.6, fill: '#4A5363' }], // 입
      ],
      // 큰 안경을 낀 단발머리: 얼굴만, 옆으로 넓게 퍼진 둥근 안경(빛이 반사돼 눈은 안 보임)
      glasses: [
        ['path', { d: 'M16 5.8C16.4 4.2 18 3.6 19 4.2C17.6 4.4 16.9 5.1 16.6 6.2Z', fill: '#5B3A2E' }], // 삐친 머리
        ['path', { d: 'M4 18C4 10.5 9.4 5.5 16 5.5S28 10.5 28 18V25C28 26.1 27.1 27 26 27H6C4.9 27 4 26.1 4 25Z', fill: '#5B3A2E' }], // 단발
        ['ellipse', { cx: 16, cy: 19.5, rx: 9.2, ry: 8.4, fill: '#F7CFAF' }], // 얼굴
        ['path', { d: 'M7 16V14.5C7 10.2 11 7.4 16 7.4S25 10.2 25 14.5V16C22.4 14.8 19.3 14.3 16 14.3S9.6 14.8 7 16Z', fill: '#5B3A2E' }], // 앞머리
        ['ellipse', { cx: 10.8, cy: 25.6, rx: 1.4, ry: 0.8, fill: '#F29B9B', 'fill-opacity': 0.7 }], // 왼쪽 볼
        ['ellipse', { cx: 21.2, cy: 25.6, rx: 1.4, ry: 0.8, fill: '#F29B9B', 'fill-opacity': 0.7 }], // 오른쪽 볼
        ['path', { d: 'M14.7 25.4Q16 26.5 17.3 25.4', stroke: '#B4534A', 'stroke-width': 1, 'stroke-linecap': 'round', fill: 'none' }], // 입
        ['circle', { cx: 10.4, cy: 19.2, r: 4.9, fill: '#DCEBFF', 'fill-opacity': 0.55, stroke: '#26324D', 'stroke-width': 0.9 }], // 왼쪽 안경알(정원)
        ['circle', { cx: 21.6, cy: 19.2, r: 4.9, fill: '#DCEBFF', 'fill-opacity': 0.55, stroke: '#26324D', 'stroke-width': 0.9 }], // 오른쪽 안경알(정원)
        ['rect', { x: 15, y: 18.45, width: 2, height: 0.8, rx: 0.4, fill: '#26324D' }], // 안경 코다리
        ['path', { d: 'M7.4 19.6L10.8 16.2', stroke: '#FFFFFF', 'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-opacity': 0.95 }], // 왼쪽 반사(굵은 줄)
        ['path', { d: 'M9.6 21.6L12.6 18.6', stroke: '#FFFFFF', 'stroke-width': 0.8, 'stroke-linecap': 'round', 'stroke-opacity': 0.95 }], // 왼쪽 반사(가는 줄)
        ['path', { d: 'M18.6 19.6L22 16.2', stroke: '#FFFFFF', 'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-opacity': 0.95 }], // 오른쪽 반사(굵은 줄)
        ['path', { d: 'M20.8 21.6L23.8 18.6', stroke: '#FFFFFF', 'stroke-width': 0.8, 'stroke-linecap': 'round', 'stroke-opacity': 0.95 }], // 오른쪽 반사(가는 줄)
      ],
    };
    const DEFAULT_AVATAR = 'robot';

    /** 답변 머리 그림. 모르는 이름이면 기본 그림 */
    function avatarIcon(kind) {
      const svg = document.createElementNS(SVG, 'svg');
      svg.setAttribute('viewBox', '0 0 32 32');
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('class', 'ca-robot');
      for (const [tag, attrs] of AVATARS[kind] ?? AVATARS[DEFAULT_AVATAR]) {
        const shape = document.createElementNS(SVG, tag);
        for (const [k, v] of Object.entries(attrs)) shape.setAttribute(k, String(v));
        svg.append(shape);
      }
      return svg;
    }

    // ───────────── DOM 도우미 ─────────────
    /** @param {string} tag @param {string} [cls] @param {string} [text] @returns {HTMLElement} */
    function el(tag, cls, text) {
      const e = document.createElement(tag);
      if (cls) e.className = cls;
      if (text !== undefined) e.textContent = text;
      return e;
    }

    /**
     * @param {string} cls @param {string} [label] @param {string} [iconName] @param {string} [title]
     * @returns {HTMLButtonElement}
     */
    function button(cls, label, iconName, title) {
      const b = /** @type {HTMLButtonElement} */ (el('button', cls));
      b.type = 'button';
      if (iconName) b.append(icon(iconName));
      if (label !== undefined) b.append(el('span', 'ca-btn-label', label));
      if (title) {
        b.title = title;
        b.setAttribute('aria-label', title);
      }
      return b;
    }

    /** 클립보드 복사는 호스트에 맡긴다(웹뷰마다 권한이 달라서). @param {string} text */
    function copyText(text) {
      if (host.kind === 'none') void navigator.clipboard?.writeText(text);
      else host.post({ type: 'copy', text });
    }

    /**
     * 파일 이름(굵게)과 폴더(흐리게). 이름 바꾸기면 "옛 이름 → 새 이름", 폴더가 다르면 폴더도 화살표로.
     * @param {HTMLElement} box @param {string} path @param {string | undefined} to @param {string} nameCls @param {string} dirCls
     */
    function appendPathLabel(box, path, to, nameCls, dirCls) {
      const split = (/** @type {string} */ p) => {
        const i = p.lastIndexOf('/');
        return { name: p.slice(i + 1), dir: i > 0 ? p.slice(0, i) : '' };
      };
      const a = split(path);
      if (!to) {
        box.append(el('span', nameCls, a.name));
        if (a.dir) box.append(el('span', dirCls, a.dir));
        return;
      }
      const b = split(to);
      box.append(el('span', nameCls, a.name === b.name ? a.name : `${a.name} → ${b.name}`));
      const dir = a.dir === b.dir ? a.dir : `${a.dir || '.'} → ${b.dir || '.'}`;
      if (dir) box.append(el('span', dirCls, dir));
    }

    /** 1234 → 1K, 1234567 → 1.2M @param {number} n */
    function compact(n) {
      if (!Number.isFinite(n)) return '?';
      if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
      if (n >= 1e3) return `${Math.round(n / 1e3)}K`;
      return String(n);
    }

    /** 아는 그림 이름인지(설정 codeAgent.agentAvatar) @param {unknown} name */
    const isAvatar = (name) => typeof name === 'string' && Object.hasOwn(AVATARS, name);

    return { host, SVG, icon, avatarIcon, isAvatar, DEFAULT_AVATAR, el, button, copyText, appendPathLabel, compact };
  }

  return { create };
});
