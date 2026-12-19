// @ts-check
// 정책 기반 코드 에이전트 채팅 화면. IDE에 의존하지 않는다: VS Code 웹뷰와 이클립스(SWT Browser)에서 같은 파일을 쓴다.
// 화면은 <div id="app"> 안에 전부 이 스크립트가 만든다. 호스트와는 메시지만 주고받는다(규격: docs/webview-protocol.md).
// 모델 출력은 markdown.js로 요소를 하나씩 만들어 그린다(HTML 문자열을 끼워 넣지 않는다).
(function () {
  'use strict';

  /** @type {any} */
  const w = window;
  const MD = w.CodeAgentMarkdown;
  /** 코드 하이라이터(highlight.js). 없으면 칠하지 않는다. */
  const HL = w.CodeAgentHighlight ?? null;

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
    bolt: ['M9.2 1.8 3.8 9h4l-1 5.2L12.2 7h-4Z'],
    tool: ['M9.8 3.2a3 3 0 0 0 3 4.1l-5.5 5.5a1.5 1.5 0 0 1-2.1-2.1l5.5-5.5a3 3 0 0 0-.9-2Z'],
    book: ['M3 3.2h4a1.5 1.5 0 0 1 1 .4v9.6a1.5 1.5 0 0 0-1-.4H3Z', 'M13 3.2H9a1.5 1.5 0 0 0-1 .4v9.6a1.5 1.5 0 0 1 1-.4h4Z'],
    plug: ['M6 2.5v3', 'M10 2.5v3', 'M4.5 5.5h7v2.5a3.5 3.5 0 0 1-7 0Z', 'M8 11.5v2'],
    at: ['M8 10.3a2.3 2.3 0 1 0 0-4.6 2.3 2.3 0 0 0 0 4.6Z', 'M10.3 5.9v3.2a1.6 1.6 0 0 0 3.2 0V8a5.5 5.5 0 1 0-2.2 4.4'],
    circle: ['M8 12.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9Z'],
    dot: ['M8 12.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9Z', 'M8 9.6a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2Z'],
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

  const mdOptions = {
    onLink: (/** @type {string} */ href) => host.post({ type: 'openLink', url: href }),
    onCopy: copyText,
    fileRef: MD.fileRef,
    onFile: (/** @type {string} */ path, /** @type {number|undefined} */ line) => host.post({ type: 'openFile', path, line }),
    highlight: HL ? (/** @type {string} */ code, /** @type {string} */ lang) => HL.highlight(code, lang) : undefined,
  };

  // ───────────── 뼈대 ─────────────
  const app = document.getElementById('app') ?? document.body;
  app.classList.add('ca-app');

  const header = el('header', 'ca-header');
  // 대화 제목. 누르면 대화 목록이 내려온다. 호스트가 'session'을 보내야 나타난다(대화 목록이 없는 호스트에서는 숨김).
  const titleBtn = button('ca-title-btn');
  titleBtn.hidden = true;
  titleBtn.setAttribute('aria-haspopup', 'dialog');
  titleBtn.setAttribute('aria-expanded', 'false');
  const titleText = el('span', 'ca-title', '새 대화');
  titleBtn.append(titleText, icon('chevronDown', 'ca-title-chevron'));
  const conn = el('div', 'ca-conn');
  const dot = el('span', 'ca-dot');
  const modelEl = el('span', 'ca-model', '연결 전');
  const rateEl = el('span', 'ca-rate');
  conn.append(dot, modelEl, rateEl);
  const headerActions = el('div', 'ca-header-actions');
  const diagnoseBtn = button('ca-icon-btn', undefined, 'pulse', '연결 확인');
  const newChatBtn = button('ca-icon-btn', undefined, 'plus', '새 대화');
  headerActions.append(diagnoseBtn, newChatBtn);
  header.append(titleBtn, conn, headerActions);

  // 채팅 / 실행 기록 탭. 호스트가 'session'을 보내야 나타난다(실행 기록을 지원하는 호스트).
  const tabs = el('div', 'ca-tabs');
  tabs.setAttribute('role', 'tablist');
  tabs.hidden = true;
  const chatTab = button('ca-tab', '채팅');
  const runTab = button('ca-tab', '실행 기록');
  for (const [b, id] of /** @type {[HTMLButtonElement, string][]} */ ([[chatTab, 'chat'], [runTab, 'runlog']])) {
    b.setAttribute('role', 'tab');
    b.dataset.view = id;
  }
  tabs.append(chatTab, runTab);

  // 실행 기록: 모델에 보낸 요청과 받은 응답, 툴 실행을 순서대로. 요청의 전체 프롬프트는 펼칠 때 호스트에서 받는다.
  const runView = el('section', 'ca-runlog');
  runView.setAttribute('role', 'tabpanel');
  runView.setAttribute('aria-label', '실행 기록');
  const rlSummary = el('div', 'ca-rl-summary');
  const rlList = el('div', 'ca-rl-list');
  runView.append(rlSummary, rlList);

  // 대화 목록. 머리줄 아래로 내려와 대화 위를 덮는다.
  const sessionsPanel = el('div', 'ca-sessions');
  sessionsPanel.hidden = true;
  sessionsPanel.setAttribute('role', 'dialog');
  sessionsPanel.setAttribute('aria-label', '대화 목록');
  const sSearchWrap = el('label', 'ca-sessions-search');
  const sSearch = /** @type {HTMLInputElement} */ (el('input'));
  sSearch.type = 'search';
  sSearch.placeholder = '대화 검색';
  sSearch.setAttribute('aria-label', '대화 검색');
  sSearchWrap.append(icon('search'), sSearch);
  const sConfirm = el('div', 'ca-sessions-confirm');
  sConfirm.hidden = true;
  const sList = el('div', 'ca-sessions-list');
  const sFoot = el('div', 'ca-sessions-foot');
  sessionsPanel.append(sSearchWrap, sConfirm, sList, sFoot);

  const body = el('div', 'ca-body');
  const log = el('main', 'ca-log');
  log.setAttribute('role', 'log');
  log.setAttribute('aria-live', 'polite');
  const jumpBtn = button('ca-jump', '최신 메시지', 'down');
  jumpBtn.hidden = true;
  body.append(log, jumpBtn);

  const changes = el('section', 'ca-changes');
  changes.hidden = true;
  const changesHead = el('div', 'ca-changes-head');
  const changesToggle = button('ca-changes-toggle', undefined, 'chevron');
  const changesTitle = el('span', 'ca-changes-title', '변경 세트');
  const changesCount = el('span', 'ca-count');
  changesToggle.append(changesTitle, changesCount);
  const applyAllBtn = button('ca-text-btn', '모두 적용', undefined, '적용하지 않은 수정 제안을 모두 편집기에 반영');
  changesHead.append(changesToggle, applyAllBtn);
  const changeList = el('ul', 'ca-changes-list');
  changes.append(changesHead, changeList);

  const composer = el('footer', 'ca-composer');
  const inputWrap = el('div', 'ca-input');
  const input = /** @type {HTMLTextAreaElement} */ (el('textarea'));
  input.rows = 1;
  input.placeholder = '무엇을 찾아보거나 고칠까요?';
  input.setAttribute('aria-label', '메시지');
  const inputBar = el('div', 'ca-input-bar');
  const hint = el('span', 'ca-hint', 'Enter 보내기 · Shift+Enter 줄바꿈');
  const stopBtn = button('ca-stop', '중단', 'stop', '응답 중단');
  stopBtn.hidden = true;
  const sendBtn = button('ca-send', undefined, 'send', '보내기');
  sendBtn.disabled = true;
  // 대화 압축 스위치. 호스트가 'compression'을 보내야 나타난다(지원하지 않는 호스트에서는 숨김).
  const compressBtn = /** @type {HTMLButtonElement} */ (el('button', 'ca-compress'));
  compressBtn.type = 'button';
  compressBtn.setAttribute('role', 'switch');
  compressBtn.hidden = true;
  compressBtn.append(el('span', 'ca-switch'), el('span', 'ca-compress-label', '대화 압축'));
  // @ 파일 참조. 누르면 입력창에 @를 넣고 워크스페이스 파일 고르기 목록을 연다(업로드가 아니라 내용을 질문에 붙인다).
  const attachBtn = button('ca-attach', undefined, 'at', '파일 참조 (@)');
  // 컨텍스트 사용량: 지금 대화가 모델 컨텍스트를 몇 % 쓰는지. 호스트가 contextUsage를 보내야 나타난다.
  const ctxUsage = el('span', 'ca-ctx-usage');
  ctxUsage.hidden = true;
  const ctxRing = document.createElementNS(SVG, 'svg');
  ctxRing.setAttribute('viewBox', '0 0 16 16');
  ctxRing.setAttribute('aria-hidden', 'true');
  ctxRing.setAttribute('class', 'ca-ctx-ring');
  const CTX_R = 6;
  const CTX_LEN = 2 * Math.PI * CTX_R;
  const ctxTrack = document.createElementNS(SVG, 'circle');
  const ctxFill = document.createElementNS(SVG, 'circle');
  for (const [c, cls] of [[ctxTrack, 'ca-ctx-track'], [ctxFill, 'ca-ctx-fill']]) {
    c.setAttribute('cx', '8');
    c.setAttribute('cy', '8');
    c.setAttribute('r', String(CTX_R));
    c.setAttribute('class', cls);
    ctxRing.append(c);
  }
  const ctxText = el('span', 'ca-ctx-text');
  ctxUsage.append(ctxRing, ctxText);
  // 작업 모드(제안만·검토·자동). 호스트가 editMode를 보내야 나타난다. 누르면 고르는 목록이 뜬다.
  const modeBtn = /** @type {HTMLButtonElement} */ (el('button', 'ca-mode'));
  modeBtn.type = 'button';
  modeBtn.hidden = true;
  modeBtn.setAttribute('aria-haspopup', 'menu');
  modeBtn.setAttribute('aria-expanded', 'false');
  const modeMenu = el('div', 'ca-mode-menu');
  modeMenu.hidden = true;
  modeMenu.setAttribute('role', 'menu');
  modeMenu.setAttribute('aria-label', '작업 모드');
  inputBar.append(compressBtn, attachBtn, modeBtn, hint, ctxUsage, stopBtn, sendBtn);
  // @ 고르기 목록(입력창 위에 뜬다)
  const picker = el('div', 'ca-picker');
  picker.hidden = true;
  picker.setAttribute('role', 'listbox');
  picker.setAttribute('aria-label', '참조할 파일');
  // 첨부한 파일 칩
  const attachRow = el('span', 'ca-attach-list');
  // 지금 보고 있는 파일. 질문과 함께 보내고, ×로 이번 질문에서만 뺀다.
  const ctxRow = el('div', 'ca-context');
  ctxRow.hidden = true;
  const ctxChip = el('span', 'ca-ctx-chip');
  const ctxName = el('span', 'ca-ctx-name');
  const ctxLoc = el('span', 'ca-ctx-loc');
  const ctxSel = el('span', 'ca-ctx-sel', '선택');
  const ctxToggle = button('ca-ctx-toggle', undefined, 'x', '이번 질문에서 빼기');
  ctxChip.append(icon('file'), ctxName, ctxLoc, ctxSel, ctxToggle);
  ctxRow.append(ctxChip, attachRow);
  inputWrap.append(picker, modeMenu, ctxRow, input, inputBar);
  composer.append(inputWrap);

  // 할 일 목록(모델이 todo_write로 적은 것). 입력창 바로 위에 고정해 진행 상황을 보인다.
  const todoBox = el('section', 'ca-todos');
  todoBox.hidden = true;
  todoBox.setAttribute('aria-label', '할 일');
  const todoToggle = button('ca-changes-toggle', undefined, 'chevron');
  const todoCount = el('span', 'ca-count');
  todoToggle.append(el('span', undefined, '할 일'), todoCount);
  const todoList = el('ul', 'ca-todo-list');
  todoBox.append(todoToggle, todoList);

  app.replaceChildren(header, tabs, sessionsPanel, body, runView, changes, todoBox, composer);

  // ───────────── 상태 ─────────────
  const state = {
    busy: false,
    connected: false,
    /** @type {string[]} */
    sent: [],
    historyIndex: -1,
    /** @type {{path: string, line: number, endLine?: number, selected: boolean} | null} 지금 보고 있는 파일 */
    ctxFile: null,
    /** 이번 질문에서 뺐는지(보내면 다시 넣는다) */
    ctxOff: false,
    /** 대화 압축 설정(호스트가 알려 준 값) */
    compression: false,
    /** @로 붙인 파일(워크스페이스 기준 경로) */
    /** @type {string[]} */
    attachments: [],
    /** 모델이 적은 할 일 목록 @type {{text: string, status: string}[]} */
    todos: [],
    todosOpen: true,
    suggestions: [
      '이 프로젝트 구조를 설명해줘',
      'AGENTS.md를 읽고 빌드·테스트 방법을 알려줘',
      '예외 처리가 빠진 곳을 찾아줘',
      'TODO 주석을 모두 찾아 정리해줘',
    ],
    emptyTitle: '무엇을 도와드릴까요?',
    /** 답변 머리의 이름. 비면 DEFAULT_AGENT_NAME (호스트가 agent 메시지로 바꿈) */
    agentName: '',
    /** 답변 머리의 그림 이름(AVATARS의 키) */
    agentAvatar: DEFAULT_AVATAR,
    emptyText: '워크스페이스 코드를 찾아보고 고칠 내용을 제안합니다. 읽기 전용 파일은 체크아웃한 뒤에 반영합니다.',
  };

  /**
   * 질문 하나에 대한 응답 묶음.
   * @typedef {{ root: HTMLElement, body: HTMLElement, foot: HTMLElement, started: number, tokens: number,
   *   texts: {raw: string, el: HTMLElement}[], text: {raw: string, el: HTMLElement} | null,
   *   steps: HTMLElement | null, typing: HTMLElement | null }} Turn
   */
  /** @type {Turn | null} */
  let turn = null;
  /** @type {Map<string, HTMLElement>} */
  const steps = new Map();
  /** @type {Map<string, HTMLElement>} */
  const cards = new Map();

  // ───────────── 스크롤 ─────────────
  // 맨 아래를 따라가다가, 사용자가 위로 올리면 멈추고 '최신 메시지' 버튼을 띄운다.
  // 내용이 늘어나는 사이에 생기는 스크롤 이벤트를 사용자 스크롤로 보지 않도록 마지막 자동 위치와 비교한다.
  let stick = true;
  let autoTop = 0;
  log.addEventListener('scroll', () => {
    if (log.scrollHeight - log.scrollTop - log.clientHeight < 40) stick = true;
    else if (log.scrollTop < autoTop - 4) stick = false;
    if (stick) jumpBtn.hidden = true;
  });
  jumpBtn.addEventListener('click', () => {
    stick = true;
    log.scrollTo({ top: log.scrollHeight, behavior: 'smooth' });
    jumpBtn.hidden = true;
  });
  let scrollQueued = false;
  function followBottom() {
    if (scrollQueued) return;
    scrollQueued = true;
    requestAnimationFrame(() => {
      scrollQueued = false;
      if (stick) {
        log.scrollTop = log.scrollHeight;
        autoTop = log.scrollTop;
      } else jumpBtn.hidden = false;
    });
  }

  const DEFAULT_AGENT_NAME = '정책 기반 코드 에이전트';
  const agentName = () => state.agentName || DEFAULT_AGENT_NAME;

  // ───────────── 빈 화면 ─────────────
  function renderEmpty() {
    const empty = el('div', 'ca-empty');
    const mark = el('div', 'ca-empty-mark');
    mark.append(avatarIcon(state.agentAvatar));
    const chips = el('div', 'ca-suggest');
    for (const s of state.suggestions) {
      const chip = button('ca-chip', s);
      chip.addEventListener('click', () => submit(s));
      chips.append(chip);
    }
    empty.append(mark, el('div', 'ca-empty-title', state.emptyTitle), el('div', 'ca-empty-text', state.emptyText), chips);
    log.replaceChildren(empty);
  }

  function clearEmpty() {
    log.querySelector('.ca-empty')?.remove();
  }

  // ───────────── 응답(턴) ─────────────
  /** 파일 이름과 줄(:12 또는 :12–16) @param {{path: string, line: number, endLine?: number}} f */
  function fileLoc(f) {
    return {
      name: f.path.slice(f.path.lastIndexOf('/') + 1),
      loc: `:${f.line}${f.endLine ? `–${f.endLine}` : ''}`,
    };
  }

  /**
   * @param {string} text
   * @param {{path: string, line: number, endLine?: number, selected?: boolean} | undefined} [ctx] 질문과 함께 보낸 파일
   * @param {unknown} [attachments] @로 붙인 파일 경로
   */
  function addUser(text, ctx, attachments, turnNo) {
    clearEmpty();
    finishTurn();
    const row = el('div', 'ca-turn ca-turn-user');
    const bubble = el('div', 'ca-bubble', text);
    if (typeof turnNo === 'number') {
      // 이 질문 전으로 되돌리기(파일과 대화). 말풍선에 마우스를 올리면 보인다.
      const line = el('div', 'ca-user-line');
      const undo = button('ca-icon-btn ca-user-undo', undefined, 'undo', '이 질문 전으로 되돌리기');
      undo.addEventListener('click', () => confirmRewind(row, turnNo));
      line.append(undo, bubble);
      row.append(line);
    } else {
      row.append(bubble);
    }
    for (const p of Array.isArray(attachments) ? attachments.filter((x) => typeof x === 'string') : []) {
      const tag = button('ca-user-ctx', undefined, 'at', `${p} 열기`);
      tag.title = `첨부한 파일: ${p}`;
      tag.append(el('span', 'ca-ctx-name', p.slice(p.lastIndexOf('/') + 1)));
      tag.addEventListener('click', () => host.post({ type: 'openFile', path: p, line: 1 }));
      row.append(tag);
    }
    if (ctx && typeof ctx.path === 'string') {
      const { name, loc } = fileLoc(ctx);
      const tag = button('ca-user-ctx', undefined, 'file', `${ctx.path} 열기`);
      tag.title = `함께 보낸 파일: ${ctx.path}${ctx.selected ? ' (선택한 부분 포함)' : ''}`;
      tag.append(el('span', 'ca-ctx-name', name), el('span', 'ca-ctx-loc', loc));
      if (ctx.selected) tag.append(el('span', 'ca-ctx-sel', '선택'));
      tag.addEventListener('click', () => host.post({ type: 'openFile', path: ctx.path, line: ctx.line }));
      row.append(tag);
    }
    log.append(row);

    const root = el('div', 'ca-turn ca-turn-agent');
    const head = el('div', 'ca-agent-head');
    const avatar = el('span', 'ca-avatar');
    avatar.append(avatarIcon(state.agentAvatar));
    head.append(avatar, el('span', 'ca-agent-name', agentName()));
    const bodyEl = el('div', 'ca-agent-body');
    const foot = el('div', 'ca-agent-foot');
    foot.hidden = true;
    root.append(head, bodyEl, foot);
    log.append(root);
    turn = { root, body: bodyEl, foot, started: Date.now(), tokens: 0, texts: [], text: null, steps: null, typing: null };
    stick = true;
    followBottom();
  }

  /** 되돌리기 전에 그 질문 아래에서 한 번 더 묻는다. @param {HTMLElement} row @param {number} turnNo */
  function confirmRewind(row, turnNo) {
    if (row.querySelector('.ca-rewind-confirm')) return;
    const box = el('div', 'ca-rewind-confirm');
    box.append(
      el(
        'span',
        undefined,
        state.busy
          ? '답변 중에는 되돌릴 수 없습니다. 멈춘 뒤 다시 누르세요.'
          : '이 질문과 그 뒤 대화를 지우고, 그동안 에이전트가 바꾼 파일을 되돌립니다. 질문은 입력창으로 돌아옵니다.',
      ),
    );
    const actions = el('div', 'ca-session-confirm-actions');
    const no = button('ca-btn ca-btn-secondary ca-btn-small', state.busy ? '닫기' : '취소');
    if (!state.busy) {
      const yes = button('ca-btn ca-btn-danger ca-btn-small', '되돌리기');
      yes.addEventListener('click', () => {
        box.remove();
        host.post({ type: 'rewind', turn: turnNo });
      });
      actions.append(yes);
    }
    actions.append(no);
    no.addEventListener('click', () => box.remove());
    box.append(actions);
    row.append(box);
  }

  /** 응답이 아직 없을 때(오류·알림만 오는 경우)를 위한 자리 */
  function target() {
    return turn ? turn.body : log;
  }

  /** @param {HTMLElement} node */
  function append(node) {
    clearEmpty();
    hideTyping();
    // 카드·알림 뒤에 오는 툴은 새 단계 묶음으로(순서가 화면에 그대로 보이게)
    if (turn && !node.classList.contains('ca-steps')) turn.steps = null;
    target().append(node);
    followBottom();
    return node;
  }

  /** @param {string} label */
  function showTyping(label) {
    if (!turn) return;
    if (!turn.typing) {
      const t = el('div', 'ca-typing');
      const dots = el('span', 'ca-dots');
      dots.append(el('i'), el('i'), el('i'));
      t.append(dots, el('span', 'ca-typing-label'));
      turn.typing = t;
    }
    /** @type {HTMLElement} */ (turn.typing.querySelector('.ca-typing-label')).textContent = label;
    turn.body.append(turn.typing);
    followBottom();
  }

  function hideTyping() {
    turn?.typing?.remove();
  }

  /** @param {{raw: string, el: HTMLElement}} t */
  function paintText(t) {
    t.el.replaceChildren(MD.render(MD.parse(t.raw), mdOptions));
  }

  /** @type {Set<{raw: string, el: HTMLElement}>} */
  const dirty = new Set();
  let paintQueued = false;
  function schedulePaint() {
    if (paintQueued) return;
    paintQueued = true;
    requestAnimationFrame(() => {
      paintQueued = false;
      for (const t of dirty) paintText(t);
      dirty.clear();
      followBottom();
    });
  }

  /** @param {string} delta */
  function addDelta(delta) {
    if (!turn) addUser('');
    const tr = /** @type {Turn} */ (turn);
    if (!tr.text) {
      const t = { raw: '', el: el('div', 'ca-md') };
      tr.text = t;
      tr.texts.push(t);
      append(t.el);
    }
    hideTyping();
    tr.text.raw += delta;
    tr.text.el.classList.add('ca-streaming');
    dirty.add(tr.text);
    schedulePaint();
  }

  function endText() {
    if (!turn?.text) return;
    const t = turn.text;
    dirty.delete(t);
    t.el.classList.remove('ca-streaming');
    if (!t.raw.trim()) {
      t.el.remove();
      turn.texts = turn.texts.filter((x) => x !== t);
    } else paintText(t);
    turn.text = null;
  }

  /** 응답이 끝나면 아래에 복사·토큰·걸린 시간을 단다. @param {number} [ms] 호스트가 잰 걸린 시간 */
  function finishTurn(ms) {
    if (!turn) return;
    endText();
    hideTyping();
    const tr = turn;
    turn = null;
    if (!tr.body.childElementCount) {
      tr.root.remove();
      return;
    }
    const parts = [];
    const sec = Math.round((typeof ms === 'number' ? ms : Date.now() - tr.started) / 1000);
    if (sec > 0) parts.push(`${sec}초`);
    if (tr.tokens) parts.push(`${tr.tokens.toLocaleString()} 토큰`);
    tr.foot.replaceChildren();
    if (tr.texts.length) {
      const copy = button('ca-foot-btn', '복사', 'copy', '답변 복사');
      copy.addEventListener('click', () => {
        copyText(tr.texts.map((t) => t.raw.trim()).join('\n\n'));
        flash(copy, '복사됨');
      });
      tr.foot.append(copy);
    }
    if (parts.length) tr.foot.append(el('span', 'ca-foot-meta', parts.join(' · ')));
    tr.foot.hidden = tr.foot.childElementCount === 0;
  }

  /** @param {HTMLButtonElement} b @param {string} text */
  function flash(b, text) {
    const label = b.querySelector('.ca-btn-label');
    if (!label) return;
    const before = label.textContent;
    label.textContent = text;
    setTimeout(() => (label.textContent = before), 1500);
  }

  // ───────────── 툴 단계 ─────────────
  /** @param {string} raw */
  function parseArgs(raw) {
    try {
      const v = JSON.parse(raw || '{}');
      return v && typeof v === 'object' ? v : {};
    } catch {
      return {};
    }
  }

  /** @type {Record<string, {icon: string, label: string, target: (a: any) => string}>} */
  const TOOLS = {
    read_file: { icon: 'file', label: '읽기', target: (a) => `${a.path ?? ''}${a.offset ? ` · ${a.offset}행부터` : ''}` },
    glob: { icon: 'folder', label: '파일 찾기', target: (a) => a.pattern ?? '' },
    grep: {
      icon: 'search',
      label: '검색',
      target: (a) => `${a.pattern ?? ''}${a.glob ? ` · ${a.glob}` : a.path ? ` · ${a.path}` : ''}`,
    },
    plan_edits: { icon: 'list', label: '수정 계획', target: (a) => (Array.isArray(a.paths) ? `파일 ${a.paths.length}개` : '') },
    load_skill: { icon: 'book', label: '스킬 읽기', target: (a) => a.name ?? '' },
    edit_file: { icon: 'pencil', label: '수정', target: (a) => a.path ?? '' },
    write_file: { icon: 'filePlus', label: '새로 쓰기', target: (a) => a.path ?? '' },
    delete_file: { icon: 'trash', label: '삭제 제안', target: (a) => a.path ?? '' },
    rename_file: { icon: 'move', label: '이름 바꾸기 제안', target: (a) => `${a.from ?? ''} → ${a.to ?? ''}` },
    get_problems: { icon: 'warn', label: '문제 확인', target: (a) => a.path || '전체' },
    find_symbol: { icon: 'symbol', label: '심볼 찾기', target: (a) => a.query ?? '' },
    file_outline: { icon: 'list', label: '파일 개요', target: (a) => a.path ?? '' },
    go_to_definition: { icon: 'goto', label: '정의 찾기', target: (a) => `${a.symbol ?? ''} · ${a.path ?? ''}:${a.line ?? ''}` },
    find_references: { icon: 'search', label: '참조 찾기', target: (a) => `${a.symbol ?? ''} · ${a.path ?? ''}:${a.line ?? ''}` },
    open_file: { icon: 'open', label: '편집기에 열기', target: (a) => `${a.path ?? ''}${a.line ? `:${a.line}` : ''}` },
    explore: { icon: 'agent', label: '하위 에이전트', target: (a) => String(a.task ?? '').split('\n')[0].slice(0, 80) },
    todo_write: {
      icon: 'list',
      label: '할 일',
      target: (a) =>
        Array.isArray(a.items) ? `${a.items.filter((/** @type {any} */ t) => t?.status === 'done').length}/${a.items.length}` : '',
    },
  };

  /** @param {{id: string, name: string, args: string}} m */
  function addStep(m) {
    if (!turn) addUser('');
    const tr = /** @type {Turn} */ (turn);
    endText();
    if (!tr.steps) {
      const group = el('div', 'ca-steps');
      const more = button('ca-steps-more', '');
      more.hidden = true;
      more.addEventListener('click', () => {
        group.classList.toggle('ca-expanded');
        updateMore(group);
      });
      group.append(more, el('div', 'ca-steps-list'));
      tr.steps = group;
      append(group);
    }
    const args = parseArgs(m.args);
    // 서버(MCP) 툴: 이름은 호스트가 알려 준 title로, 대상은 첫 글자 인자로 보인다.
    const spec = TOOLS[m.name] ?? {
      icon: 'plug',
      label: status.toolLabels[m.name] ?? m.name,
      target: (/** @type {any} */ a) => String(Object.values(a).find((v) => typeof v === 'string') ?? ''),
    };
    const step = /** @type {HTMLDetailsElement} */ (el('details', 'ca-step ca-running'));
    const summary = el('summary');
    const state = el('span', 'ca-step-state');
    state.append(el('span', 'ca-spinner'));
    summary.append(state, icon(spec.icon, 'ca-step-icon'), el('span', 'ca-step-label', spec.label));
    const t = spec.target(args);
    if (t) summary.append(el('span', 'ca-step-target', t));
    summary.title = `${m.name} ${t}`;
    const detail = el('div', 'ca-step-detail');
    detail.append(el('div', 'ca-step-caption', '입력'), el('pre', undefined, prettyJson(m.args)));
    step.append(summary, detail);
    const item = el('div', 'ca-step-item');
    item.append(step);
    /** @type {HTMLElement} */ (tr.steps.querySelector('.ca-steps-list')).append(item);
    updateMore(tr.steps);
    steps.set(m.id, step);
    followBottom();
  }

  /**
   * 단계가 많으면 앞쪽을 접는다. 최근 3개와 수정 내용(diff)이 있는 단계는 늘 보인다.
   * 접을 것이 2개 이상일 때만 접는다(1개 접는 것은 의미가 없다).
   * @param {HTMLElement} group
   */
  function updateMore(group) {
    const items = [...group.querySelectorAll('.ca-step-item')];
    let old = items.slice(0, -3).filter((x) => !x.classList.contains('ca-has-diff'));
    if (old.length < 2) old = [];
    for (const x of items) x.classList.toggle('ca-old', old.includes(x));
    const hiddenCount = old.length;
    const more = /** @type {HTMLButtonElement} */ (group.querySelector('.ca-steps-more'));
    more.hidden = hiddenCount <= 0;
    /** @type {HTMLElement} */ (more.querySelector('.ca-btn-label')).textContent = group.classList.contains('ca-expanded')
      ? '이전 단계 접기'
      : `이전 단계 ${hiddenCount}개 더 보기`;
  }

  /** @param {string} raw */
  function prettyJson(raw) {
    try {
      return JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
      return raw;
    }
  }

  /** @param {{id: string, result: string, isError: boolean, diff?: any}} m */
  function endStep(m) {
    const step = steps.get(m.id);
    if (!step) return;
    step.classList.remove('ca-running');
    step.classList.add(m.isError ? 'ca-failed' : 'ca-done');
    const state = /** @type {HTMLElement} */ (step.querySelector('.ca-step-state'));
    state.replaceChildren(icon(m.isError ? 'x' : 'check'));
    const detail = /** @type {HTMLElement} */ (step.querySelector('.ca-step-detail'));
    detail.append(el('div', 'ca-step-caption', m.isError ? '오류' : '결과'), el('pre', undefined, m.result));
    if (m.isError) step.title = m.result.split('\n')[0];
    const d = m.diff;
    // 이름 바꾸기 제안은 줄이 없어 카드를 그리지 않는다(단계 줄에 옛 경로 → 새 경로가 보임).
    if (!m.isError && d && Array.isArray(d.hunks) && d.hunks.length) {
      /** @type {HTMLElement} */ (step.querySelector('summary')).append(diffStat(d, 'ca-step-stat'));
      const item = /** @type {HTMLElement} */ (step.parentElement);
      item.classList.add('ca-has-diff');
      item.append(renderDiff(d));
      const group = item.closest('.ca-steps');
      if (group) updateMore(/** @type {HTMLElement} */ (group));
      followBottom();
    }
  }

  // ───────────── 수정 내용(diff) ─────────────
  // 화면에 처음 보여 줄 줄 수. 넘으면 'N줄 더 보기'로 접는다.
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
    const file = button('ca-diff-file', undefined, d.deleted ? 'trash' : 'file', `${d.path} 열기`);
    appendPathLabel(file, d.path, undefined, 'ca-diff-name', 'ca-diff-dir');
    file.addEventListener('click', () => host.post({ type: 'openFile', path: d.path, line: firstChange?.b ?? firstChange?.a }));
    head.append(file, diffStat(d, 'ca-diff-stat'));
    if (d.isNew) head.append(el('span', 'ca-badge', '새 파일'));
    if (d.saved) {
      const b = el('span', 'ca-badge ca-badge-ok', '저장함');
      b.title = '작업 모드가 자동이라 반영하고 저장까지 했습니다';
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

  // ───────────── 카드(체크아웃) ─────────────
  /** @param {string} path */
  function fileButton(path) {
    const b = button('ca-file-link', path, 'file', `${path} 열기`);
    b.addEventListener('click', () => host.post({ type: 'openFile', path }));
    return b;
  }

  const CHECKOUT_RESULT = {
    continue: '체크아웃 완료, 계속 진행',
    detected: '체크아웃을 알아채고 계속 진행',
    suggest: '제안으로만 받음',
    timeout: '응답이 없어 제안으로만 받음',
  };

  /** @param {{id: string, paths: string[], retry: boolean, watching?: boolean}} m */
  function addCheckout(m) {
    const card = el('div', 'ca-card ca-card-warn');
    const head = el('div', 'ca-card-head');
    head.append(icon('lock'), el('span', undefined, m.retry ? '아직 읽기 전용인 파일이 있습니다' : '체크아웃이 필요합니다'));
    const text = el(
      'div',
      'ca-card-text',
      m.watching
        ? '아래 파일은 읽기 전용입니다. 형상관리에서 체크아웃하면 알아채고 바로 이어 갑니다. 체크아웃하지 않으면 수정 내용은 변경 세트에 제안으로만 쌓입니다.'
        : '아래 파일은 읽기 전용입니다. 형상관리에서 체크아웃한 뒤 계속을 누르세요. 체크아웃하지 않으면 수정 내용은 변경 세트에 제안으로만 쌓입니다.',
    );
    const files = el('div', 'ca-card-files');
    for (const p of m.paths) files.append(fileButton(p));
    const actions = el('div', 'ca-card-actions');
    const ok = button('ca-btn ca-btn-primary', '체크아웃 완료, 계속');
    const later = button('ca-btn ca-btn-secondary', '제안으로만 받기');
    ok.addEventListener('click', () => host.post({ type: 'checkout', id: m.id, answer: 'continue' }));
    later.addEventListener('click', () => host.post({ type: 'checkout', id: m.id, answer: 'suggest' }));
    actions.append(ok, later);
    card.append(head, text, files, actions);
    cards.set(m.id, card);
    append(card);
  }

  /** @param {{id: string, answer: string}} m */
  function resolveCheckout(m) {
    const card = cards.get(m.id);
    if (!card) return;
    card.classList.add('ca-resolved');
    const actions = card.querySelector('.ca-card-actions');
    const result = el('div', `ca-card-result ca-answer-${m.answer}`);
    result.append(icon(m.answer === 'continue' ? 'check' : 'info'));
    result.append(el('span', undefined, /** @type {any} */ (CHECKOUT_RESULT)[m.answer] ?? m.answer));
    actions?.replaceWith(result);
  }

  // ───────────── 알림·오류·진단 ─────────────
  /** @param {string} text */
  function addNotice(text) {
    const n = el('div', 'ca-notice');
    n.append(icon('info'), el('span', undefined, text));
    append(n);
  }

  /**
   * 대화 압축: 다음 턴부터 모델이 이번 턴을 무엇으로 기억하는지 답변 아래에 접어 둔다.
   * @param {{input?: string, output?: string, generated?: boolean}} m
   */
  function addMemory(m) {
    if (!turn) return;
    const box = /** @type {HTMLDetailsElement} */ (el('details', 'ca-memory'));
    const summary = el('summary');
    summary.append(icon('list'), el('span', undefined, '기억할 내용'));
    if (m.generated) summary.append(el('span', 'ca-memory-note', '자동 요약'));
    summary.title = m.generated
      ? '모델이 요약을 쓰지 않아 확장이 대신 만들었습니다. 다음 질문부터 이 턴은 이 내용으로만 보냅니다.'
      : '대화 압축: 다음 질문부터 이 턴은 원문 대신 이 내용으로만 보냅니다.';
    const body = el('div', 'ca-memory-body');
    for (const [label, text] of [['입력 요약', m.input], ['응답 요약', m.output]]) {
      if (!text) continue;
      const row = el('div', 'ca-memory-row');
      row.append(el('div', 'ca-step-caption', label), el('div', 'ca-memory-text', String(text)));
      body.append(row);
    }
    box.append(summary, body);
    turn.root.insertBefore(box, turn.foot);
    followBottom();
  }

  /**
   * 대화가 길어졌을 때 새 대화를 권한다.
   * @param {{tokens?: number, compression?: boolean}} m
   */
  function addSuggestNewChat(m) {
    const box = el('div', 'ca-suggest');
    const head = el('div', 'ca-suggest-text');
    const size = m.tokens ? `(이번 요청 약 ${compact(Number(m.tokens))} 토큰)` : '';
    const text = m.compression
      ? `대화가 길어졌습니다${size}. 새 대화를 시작하면 더 빠르고 사용량도 줄어듭니다.`
      : `대화가 길어졌습니다${size}. 질문마다 지난 대화를 모두 다시 보내서 느려지고 사용량도 많아집니다. 이어지는 작업이 아니면 새 대화를 시작하세요.`;
    head.append(icon('info'), el('span', undefined, text));
    const actions = el('div', 'ca-suggest-actions');
    const fresh = button('ca-btn ca-btn-small', '새 대화 시작', 'plus');
    fresh.addEventListener('click', () => host.post({ type: 'newChat' }));
    actions.append(fresh);
    if (!m.compression) {
      const on = button('ca-btn ca-btn-secondary ca-btn-small', '대화 압축 켜기', undefined, '다음 질문부터 지난 턴은 질문과 요약만 보냅니다');
      on.addEventListener('click', () => {
        host.post({ type: 'setCompression', on: true });
        on.disabled = true;
      });
      actions.append(on);
    }
    box.append(head, actions);
    append(box);
  }

  /** @type {Record<string, string>} */
  const ERROR_ACTIONS = { openSettings: '설정 열기', setToken: 'API 토큰 설정', newChat: '새 대화 시작' };

  /** @param {{text: string, action?: string}} m */
  function addError(m) {
    const box = el('div', 'ca-error');
    const head = el('div', 'ca-error-text');
    head.append(icon('warn'), el('span', undefined, m.text));
    box.append(head);
    if (m.action && ERROR_ACTIONS[m.action]) {
      // 버튼 이름은 호스트가 줄 수 있다(인증 방식에 따라 "API 토큰 설정", "다시 로그인" 등).
      const label = typeof m.label === 'string' && m.label ? m.label : ERROR_ACTIONS[m.action];
      const b = button('ca-btn ca-btn-secondary ca-btn-small', label);
      b.addEventListener('click', () => host.post({ type: m.action, ...(typeof m.query === 'string' ? { query: m.query } : {}) }));
      box.append(b);
    }
    append(box);
  }

  /** @param {string} text */
  function addDiag(text) {
    const box = el('div', 'ca-diag');
    const [title, ...lines] = text.split('\n');
    const head = el('div', 'ca-diag-head');
    head.append(icon('pulse'), el('span', undefined, title));
    box.append(head);
    const list = el('div', 'ca-diag-lines');
    for (const line of lines) {
      const ok = line.startsWith('✓');
      const fail = line.startsWith('✗');
      const row = el('div', `ca-diag-line${ok ? ' ok' : fail ? ' fail' : ' info'}`);
      if (ok || fail) row.append(icon(ok ? 'check' : 'x'), el('span', undefined, line.slice(1).trim()));
      else row.append(el('span', undefined, line.trim()));
      list.append(row);
    }
    box.append(list);
    clearEmpty();
    log.append(box);
    followBottom();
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

  // ───────────── 변경 세트 ─────────────
  /** @param {{status: string, isNew: boolean, suggested?: boolean, saved?: boolean, discarded?: boolean}} c */
  function editLabel(c) {
    if (c.status === 'conflict') return '충돌';
    if (c.status === 'pending') return c.isNew ? '새 파일 제안' : c.suggested ? '제안' : '체크아웃 대기';
    if (c.discarded) return '버려짐';
    if (c.isNew) return c.saved ? '새 파일' : '새 파일 · 저장 전';
    return c.saved ? '저장함' : '저장 전';
  }
  /** 삭제·이름 바꾸기 제안의 상태 이름 */
  const OP_LABEL = {
    delete: { pending: '삭제 제안', applied: '지움', conflict: '충돌' },
    rename: { pending: '이름 바꾸기 제안', applied: '옮김', conflict: '충돌' },
  };
  const APPLY_TITLE = {
    edit: '편집기에 반영합니다. 읽기 전용 파일이면 체크아웃한 뒤 누르세요',
    delete: '파일을 지웁니다(VS Code 설정에 따라 휴지통으로). 읽기 전용이면 지우지 않습니다',
    rename: '파일을 새 경로로 옮깁니다. 읽기 전용이면 옮기지 않습니다',
  };
  let changesOpen = true;
  changesToggle.addEventListener('click', () => {
    changesOpen = !changesOpen;
    changes.classList.toggle('ca-collapsed', !changesOpen);
  });
  applyAllBtn.addEventListener('click', () => host.post({ type: 'applyAll' }));

  /** @param {{rel: string, status: 'applied'|'pending'|'conflict', isNew: boolean, kind?: 'edit'|'delete'|'rename', to?: string, suggested?: boolean, saved?: boolean, discarded?: boolean}[]} items */
  function renderChanges(items) {
    changeList.replaceChildren();
    changes.hidden = items.length === 0;
    changesCount.textContent = String(items.length);
    // 모두 적용은 수정 제안만(삭제·이름 바꾸기는 하나씩 확인하고 적용)
    applyAllBtn.hidden = !items.some((c) => c.status === 'pending' && (c.kind ?? 'edit') === 'edit');
    for (const c of items) {
      const kind = c.kind ?? 'edit';
      const li = el('li', `ca-change ca-change-${c.status} ca-change-${kind}`);
      const name = button('ca-change-name', undefined, undefined, kind === 'rename' && c.to ? `${c.rel} → ${c.to}` : `${c.rel} 열기`);
      appendPathLabel(name, c.rel, kind === 'rename' ? c.to : undefined, 'ca-change-file', 'ca-change-dir');
      name.addEventListener('click', () => host.post({ type: 'open', rel: c.rel }));
      const label = kind === 'edit' ? editLabel(c) : OP_LABEL[kind][c.status];
      const badge = el('span', `ca-badge${kind !== 'edit' && c.status === 'pending' ? ' ca-badge-warn' : ''}${kind === 'edit' && c.saved ? ' ca-badge-ok' : ''}`, label);
      if (kind === 'edit' && c.discarded) {
        badge.classList.add('ca-badge-warn');
        badge.title = '에이전트의 수정을 저장하지 않고 닫았거나 되돌려서 파일에 반영되지 않았습니다';
      }
      const actions = el('span', 'ca-change-actions');
      // 적용 전 이름 바꾸기는 내용이 같아 비교할 것이 없다(이름을 누르면 열림).
      if (!(kind === 'rename' && c.status !== 'applied')) {
        const diff = button('ca-text-btn', '비교');
        diff.addEventListener('click', () => host.post({ type: 'diff', rel: c.rel }));
        actions.append(diff);
      }
      if (c.status === 'pending') {
        const apply = button('ca-text-btn', '적용', undefined, APPLY_TITLE[kind]);
        apply.addEventListener('click', () => host.post({ type: 'apply', rel: c.rel }));
        actions.append(apply);
      }
      if (c.status !== 'applied') {
        const discard = button('ca-text-btn ca-danger', '버리기');
        discard.addEventListener('click', () => host.post({ type: 'discard', rel: c.rel }));
        actions.append(discard);
      }
      li.append(el('span', 'ca-change-dot'), name, badge, actions);
      changeList.append(li);
    }
  }

  // ───────────── 머리줄 ─────────────
  /** 182000 → 182K @param {number} n */
  /**
   * 입력창 아래 "컨텍스트 N%". tokens는 지금 대화의 크기(마지막 요청의 입력+출력), size는 세션 한도(0이면 모름),
   * source는 한도의 출처(policy: 정책, setting: 설정, model: 모델 크기).
   * @param {number} tokens @param {number} size @param {string} [source]
   */
  function renderContextUsage(tokens, size, source) {
    ctxUsage.hidden = !(tokens > 0);
    if (ctxUsage.hidden) return;
    let label;
    if (size > 0) {
      const pct = Math.min(100, (tokens / size) * 100);
      const shown = pct > 0 && pct < 1 ? '1% 미만' : `${Math.round(pct)}%`;
      ctxText.textContent = pct > 0 && pct < 1 ? '<1%' : `${Math.round(pct)}%`;
      ctxFill.setAttribute('stroke-dasharray', `${(CTX_LEN * pct) / 100} ${CTX_LEN}`);
      ctxRing.style.display = '';
      ctxUsage.classList.toggle('ca-ctx-high', pct >= 80);
      const of = source === 'policy' ? '정책이 정한 세션 한도' : source === 'setting' ? '설정한 세션 한도' : '모델 컨텍스트';
      label = `이 대화가 ${of} 중 ${shown} 사용 중 (${tokens.toLocaleString()} / ${size.toLocaleString()} 토큰)`;
      if (pct >= 100) label += '. 한도에 닿아 새 대화를 시작해야 합니다.';
    } else {
      ctxText.textContent = `${compact(tokens)} 토큰`;
      ctxRing.style.display = 'none';
      ctxUsage.classList.remove('ca-ctx-high');
      label = `지금 대화 크기 ${tokens.toLocaleString()} 토큰. 모델의 컨텍스트 크기를 몰라 %는 보이지 않습니다.`;
    }
    ctxUsage.title = label;
    ctxUsage.setAttribute('aria-label', label);
  }

  function compact(n) {
    if (!Number.isFinite(n)) return '?';
    if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
    if (n >= 1e3) return `${Math.round(n / 1e3)}K`;
    return String(n);
  }

  /** @type {{model: string, source: string, rate: string, toolLabels: Record<string, string>}} */
  const status = { model: '', source: '', rate: '', toolLabels: {} };
  function renderStatus() {
    modelEl.textContent = status.model || '연결 전';
    rateEl.textContent = status.rate;
    conn.title =
      [status.model, status.source, status.rate && `남은 한도: ${status.rate}`].filter(Boolean).join('\n') ||
      '아직 서버에 연결하지 않았습니다';
    dot.className = `ca-dot${state.busy ? ' ca-busy' : state.connected ? ' ca-online' : ''}`;
  }

  diagnoseBtn.addEventListener('click', () => {
    diagnoseBtn.disabled = true;
    diagnoseBtn.classList.add('ca-working');
    host.post({ type: 'diagnose' });
  });
  newChatBtn.addEventListener('click', () => host.post({ type: 'newChat' }));

  // ───────────── 입력 ─────────────
  function autosize() {
    sendBtn.disabled = state.busy || !input.value.trim();
    // 숨어 있으면(실행 기록 탭) 높이가 0으로 재진다. 채팅 탭으로 돌아올 때 다시 잰다.
    if (!input.offsetParent) return;
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 200)}px`;
  }

  /** @param {string} text */
  function submit(text) {
    const t = text.trim();
    if (!t || state.busy) return;
    host.post({ type: 'send', text: t, context: !!state.ctxFile && !state.ctxOff, attachments: [...state.attachments] });
    state.ctxOff = false;
    state.attachments = [];
    closePicker();
    renderContext();
    state.sent.push(t);
    state.historyIndex = -1;
    input.value = '';
    autosize();
  }

  function renderContext() {
    const f = state.ctxFile;
    renderAttachments();
    ctxRow.hidden = !f && !state.attachments.length;
    ctxChip.hidden = !f;
    if (!f) return;
    const { name, loc } = fileLoc(f);
    ctxName.textContent = name;
    ctxLoc.textContent = loc;
    ctxSel.hidden = !f.selected;
    ctxChip.classList.toggle('ca-ctx-off', state.ctxOff);
    ctxChip.title = state.ctxOff
      ? `${f.path}\n이번 질문에는 넣지 않습니다.`
      : `${f.path}\n질문과 함께 보냅니다: 경로, ${f.selected ? '선택한 부분(50줄까지)' : '커서 줄'}`;
    const label = state.ctxOff ? '다시 넣기' : '이번 질문에서 빼기';
    ctxToggle.replaceChildren(icon(state.ctxOff ? 'plus' : 'x'));
    ctxToggle.title = label;
    ctxToggle.setAttribute('aria-label', label);
  }

  function renderCompression() {
    compressBtn.hidden = false;
    compressBtn.classList.toggle('ca-on', state.compression);
    compressBtn.setAttribute('aria-checked', String(state.compression));
    compressBtn.title = state.compression
      ? '대화 압축 켜짐: 지난 턴은 질문과 요약만 보냅니다(답변 아래 "기억할 내용"). 누르면 끕니다.'
      : '대화 압축 꺼짐: 질문마다 지난 대화를 모두 다시 보냅니다. 누르면 켭니다(다음 질문부터 적용).';
  }

  compressBtn.addEventListener('click', () => host.post({ type: 'setCompression', on: !state.compression }));

  // ───────────── 작업 모드 ─────────────
  /** 모드 순서(뒤로 갈수록 개발자 확인 없이 더 많이 한다). 이름은 호스트(chatView.ts)와 같게 */
  const EDIT_MODES = ['suggest', 'review', 'auto'];
  const EDIT_MODE_INFO = {
    suggest: { name: '제안만', icon: 'list', desc: '파일은 그대로 두고 고칠 내용을 변경 세트에 제안으로 쌓습니다. 보고 적용하세요.' },
    review: { name: '검토', icon: 'pencil', desc: '편집기에 반영하고 저장은 직접 합니다. 읽기 전용 파일은 체크아웃한 뒤 계속을 누릅니다.' },
    auto: { name: '자동', icon: 'bolt', desc: '편집기에 반영하고 바로 저장합니다. 체크아웃하면 알아채고 이어 갑니다.' },
  };
  /** @type {{mode: string, chosen: string, forced?: string, max?: string, editable?: boolean} | null} */
  let editMode = null;

  /** 정책이 허용하는 모드인지 */
  function modeAllowed(/** @type {string} */ mode) {
    if (!editMode) return true;
    if (editMode.forced) return mode === editMode.forced;
    return !editMode.max || EDIT_MODES.indexOf(mode) <= EDIT_MODES.indexOf(editMode.max);
  }

  function renderEditMode() {
    if (!editMode) return;
    const info = /** @type {any} */ (EDIT_MODE_INFO)[editMode.mode] ?? EDIT_MODE_INFO.review;
    const locked = !!editMode.forced;
    // 정책이 파일 고치기를 허용하지 않으면 모드가 의미 없으니 숨긴다.
    modeBtn.hidden = editMode.editable === false;
    if (modeBtn.hidden) return closeModeMenu();
    modeBtn.className = `ca-mode ca-mode-${editMode.mode}`;
    modeBtn.replaceChildren(icon(locked ? 'lock' : info.icon), el('span', 'ca-mode-label', info.name));
    let title = `작업 모드: ${info.name}. ${info.desc}`;
    if (locked) title += ' 정책이 이 모드로 정했습니다.';
    else if (editMode.chosen !== editMode.mode) {
      const chosen = /** @type {any} */ (EDIT_MODE_INFO)[editMode.chosen]?.name ?? editMode.chosen;
      title += ` ('${chosen}'을(를) 골랐지만 정책이 '${info.name}'까지만 허용합니다.)`;
    }
    modeBtn.title = title;
    modeBtn.setAttribute('aria-label', title);
    if (!modeMenu.hidden) fillModeMenu();
  }

  function fillModeMenu() {
    modeMenu.replaceChildren(el('div', 'ca-mode-menu-head', '작업 모드'));
    for (const mode of EDIT_MODES) {
      const info = /** @type {any} */ (EDIT_MODE_INFO)[mode];
      const allowed = modeAllowed(mode);
      const current = editMode?.mode === mode;
      const item = /** @type {HTMLButtonElement} */ (el('button', `ca-mode-item${current ? ' ca-current' : ''}`));
      item.type = 'button';
      item.setAttribute('role', 'menuitemradio');
      item.setAttribute('aria-checked', String(current));
      item.disabled = !allowed;
      const text = el('span', 'ca-mode-item-text');
      text.append(el('span', 'ca-mode-item-name', info.name), el('span', 'ca-mode-item-desc', allowed ? info.desc : '정책이 허용하지 않는 모드입니다.'));
      item.append(icon(info.icon), text, current ? icon('check') : el('span', 'ca-mode-item-pad'));
      item.addEventListener('click', () => {
        closeModeMenu();
        if (!current) host.post({ type: 'setEditMode', mode });
      });
      modeMenu.append(item);
    }
  }

  function closeModeMenu() {
    if (modeMenu.hidden) return;
    modeMenu.hidden = true;
    modeBtn.setAttribute('aria-expanded', 'false');
  }

  modeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!modeMenu.hidden) return closeModeMenu();
    closePicker();
    fillModeMenu();
    modeMenu.hidden = false;
    modeBtn.setAttribute('aria-expanded', 'true');
    /** @type {HTMLButtonElement | null} */ (modeMenu.querySelector('.ca-current, .ca-mode-item:not(:disabled)'))?.focus();
  });
  modeMenu.addEventListener('keydown', (e) => {
    const items = /** @type {HTMLButtonElement[]} */ ([...modeMenu.querySelectorAll('.ca-mode-item:not(:disabled)')]);
    const at = items.indexOf(/** @type {any} */ (document.activeElement));
    if (e.key === 'Escape') {
      e.preventDefault();
      closeModeMenu();
      modeBtn.focus();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next = items[(at + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length];
      next?.focus();
    }
  });
  document.addEventListener('click', (e) => {
    if (!modeMenu.hidden && !modeMenu.contains(/** @type {Node} */ (e.target))) closeModeMenu();
  });

  ctxToggle.addEventListener('click', () => {
    state.ctxOff = !state.ctxOff;
    renderContext();
    input.focus();
  });

  input.addEventListener('input', () => {
    autosize();
    updatePicker();
  });
  input.addEventListener('click', updatePicker);
  input.addEventListener('keyup', (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') updatePicker();
  });
  input.addEventListener('blur', () => setTimeout(() => document.activeElement !== input && closePicker(), 150));
  attachBtn.addEventListener('click', () => {
    // 커서 자리에 @를 넣는다(앞이 공백이 아니면 한 칸 띄운다).
    const pos = input.selectionStart ?? input.value.length;
    const before = input.value.slice(0, pos);
    const ins = before && !/\s$/.test(before) ? ' @' : '@';
    input.value = before + ins + input.value.slice(input.selectionEnd ?? pos);
    input.focus();
    input.selectionStart = input.selectionEnd = pos + ins.length;
    autosize();
    updatePicker();
  });

  // ───────────── @ 파일 첨부 ─────────────
  const ATTACH_MAX = 10;
  /** @type {{open: boolean, start: number, query: string | null, items: string[], index: number, seq: number, loading: boolean, timer: any}} */
  const pick = { open: false, start: -1, query: null, items: [], index: 0, seq: 0, loading: false, timer: null };

  /** 커서 바로 앞의 @단어. 없으면 null */
  function atToken() {
    const pos = input.selectionStart ?? 0;
    if (pos !== input.selectionEnd) return null;
    const m = /(^|\s)@([^\s@]*)$/.exec(input.value.slice(0, pos));
    return m ? { start: pos - m[2].length - 1, query: m[2] } : null;
  }

  function updatePicker() {
    const t = atToken();
    if (!t) return closePicker();
    pick.open = true;
    pick.start = t.start;
    if (t.query !== pick.query) {
      pick.query = t.query;
      pick.loading = true;
      clearTimeout(pick.timer);
      const seq = ++pick.seq;
      pick.timer = setTimeout(() => host.post({ type: 'fileSearch', query: t.query, id: seq }), t.query ? 80 : 0);
    }
    renderPicker();
  }

  function closePicker() {
    clearTimeout(pick.timer);
    pick.open = false;
    pick.query = null;
    pick.items = [];
    pick.loading = false;
    picker.hidden = true;
    input.removeAttribute('aria-activedescendant');
  }

  function renderPicker() {
    picker.hidden = !pick.open;
    if (!pick.open) return;
    picker.replaceChildren();
    const full = state.attachments.length >= ATTACH_MAX;
    const note = full
      ? `첨부는 ${ATTACH_MAX}개까지입니다.`
      : pick.loading && !pick.items.length
        ? '찾는 중…'
        : !pick.items.length
          ? pick.query
            ? '일치하는 파일이 없습니다.'
            : '파일 이름을 입력하세요.'
          : '';
    if (note) {
      picker.append(el('div', 'ca-picker-note', note));
      return;
    }
    pick.items.forEach((p, i) => {
      const item = el('div', 'ca-picker-item');
      item.id = `ca-pick-${i}`;
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(i === pick.index));
      const slash = p.lastIndexOf('/');
      item.append(icon('file'), el('span', 'ca-picker-name', p.slice(slash + 1)), el('span', 'ca-picker-dir', slash > 0 ? p.slice(0, slash) : ''));
      item.title = p;
      // 입력창 포커스를 잃지 않게 mousedown에서 고른다.
      item.addEventListener('mousedown', (e) => {
        e.preventDefault();
        choose(i);
      });
      picker.append(item);
    });
    input.setAttribute('aria-activedescendant', `ca-pick-${pick.index}`);
    picker.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }

  /** @param {KeyboardEvent} e @returns {boolean} 처리했으면 true */
  function pickerKey(e) {
    const n = pick.items.length;
    if (e.key === 'Escape') {
      e.preventDefault();
      closePicker();
      return true;
    }
    if (!n) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      pick.index = (pick.index + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
      renderPicker();
      return true;
    }
    if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
      e.preventDefault();
      choose(pick.index);
      return true;
    }
    return false;
  }

  /** @param {number} i */
  function choose(i) {
    const p = pick.items[i];
    if (!p || state.attachments.length >= ATTACH_MAX) return;
    // 입력한 @단어는 지우고 칩으로 바꾼다.
    const end = input.selectionStart ?? pick.start;
    input.value = input.value.slice(0, pick.start) + input.value.slice(end);
    input.selectionStart = input.selectionEnd = pick.start;
    if (!state.attachments.includes(p)) state.attachments.push(p);
    closePicker();
    renderContext();
    autosize();
    input.focus();
  }

  function renderAttachments() {
    attachRow.replaceChildren(
      ...state.attachments.map((p) => {
        const chip = el('span', 'ca-ctx-chip ca-att-chip');
        chip.title = `${p}\n질문과 함께 파일 내용을 보냅니다.`;
        const rm = button('ca-ctx-toggle', undefined, 'x', '첨부 빼기');
        rm.addEventListener('click', () => {
          state.attachments = state.attachments.filter((x) => x !== p);
          renderContext();
          input.focus();
        });
        chip.append(icon('at'), el('span', 'ca-ctx-name', p.slice(p.lastIndexOf('/') + 1)), rm);
        return chip;
      }),
    );
  }

  // ───────────── 할 일 ─────────────
  function renderTodos() {
    const items = state.todos;
    todoBox.hidden = !items.length;
    todoBox.classList.toggle('ca-collapsed', !state.todosOpen);
    if (!items.length) return;
    const done = items.filter((t) => t.status === 'done').length;
    todoCount.textContent = `${done}/${items.length}`;
    todoToggle.title = state.todosOpen ? '할 일 접기' : '할 일 펼치기';
    todoList.replaceChildren(
      ...items.map((t) => {
        const li = el('li', `ca-todo ca-todo-${t.status === 'done' ? 'done' : t.status === 'in_progress' ? 'doing' : 'pending'}`);
        li.append(icon(t.status === 'done' ? 'check' : t.status === 'in_progress' ? 'dot' : 'circle'), el('span', undefined, t.text));
        return li;
      }),
    );
  }
  todoToggle.addEventListener('click', () => {
    state.todosOpen = !state.todosOpen;
    renderTodos();
  });
  /** @param {unknown} items */
  function setTodos(items) {
    state.todos = Array.isArray(items)
      ? items
          .filter((t) => t && typeof t.text === 'string' && typeof t.status === 'string')
          .map((t) => ({ text: String(t.text), status: String(t.status) }))
      : [];
    renderTodos();
  }
  input.addEventListener('keydown', (e) => {
    if (pick.open && !e.isComposing && pickerKey(e)) return;
    // 한글 조합 중 Enter는 보내지 않는다.
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submit(input.value);
      return;
    }
    // 빈 입력에서 ↑ 는 보낸 글을 다시 불러온다.
    if (e.key === 'ArrowUp' && !e.isComposing && (input.value === '' || state.historyIndex >= 0) && state.sent.length) {
      e.preventDefault();
      state.historyIndex = state.historyIndex < 0 ? state.sent.length - 1 : Math.max(0, state.historyIndex - 1);
      input.value = state.sent[state.historyIndex];
      autosize();
    } else if (e.key === 'ArrowDown' && state.historyIndex >= 0) {
      e.preventDefault();
      state.historyIndex++;
      input.value = state.historyIndex < state.sent.length ? state.sent[state.historyIndex] : '';
      if (state.historyIndex >= state.sent.length) state.historyIndex = -1;
      autosize();
    } else if (e.key === 'Escape' && state.busy) {
      host.post({ type: 'stop' });
    }
  });
  sendBtn.addEventListener('click', () => submit(input.value));
  stopBtn.addEventListener('click', () => host.post({ type: 'stop' }));

  /** @param {boolean} busy */
  function setBusy(busy) {
    state.busy = busy;
    stopBtn.hidden = !busy;
    sendBtn.hidden = busy;
    app.classList.toggle('ca-is-busy', busy);
    autosize();
    renderStatus();
    if (!busy) finishTurn();
  }

  // ───────────── 대화 목록 ─────────────
  /** @typedef {{id: string, title: string, updatedAt: number, turns?: number}} SessionItem */
  const sessions = {
    open: false,
    loaded: false,
    enabled: true,
    /** @type {{maxCount?: number, maxDays?: number} | null} */
    keep: null,
    /** @type {SessionItem[]} */
    items: [],
    current: '',
    title: '',
  };

  function renderTitle() {
    titleBtn.hidden = false;
    header.classList.add('ca-has-title');
    const t = sessions.title || '새 대화';
    titleText.textContent = t;
    titleBtn.title = `${t}\n대화 목록 열기`;
    titleBtn.setAttribute('aria-label', `${t}, 대화 목록 열기`);
  }

  const DAY = 86_400_000;
  /** @param {number} t */
  function startOfDay(t) {
    const d = new Date(t);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  /** @param {number} t */
  function groupOf(t) {
    const today = startOfDay(Date.now());
    if (t >= today) return '오늘';
    if (t >= today - DAY) return '어제';
    if (t >= today - 6 * DAY) return '지난 7일';
    return '이전';
  }

  /** @param {number} t */
  function timeLabel(t) {
    const d = new Date(t);
    const today = startOfDay(Date.now());
    const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    if (t >= today - DAY) return hm;
    if (t >= today - 6 * DAY) return `${'일월화수목금토'[d.getDay()]}요일`;
    if (d.getFullYear() === new Date().getFullYear()) return `${d.getMonth() + 1}월 ${d.getDate()}일`;
    return `${d.getFullYear()}. ${d.getMonth() + 1}. ${d.getDate()}.`;
  }

  /** @param {boolean} focusTitle */
  function closeSessions(focusTitle) {
    if (!sessions.open) return;
    sessions.open = false;
    sessionsPanel.hidden = true;
    sConfirm.hidden = true;
    titleBtn.setAttribute('aria-expanded', 'false');
    if (focusTitle) titleBtn.focus();
  }

  function openSessions() {
    sessions.open = true;
    sessions.loaded = false;
    sSearch.value = '';
    sConfirm.hidden = true;
    sessionsPanel.style.top = `${header.offsetHeight}px`;
    sessionsPanel.hidden = false;
    titleBtn.setAttribute('aria-expanded', 'true');
    renderSessions();
    host.post({ type: 'listSessions' });
    sSearch.focus();
  }

  function renderSessions() {
    sList.replaceChildren();
    const q = sSearch.value.trim().toLowerCase();
    if (!sessions.loaded) {
      sList.append(el('div', 'ca-sessions-empty', '불러오는 중…'));
    } else {
      const items = sessions.items.filter((x) => !q || x.title.toLowerCase().includes(q));
      if (!items.length) {
        sList.append(
          el('div', 'ca-sessions-empty', q ? '찾는 대화가 없습니다.' : '저장된 대화가 없습니다. 질문을 보내면 여기에 남습니다.'),
        );
      }
      let group = '';
      for (const x of items) {
        const g = groupOf(x.updatedAt);
        if (g !== group) {
          group = g;
          sList.append(el('div', 'ca-sessions-group', g));
        }
        sList.append(sessionRow(x));
      }
    }
    const k = sessions.keep;
    sFoot.textContent = !sessions.enabled
      ? '대화 저장이 꺼져 있습니다. 새 대화를 시작하면 지금 대화는 남지 않습니다.'
      : `이 PC에만 저장합니다${k && k.maxCount ? ` · 최근 ${k.maxCount}개${k.maxDays ? `, ${k.maxDays}일` : ''}` : ''}`;
  }

  /** @param {SessionItem} x */
  function sessionRow(x) {
    const row = el('div', 'ca-session');
    row.dataset.id = x.id;
    const open = button('ca-session-open');
    open.append(el('span', 'ca-session-title', x.title), el('span', 'ca-session-time', timeLabel(x.updatedAt)));
    const when = new Date(x.updatedAt).toLocaleString();
    open.title = `${x.title}\n${x.turns ? `질문 ${x.turns}개 · ` : ''}${when}`;
    if (x.id === sessions.current) {
      row.classList.add('ca-current');
      open.setAttribute('aria-current', 'true');
      open.title += '\n지금 대화';
    }
    open.addEventListener('click', () => chooseSession(x));
    const del = button('ca-session-del', undefined, 'trash', '대화 삭제');
    del.addEventListener('click', () => confirmDelete(row, x));
    row.append(open, del);
    return row;
  }

  /** @param {string} id */
  function focusRow(id) {
    const row = [...sList.querySelectorAll('.ca-session')].find((r) => /** @type {HTMLElement} */ (r).dataset.id === id);
    /** @type {HTMLElement | null | undefined} */ (row?.querySelector('.ca-session-open'))?.focus();
  }

  /** @param {SessionItem} x */
  function chooseSession(x) {
    if (x.id === sessions.current) {
      closeSessions(true);
      return;
    }
    if (state.busy) {
      // 답변 중이면 멈추고 옮길지 먼저 묻는다.
      const yes = button('ca-btn ca-btn-primary ca-btn-small', '멈추고 이동');
      const no = button('ca-btn ca-btn-secondary ca-btn-small', '취소');
      const actions = el('div', 'ca-session-confirm-actions');
      actions.append(yes, no);
      sConfirm.replaceChildren(el('span', undefined, `답변이 진행 중입니다. 멈추고 "${x.title}"(으)로 이동할까요?`), actions);
      sConfirm.hidden = false;
      yes.addEventListener('click', () => {
        host.post({ type: 'openSession', id: x.id });
        closeSessions(false);
      });
      no.addEventListener('click', () => {
        sConfirm.hidden = true;
        focusRow(x.id);
      });
      no.focus();
      return;
    }
    host.post({ type: 'openSession', id: x.id });
    closeSessions(false);
    input.focus();
  }

  /** 휴지통을 누르면 그 줄에서 한 번 더 묻는다(웹뷰는 confirm()을 쓸 수 없다). @param {HTMLElement} row @param {SessionItem} x */
  function confirmDelete(row, x) {
    const live = x.id === sessions.current && state.busy;
    const box = el('div', 'ca-session-confirm');
    box.append(
      el(
        'span',
        undefined,
        `${live ? '답변을 멈추고 ' : ''}"${x.title}" 대화를 삭제할까요? 되돌릴 수 없습니다.`,
      ),
    );
    const actions = el('div', 'ca-session-confirm-actions');
    const yes = button('ca-btn ca-btn-danger ca-btn-small', '삭제');
    const no = button('ca-btn ca-btn-secondary ca-btn-small', '취소');
    actions.append(yes, no);
    box.append(actions);
    row.classList.add('ca-confirming');
    row.replaceChildren(box);
    yes.addEventListener('click', () => {
      host.post({ type: 'deleteSession', id: x.id });
      sessions.items = sessions.items.filter((i) => i.id !== x.id);
      renderSessions();
      sSearch.focus();
    });
    no.addEventListener('click', () => {
      renderSessions();
      focusRow(x.id);
    });
    no.focus();
  }

  titleBtn.addEventListener('click', () => (sessions.open ? closeSessions(true) : openSessions()));
  sSearch.addEventListener('input', renderSessions);
  sessionsPanel.addEventListener('keydown', (e) => {
    const active = document.activeElement;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (!sConfirm.hidden) {
        sConfirm.hidden = true;
        sSearch.focus();
      } else if (sList.querySelector('.ca-confirming')) {
        const id = /** @type {HTMLElement} */ (sList.querySelector('.ca-confirming')).dataset.id ?? '';
        renderSessions();
        focusRow(id);
      } else closeSessions(true);
      return;
    }
    const rows = /** @type {HTMLElement[]} */ ([...sList.querySelectorAll('.ca-session-open')]);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!rows.length) return;
      e.preventDefault();
      const i = rows.indexOf(/** @type {HTMLElement} */ (active));
      const next = e.key === 'ArrowDown' ? Math.min(rows.length - 1, i + 1) : i - 1;
      if (next < 0) sSearch.focus();
      else rows[next].focus();
      return;
    }
    if (e.key === 'Enter' && active === sSearch && rows.length) {
      e.preventDefault();
      rows[0].click();
      return;
    }
    if (e.key === 'Delete' && active instanceof HTMLElement && active.classList.contains('ca-session-open')) {
      e.preventDefault();
      const row = /** @type {HTMLElement} */ (active.closest('.ca-session'));
      const x = sessions.items.find((i) => i.id === row.dataset.id);
      if (x) confirmDelete(row, x);
    }
  });
  // 목록 밖을 누르면 닫는다.
  document.addEventListener('mousedown', (e) => {
    if (!sessions.open) return;
    const t = e.target;
    if (t instanceof Node && (sessionsPanel.contains(t) || titleBtn.contains(t))) return;
    closeSessions(false);
  });

  function resetLog() {
    turn = null;
    steps.clear();
    cards.clear();
    dirty.clear();
    jumpBtn.hidden = true;
    log.replaceChildren();
    setTodos([]);
  }

  /** 다시 그릴 수 있는 메시지(호스트가 기록하는 것과 같다) */
  const REPLAYABLE = new Set([
    'user', 'todos', 'delta', 'assistantEnd', 'toolStart', 'toolEnd', 'checkout', 'checkoutResolved', 'notice', 'error', 'memory', 'turnEnd',
  ]);

  /**
   * 저장해 둔 대화(또는 화면을 새로 만들었을 때 지금 대화)를 기록대로 다시 그린다.
   * past면 끝난 대화라서, 답하지 않은 체크아웃 카드는 더 누를 수 없게 한다.
   * @param {{transcript?: any[], past?: boolean}} m
   */
  function replay(m) {
    resetLog();
    const items = Array.isArray(m.transcript) ? m.transcript : [];
    for (const it of items) {
      if (!it || typeof it.type !== 'string' || !REPLAYABLE.has(it.type)) continue;
      receive(it);
      if (it.type === 'user' && typeof it.text === 'string' && it.text && state.sent.at(-1) !== it.text) state.sent.push(it.text);
    }
    if (m.past) {
      finishTurn();
      for (const card of cards.values()) {
        if (card.classList.contains('ca-resolved')) continue;
        card.classList.add('ca-resolved');
        const result = el('div', 'ca-card-result');
        result.append(icon('info'), el('span', undefined, '답하지 않고 끝난 요청입니다(지난 대화).'));
        card.querySelector('.ca-card-actions')?.replaceWith(result);
      }
    }
    for (const t of dirty) paintText(t);
    dirty.clear();
    if (!log.childElementCount) renderEmpty();
    stick = true;
    followBottom();
  }

  // ───────────── 실행 기록 ─────────────
  /**
   * @typedef {{ item: HTMLElement, row: HTMLButtonElement, meta: HTMLElement, detail: HTMLElement,
   *   fill: ((d: HTMLElement) => void) | null, filled: boolean }} RlRow
   */
  const runlog = {
    view: 'chat',
    id: '',
    /** @type {Map<number, RlRow>} */ requests: new Map(),
    /** @type {Map<string, RlRow & {args: string, result?: string, isError?: boolean, ms?: number}>} */ tools: new Map(),
    /** @type {Map<number, HTMLElement>} */ turnMeta: new Map(),
    stats: { requests: 0, input: 0, cached: 0, output: 0, tools: 0 },
    stick: true,
  };

  const ROLE_LABEL = { system: '시스템', user: '사용자', assistant: '어시스턴트', tool: '툴 결과' };
  const OUTCOME = { done: '끝남', aborted: '중단', max_iterations: '반복 상한', error: '오류' };

  /** @param {number} ms */
  function dur(ms) {
    return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}초`;
  }

  /** @param {number} t */
  function clock(t) {
    const d = new Date(t);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
  }

  /** @param {string} raw */
  function pretty(raw) {
    try {
      return JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
      return raw;
    }
  }

  /** 펼치면 보이는 글 상자(복사 단추 포함). @param {string} title @param {string} text @param {string} [cls] */
  function rlBlock(title, text, cls) {
    const box = el('div', `ca-rl-block${cls ? ` ${cls}` : ''}`);
    const head = el('div', 'ca-rl-block-head');
    const copy = button('ca-text-btn', '복사', undefined, `${title} 복사`);
    copy.addEventListener('click', () => copyText(text));
    head.append(el('span', 'ca-rl-block-title', title), el('span', 'ca-rl-size', `${text.length.toLocaleString()}자`), copy);
    box.append(head, el('pre', 'ca-rl-pre', text || '(빈 글)'));
    return box;
  }

  /**
   * 목록 한 줄. 누르면 아래로 펼쳐진다. fill은 처음 펼칠 때 한 번 부른다.
   * @param {string} kind @param {string} label @param {string} text @param {((d: HTMLElement) => void) | null} fill
   * @returns {RlRow}
   */
  function rlRow(kind, label, text, fill) {
    const item = el('div', `ca-rl-item ca-rl-${kind}`);
    item.setAttribute('role', 'listitem');
    const row = /** @type {HTMLButtonElement} */ (el('button', 'ca-rl-row'));
    row.type = 'button';
    row.setAttribute('aria-expanded', 'false');
    const meta = el('span', 'ca-rl-meta');
    row.append(el('span', 'ca-rl-badge', label), el('span', 'ca-rl-text', text.replace(/\s+/g, ' ').trim() || '(빈 글)'), meta);
    const detail = el('div', 'ca-rl-detail');
    detail.hidden = true;
    item.append(row, detail);
    /** @type {RlRow} */
    const r = { item, row, meta, detail, fill, filled: false };
    row.addEventListener('click', () => {
      const open = detail.hidden;
      if (open && !r.filled && r.fill) {
        r.filled = true;
        r.fill(detail);
      }
      detail.hidden = !open;
      row.setAttribute('aria-expanded', String(open));
    });
    rlList.append(item);
    return r;
  }

  function rlReset() {
    rlList.replaceChildren();
    runlog.requests.clear();
    runlog.tools.clear();
    runlog.turnMeta.clear();
    runlog.stats = { requests: 0, input: 0, cached: 0, output: 0, tools: 0 };
    runlog.stick = true;
  }

  function rlRenderSummary() {
    const s = runlog.stats;
    if (!rlList.childElementCount) {
      rlSummary.textContent = '';
      rlList.replaceChildren(
        el('p', 'ca-rl-empty', '아직 기록이 없습니다. 질문하면 모델에 보낸 요청과 받은 응답, 툴 실행이 여기에 순서대로 쌓입니다.'),
      );
      return;
    }
    const cache = s.input && s.cached ? ` (캐시 ${Math.round((s.cached / s.input) * 100)}%)` : '';
    rlSummary.textContent = `모델 요청 ${s.requests}회 · 입력 ${compact(s.input)}${cache} · 출력 ${compact(s.output)} · 툴 ${s.tools}회`;
  }

  /** @param {any} e */
  function rlAdd(e) {
    if (!e || typeof e.k !== 'string') return;
    rlList.querySelector('.ca-rl-empty')?.remove();
    switch (e.k) {
      case 'turn': {
        const head = el('div', 'ca-rl-turn');
        const meta = el('span', 'ca-rl-turn-meta');
        const facts = [e.model, e.harnessVersion && `하네스 ${e.harnessVersion}`, e.skillsVersion && `스킬 ${e.skillsVersion}`].filter(Boolean);
        head.append(el('span', 'ca-rl-turn-no', `턴 ${e.turn}`), el('span', 'ca-rl-turn-time', clock(e.t)), meta);
        if (facts.length) head.title = facts.join(' · ');
        rlList.append(head);
        runlog.turnMeta.set(e.turn, meta);
        const sent = String(e.sent ?? '');
        rlRow('user', '사용자', String(e.text ?? ''), (d) =>
          d.append(rlBlock(sent === e.text ? '보낸 질문' : '보낸 질문(현재 파일 정보 포함)', sent)),
        );
        break;
      }
      case 'request': {
        const info = [`메시지 ${e.total}개`, `새로 ${e.added}개`, e.tools ? `툴 정의 ${e.tools}개` : ''].filter(Boolean).join(' · ');
        const r = rlRow('request', '요청', `#${e.n} · ${info}`, (d) => {
          d.replaceChildren(el('p', 'ca-rl-loading', '프롬프트를 불러오는 중…'));
          host.post({ type: 'runLogRequest', id: runlog.id, n: e.n });
        });
        r.meta.textContent = '응답 기다리는 중…';
        runlog.requests.set(e.n, r);
        runlog.stats.requests++;
        break;
      }
      case 'response': {
        const req = runlog.requests.get(e.n);
        const u = e.usage ?? {};
        if (req) {
          const parts = [dur(e.ms)];
          if (u.prompt_tokens !== undefined) {
            const cached = u.prompt_tokens_details?.cached_tokens;
            parts.push(`입력 ${u.prompt_tokens.toLocaleString()}${cached ? ` (캐시 ${cached.toLocaleString()})` : ''}`);
          }
          if (u.completion_tokens !== undefined) parts.push(`출력 ${u.completion_tokens.toLocaleString()}`);
          req.meta.textContent = parts.join(' · ');
        }
        runlog.stats.input += u.prompt_tokens ?? 0;
        runlog.stats.cached += u.prompt_tokens_details?.cached_tokens ?? 0;
        runlog.stats.output += u.completion_tokens ?? 0;
        if (e.error) {
          const err = String(e.error);
          rlRow('error', '오류', err, (d) => d.append(rlBlock('오류', err)));
          break;
        }
        const content = String(e.content ?? '');
        if (content) rlRow('assistant', '어시스턴트', content, (d) => d.append(rlBlock('응답 글', content)));
        for (const c of Array.isArray(e.toolCalls) ? e.toolCalls : []) {
          const name = String(c?.function?.name ?? '');
          const args = String(c?.function?.arguments ?? '');
          const id = String(c?.id ?? '');
          /** @type {any} */
          let r;
          r = rlRow('tool', '도구', `${name} ${args}`, (d) => rlFillTool(r, d));
          r.args = args;
          r.name = name;
          r.meta.textContent = '실행 전';
          runlog.tools.set(id, r);
        }
        break;
      }
      case 'tool': {
        const r = runlog.tools.get(String(e.id));
        runlog.stats.tools++;
        if (!r) break;
        r.result = String(e.result ?? '');
        r.isError = e.isError === true;
        r.ms = e.ms;
        r.meta.textContent = `${dur(e.ms)}${r.isError ? ' · 오류' : ''}`;
        r.item.classList.toggle('ca-rl-failed', r.isError);
        if (r.filled) rlFillTool(r, r.detail);
        break;
      }
      case 'end': {
        const meta = runlog.turnMeta.get(e.turn);
        // @ts-ignore
        if (meta) meta.textContent = `${dur(e.ms)} · ${OUTCOME[e.outcome] ?? e.outcome}`;
        for (const r of runlog.tools.values()) if (r.result === undefined && r.meta.textContent === '실행 전') r.meta.textContent = '실행하지 않음';
        for (const r of runlog.requests.values()) if (r.meta.textContent === '응답 기다리는 중…') r.meta.textContent = '응답 없음';
        break;
      }
    }
    rlRenderSummary();
    if (runlog.stick) rlList.scrollTop = rlList.scrollHeight;
  }

  /** @param {any} r @param {HTMLElement} d */
  function rlFillTool(r, d) {
    d.replaceChildren(rlBlock(`${r.name} 인자`, pretty(r.args)));
    if (r.result !== undefined) d.append(rlBlock(r.isError ? '결과(오류)' : '결과(모델에게 돌려준 글)', r.result, r.isError ? 'ca-rl-block-error' : ''));
    else d.append(el('p', 'ca-rl-loading', '아직 결과가 없습니다.'));
  }

  /** 요청 하나의 전체 프롬프트. 이전 요청과 같은 메시지는 묶어 접는다. @param {any} m */
  function rlShowRequest(m) {
    const r = runlog.requests.get(m.n);
    if (!r) return;
    const d = r.detail;
    if (m.missing || !Array.isArray(m.messages)) {
      d.replaceChildren(el('p', 'ca-rl-loading', '이 요청의 기록을 찾지 못했습니다.'));
      return;
    }
    /** @type {any[]} */
    const messages = m.messages;
    /** @type {boolean[]} */
    const fresh = Array.isArray(m.fresh) ? m.fresh : messages.map(() => true);
    const json = JSON.stringify({ messages, tools: m.tools ?? [] }, null, 2);
    const bar = el('div', 'ca-rl-req-bar');
    const copy = button('ca-text-btn', '요청 JSON 복사', 'copy', '보낸 messages와 tools를 JSON으로 복사');
    copy.addEventListener('click', () => copyText(json));
    bar.append(
      el('span', 'ca-rl-size', `메시지 ${messages.length}개 · ${json.length.toLocaleString()}자 · 이전 요청과 같음 ${fresh.filter((x) => !x).length}개`),
      copy,
    );
    d.replaceChildren(bar);

    /** @param {any} msg @param {number} i */
    const block = (msg, i) => {
      // @ts-ignore
      const role = ROLE_LABEL[msg.role] ?? msg.role;
      let text = typeof msg.content === 'string' ? msg.content : '';
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
        const calls = msg.tool_calls.map((/** @type {any} */ c) => `→ ${c.function?.name}(${c.function?.arguments ?? ''})`).join('\n');
        text = text ? `${text}\n\n${calls}` : calls;
      }
      const title = `${i + 1}. ${role}${msg.role === 'tool' ? ` · ${msg.tool_call_id}` : ''}`;
      return rlBlock(title, text, `ca-rl-msg ca-rl-msg-${msg.role}`);
    };

    // 툴 정의는 요청 본문에서는 messages와 따로 가지만, 서버가 모델 입력을 만들 때 대개 시스템 프롬프트 앞쪽에 넣는다.
    // 그래서 모델이 보는 순서대로 메시지보다 먼저 보여 준다.
    if (Array.isArray(m.tools) && m.tools.length) {
      const tools = /** @type {HTMLDetailsElement} */ (el('details', 'ca-rl-same'));
      tools.append(el('summary', '', `툴 정의 ${m.tools.length}개 (요청마다 똑같이 보냄)`));
      tools.addEventListener('toggle', () => {
        if (tools.open && tools.childElementCount === 1) {
          for (const t of m.tools) {
            tools.append(rlBlock(String(t.function?.name ?? ''), JSON.stringify(t.function ?? t, null, 2), 'ca-rl-msg'));
          }
        }
      });
      d.append(tools);
    }
    let i = 0;
    while (i < messages.length) {
      if (fresh[i]) {
        d.append(block(messages[i], i));
        i++;
        continue;
      }
      const start = i;
      while (i < messages.length && !fresh[i]) i++;
      const group = /** @type {HTMLDetailsElement} */ (el('details', 'ca-rl-same'));
      const sum = el('summary', '', `${start + 1}–${i}번: 이전 요청과 같은 메시지 ${i - start}개`);
      group.append(sum);
      const from = start;
      const to = i;
      group.addEventListener('toggle', () => {
        if (group.open && group.childElementCount === 1) for (let k = from; k < to; k++) group.append(block(messages[k], k));
      });
      d.append(group);
    }
  }

  /** @param {'chat' | 'runlog'} view @param {boolean} [focus] */
  function showView(view, focus) {
    if (runlog.view === view) return;
    runlog.view = view;
    app.classList.toggle('ca-view-runlog', view === 'runlog');
    for (const b of [chatTab, runTab]) {
      const on = b.dataset.view === view;
      b.setAttribute('aria-selected', String(on));
      b.tabIndex = on ? 0 : -1;
    }
    if (view === 'runlog') {
      closeSessions(false);
      rlReset();
      rlList.replaceChildren(el('p', 'ca-rl-loading', '불러오는 중…'));
      host.post({ type: 'runLog' });
      if (focus) runTab.focus();
    } else {
      host.post({ type: 'runLogClose' });
      autosize();
      if (focus) chatTab.focus();
      else input.focus();
      followBottom();
    }
  }

  chatTab.addEventListener('click', () => showView('chat'));
  runTab.addEventListener('click', () => showView('runlog'));
  tabs.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      showView(runlog.view === 'chat' ? 'runlog' : 'chat', true);
    }
  });
  rlList.addEventListener('scroll', () => {
    runlog.stick = rlList.scrollHeight - rlList.scrollTop - rlList.clientHeight < 40;
  });
  chatTab.setAttribute('aria-selected', 'true');
  runTab.setAttribute('aria-selected', 'false');
  runTab.tabIndex = -1;

  // ───────────── 메시지 처리 ─────────────
  /** @param {any} m */
  function handle(m) {
    if (!m || typeof m.type !== 'string') return;
    switch (m.type) {
      case 'init':
        if (Array.isArray(m.suggestions)) state.suggestions = m.suggestions.map(String);
        if (typeof m.title === 'string') state.emptyTitle = m.title;
        if (typeof m.text === 'string') state.emptyText = m.text;
        if (typeof m.placeholder === 'string') input.placeholder = m.placeholder;
        if (typeof m.newChatButton === 'boolean') newChatBtn.hidden = !m.newChatButton;
        if (log.querySelector('.ca-empty')) renderEmpty();
        break;
      case 'theme':
        if (typeof m.theme === 'string') document.documentElement.dataset.theme = m.theme;
        if (m.vars && typeof m.vars === 'object') {
          for (const [k, v] of Object.entries(m.vars)) {
            if (/^--ca-[\w-]+$/.test(k)) document.documentElement.style.setProperty(k, String(v));
          }
        }
        break;
      case 'user':
        // 다 끝난 할 일 목록은 새 질문에서 치운다.
        if (state.todos.length && state.todos.every((t) => t.status === 'done')) setTodos([]);
        addUser(String(m.text ?? ''), m.context, m.attachments, typeof m.turn === 'number' ? m.turn : undefined);
        break;
      case 'todos':
        setTodos(m.items);
        break;
      case 'fileResults':
        if (!pick.open || m.id !== pick.seq) break;
        pick.loading = false;
        pick.items = (Array.isArray(m.items) ? m.items : [])
          .map((/** @type {any} */ x) => x?.path)
          .filter((/** @type {unknown} */ p) => typeof p === 'string' && !state.attachments.includes(p));
        pick.index = 0;
        renderPicker();
        break;
      case 'context': {
        const f = m.file && typeof m.file.path === 'string' && typeof m.file.line === 'number' ? m.file : null;
        // 다른 파일로 옮기면 ×로 뺀 것을 되돌린다.
        if (!f || !state.ctxFile || f.path !== state.ctxFile.path) state.ctxOff = false;
        state.ctxFile = f;
        renderContext();
        break;
      }
      case 'assistantStart':
        break; // 글은 첫 delta에서 만든다(툴만 부르는 턴에 빈 칸이 생기지 않게).
      case 'delta':
        addDelta(String(m.text ?? ''));
        break;
      case 'turnEnd':
        finishTurn(typeof m.ms === 'number' ? m.ms : undefined);
        break;
      case 'assistantEnd':
        endText();
        if (turn && m.usage?.total_tokens) turn.tokens += m.usage.total_tokens;
        break;
      case 'toolStart':
        addStep(m);
        break;
      case 'toolEnd':
        endStep(m);
        break;
      case 'checkout':
        addCheckout(m);
        break;
      case 'checkoutResolved':
        resolveCheckout(m);
        break;
      case 'notice':
        addNotice(String(m.text ?? ''));
        break;
      case 'error':
        addError(m);
        break;
      case 'diag':
        addDiag(String(m.text ?? ''));
        diagnoseBtn.disabled = false;
        diagnoseBtn.classList.remove('ca-working');
        break;
      case 'busy':
        setBusy(Boolean(m.busy));
        break;
      case 'phase': {
        const p = String(m.text ?? '');
        if (typeof m.subTool === 'string') {
          // 하위 에이전트가 쓰는 툴은 단계 줄에 없으니 진행 표시로 보인다.
          const spec = TOOLS[m.subTool];
          const target = spec ? spec.target(parseArgs(m.subArgs)) : '';
          showTyping(`하위 에이전트 · ${spec?.label ?? status.toolLabels[m.subTool] ?? m.subTool}${target ? ` ${target}` : ''}`);
          break;
        }
        // 툴 실행 중은 단계 줄의 표시로 충분하다.
        if (!p || /실행 중/.test(p)) hideTyping();
        else showTyping(p.replace(/…$/, ''));
        break;
      }
      case 'memory':
        addMemory(m);
        break;
      case 'compression':
        state.compression = m.on === true;
        renderCompression();
        break;
      case 'editMode':
        if (typeof m.mode === 'string' && Object.hasOwn(EDIT_MODE_INFO, m.mode)) {
          editMode = {
            mode: m.mode,
            chosen: typeof m.chosen === 'string' ? m.chosen : m.mode,
            ...(m.forced ? { forced: m.forced } : {}),
            ...(m.max ? { max: m.max } : {}),
            ...(m.editable === false ? { editable: false } : {}),
          };
          renderEditMode();
        }
        break;
      case 'agent':
        // 이미 그린 답변의 이름·그림도 바꾼다.
        state.agentName = typeof m.name === 'string' ? m.name.trim().slice(0, 40) : '';
        state.agentAvatar = typeof m.avatar === 'string' && Object.hasOwn(AVATARS, m.avatar) ? m.avatar : DEFAULT_AVATAR;
        for (const n of log.querySelectorAll('.ca-agent-name')) n.textContent = agentName();
        for (const n of log.querySelectorAll('.ca-avatar, .ca-empty-mark')) n.replaceChildren(avatarIcon(state.agentAvatar));
        break;
      case 'suggestNewChat':
        addSuggestNewChat(m);
        break;
      case 'status':
        state.connected = true;
        status.model = String(m.model ?? '');
        status.source = m.harnessVersion ? `${m.source} · 하네스 ${m.harnessVersion}` : String(m.source ?? '');
        if (m.toolLabels && typeof m.toolLabels === 'object') status.toolLabels = m.toolLabels;
        renderStatus();
        break;
      case 'rateLimit': {
        const r = m.info ?? {};
        const parts = [];
        if (r.remainingRequests !== undefined) parts.push(`요청 ${r.remainingRequests}${r.limitRequests ? `/${r.limitRequests}` : ''}`);
        if (r.remainingTokens !== undefined) parts.push(`토큰 ${compact(Number(r.remainingTokens))}`);
        status.rate = parts.join(' · ');
        renderStatus();
        break;
      }
      case 'changes':
        renderChanges(Array.isArray(m.items) ? m.items : []);
        break;
      case 'session':
        sessions.current = String(m.id ?? '');
        sessions.title = String(m.title ?? '');
        tabs.hidden = false;
        renderTitle();
        break;
      case 'runLog':
        if (runlog.view !== 'runlog') break;
        runlog.id = String(m.id ?? '');
        rlReset();
        for (const e of Array.isArray(m.events) ? m.events : []) rlAdd(e);
        rlRenderSummary();
        rlList.scrollTop = rlList.scrollHeight;
        break;
      case 'runEvent':
        if (runlog.view === 'runlog' && m.id === runlog.id) rlAdd(m.event);
        break;
      case 'runLogRequest':
        if (m.id === runlog.id) rlShowRequest(m);
        break;
      case 'sessionList':
        sessions.items = Array.isArray(m.items)
          ? m.items.filter((/** @type {any} */ x) => x && typeof x.id === 'string' && typeof x.title === 'string')
          : [];
        if (typeof m.current === 'string') sessions.current = m.current;
        sessions.enabled = m.enabled !== false;
        sessions.keep = m.keep && typeof m.keep === 'object' ? m.keep : null;
        sessions.loaded = true;
        if (sessions.open) renderSessions();
        break;
      case 'sessionOpened':
        replay(m);
        break;
      case 'restoreInput':
        // 되돌린 질문을 고쳐서 다시 보낼 수 있게 입력창에 넣는다.
        if (typeof m.text === 'string' && m.text) {
          input.value = m.text;
          autosize();
          input.focus();
        }
        break;
      case 'contextUsage':
        renderContextUsage(Number(m.tokens) || 0, Number(m.window) || 0, typeof m.source === 'string' ? m.source : undefined);
        break;
      case 'cleared':
        renderContextUsage(0, 0);
        resetLog();
        state.connected = false;
        status.model = status.source = status.rate = '';
        renderStatus();
        renderEmpty();
        break;
    }
  }

  /** 메시지 하나가 잘못돼도 화면 전체가 멈추지 않게 한다. @param {any} m */
  function receive(m) {
    try {
      handle(m);
    } catch (e) {
      console.error('[code-agent] 메시지 처리 실패', m?.type, e);
    }
  }
  window.addEventListener('message', (e) => receive(e.data));
  // 이클립스 등: browser.execute("codeAgent.receive({...})")
  w.codeAgent = { receive, version: 1 };

  renderEmpty();
  renderStatus();
  autosize();
  host.post({ type: 'ready' });
})();
