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

  // ───────────── 공용 조각(panel-kit.js) ─────────────
  // 호스트 연결(VS Code·이클립스·미리보기), 아이콘·답변 머리 그림, DOM 도우미. 규격: docs/webview-protocol.md
  const kit = w.CodeAgentPanelKit.create();
  const { host, SVG, icon, avatarIcon, isAvatar, DEFAULT_AVATAR, el, button, copyText, appendPathLabel, compact } = kit;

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
  // 더 보기: 자주 바꾸지 않는 것(대화 압축). 넣을 항목이 있어야 나타난다(호스트가 'compression'을 보내야).
  const moreBtn = button('ca-icon-btn', undefined, 'more', '더 보기');
  moreBtn.hidden = true;
  moreBtn.setAttribute('aria-haspopup', 'menu');
  moreBtn.setAttribute('aria-expanded', 'false');
  headerActions.append(diagnoseBtn, newChatBtn, moreBtn);
  header.append(titleBtn, conn, headerActions);
  const moreMenu = el('div', 'ca-mode-menu ca-drop-menu');
  moreMenu.hidden = true;
  moreMenu.setAttribute('role', 'menu');
  moreMenu.setAttribute('aria-label', '더 보기');
  // 대화 압축 스위치(더 보기 메뉴 안). 누르면 바꾸고 메뉴는 열어 둔다(바뀐 상태를 바로 보이게).
  const compressItem = /** @type {HTMLButtonElement} */ (el('button', 'ca-mode-item ca-compress-item'));
  compressItem.type = 'button';
  compressItem.setAttribute('role', 'menuitemcheckbox');
  const compressDesc = el('span', 'ca-mode-item-desc');
  const compressText = el('span', 'ca-mode-item-text');
  compressText.append(el('span', 'ca-mode-item-name', '대화 압축'), compressDesc);
  compressItem.append(compressText, el('span', 'ca-switch'));
  moreMenu.append(compressItem);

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
  // 업무 프로필(탭 줄 오른쪽). 원격 설정이 프로필을 줄 때만 나타난다. 화면의 대화가 쓰는 프로필을 보여 주고,
  // 질문한 대화에서 다른 프로필을 고르면 그 프로필로 새 대화가 열린다. 답변 중에는 막아 둔다.
  const profileBtn = /** @type {HTMLButtonElement} */ (el('button', 'ca-mode ca-profile'));
  profileBtn.type = 'button';
  profileBtn.hidden = true;
  profileBtn.setAttribute('aria-haspopup', 'menu');
  profileBtn.setAttribute('aria-expanded', 'false');
  const profileMenu = el('div', 'ca-mode-menu ca-drop-menu ca-profile-menu');
  profileMenu.hidden = true;
  profileMenu.setAttribute('role', 'menu');
  profileMenu.setAttribute('aria-label', '업무 프로필');
  // 탭 줄: 탭(채팅 / 실행 기록)과 업무 프로필. 둘 다 없으면 숨긴다.
  const tabsRow = el('div', 'ca-tabs-row');
  tabsRow.hidden = true;
  tabsRow.append(tabs, profileBtn);
  const syncTabsRow = () => (tabsRow.hidden = tabs.hidden && profileBtn.hidden);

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
  input.placeholder = '무엇을 찾아보거나 고칠까요? (Shift+Enter 줄바꿈)';
  input.setAttribute('aria-label', '메시지');
  const inputBar = el('div', 'ca-input-bar');
  // 왼쪽 단추들과 오른쪽(사용량·보내기) 사이를 띄운다.
  const barGap = el('span', 'ca-bar-gap');
  const stopBtn = button('ca-stop', '중단', 'stop', '응답 중단');
  stopBtn.hidden = true;
  const sendBtn = button('ca-send', undefined, 'send', '보내기');
  sendBtn.disabled = true;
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
  inputBar.append(attachBtn, modeBtn, barGap, ctxUsage, stopBtn, sendBtn);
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

  app.replaceChildren(header, tabsRow, sessionsPanel, moreMenu, profileMenu, body, runView, changes, todoBox, composer);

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
    /** @로 붙인 파일(워크스페이스 기준 경로). from·to가 있으면 그 줄만(편집기에서 선택해 붙인 것) */
    /** @type {{path: string, from?: number, to?: number}[]} */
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
    /** 답변 머리의 그림 이름(panel-kit.js AVATARS의 키) */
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
   * @param {unknown} [attachments] @로 붙인 파일(경로 글, 또는 줄 범위 {path, from, to})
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
    for (const a of attachList(attachments)) {
      const p = a.path;
      const range = attachRange(a);
      const tag = button('ca-user-ctx', undefined, 'at', `${p}${range ? ` ${range}` : ''} 열기`);
      tag.title = `첨부한 파일: ${p}${range ? ` (${range})` : ''}`;
      tag.append(el('span', 'ca-ctx-name', p.slice(p.lastIndexOf('/') + 1)));
      if (a.from) tag.append(el('span', 'ca-ctx-loc', `:${a.from}${a.to !== a.from ? `–${a.to}` : ''}`));
      tag.addEventListener('click', () => host.post({ type: 'openFile', path: p, line: a.from ?? 1 }));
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
    // 자동 모드는 바로 지우고 옮긴다. 제안으로 쌓였으면 끝날 때 '… 제안'으로 바꾼다(PROPOSED_LABEL).
    delete_file: { icon: 'trash', label: '삭제', target: (a) => a.path ?? '' },
    rename_file: { icon: 'move', label: '이름 바꾸기', target: (a) => `${a.from ?? ''} → ${a.to ?? ''}` },
    get_problems: { icon: 'warn', label: '문제 확인', target: (a) => a.path || '전체' },
    find_symbol: { icon: 'symbol', label: '심볼 찾기', target: (a) => a.query ?? '' },
    file_outline: { icon: 'list', label: '파일 개요', target: (a) => a.path ?? '' },
    go_to_definition: { icon: 'goto', label: '정의 찾기', target: (a) => `${a.symbol ?? ''} · ${a.path ?? ''}:${a.line ?? ''}` },
    find_references: { icon: 'search', label: '참조 찾기', target: (a) => `${a.symbol ?? ''} · ${a.path ?? ''}:${a.line ?? ''}` },
    open_file: { icon: 'open', label: '편집기에 열기', target: (a) => `${a.path ?? ''}${a.line ? `:${a.line}` : ''}` },
    run_task: { icon: 'play', label: '실행', target: (a) => String(a.name ?? a.command ?? '').slice(0, 120) },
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
    step.dataset.tool = m.name;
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

  /** 삭제·이름 바꾸기가 제안으로 쌓였을 때(자동 모드가 아니거나 읽기 전용) 단계 이름. 다른 툴은 바꾸지 않는다. */
  const PROPOSED_LABEL = { delete_file: '삭제 제안', rename_file: '이름 바꾸기 제안' };

  /**
   * @param {string} tool
   * @param {string} result
   */
  function proposedLabel(tool, result) {
    const label = PROPOSED_LABEL[/** @type {'delete_file'|'rename_file'} */ (tool)];
    return label && parseArgs(result.split('\n')[0]).status === 'proposed' ? label : undefined;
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
    const proposed = m.isError ? undefined : proposedLabel(step.dataset.tool ?? '', m.result);
    const label = step.querySelector('.ca-step-label');
    if (proposed && label) label.textContent = proposed;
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

  // ───────────── 수정 내용(diff) 카드(diff-view.js) ─────────────
  const diffView = w.CodeAgentDiffView.create(kit, HL);
  const renderDiff = diffView.render;
  const diffStat = diffView.stat;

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

  const RUN_RESULT = {
    run: '실행함',
    skip: '건너뜀',
    timeout: '응답이 없어 돌리지 않음',
  };

  /**
   * 실행 확인 카드: 모델이 돌리려는 명령을 보여 주고 실행·건너뛰기를 받는다.
   * save가 있으면 저장하지 않은 수정 파일을 보여 주고(누르면 비교 화면) '저장하고 실행'으로 묻는다.
   * @param {{id: string, title: string, command: string, cwd?: string, reason?: string, save?: string[]}} m
   */
  function addRunConfirm(m) {
    const save = Array.isArray(m.save) ? m.save.filter((p) => typeof p === 'string') : [];
    const runLabel = save.length ? '저장하고 실행' : '실행';
    const card = el('div', 'ca-card ca-card-warn');
    if (save.length) card.dataset.save = '1';
    const head = el('div', 'ca-card-head');
    head.append(icon('play'), el('span', undefined, `실행 확인 · ${m.title}`));
    const text = el('div', 'ca-card-text', `${m.reason ?? ''} 돌려도 되면 ${runLabel}을 누르세요.${m.cwd ? ` 작업 폴더: ${m.cwd}` : ''}`.trim());
    const cmd = el('pre', 'ca-card-command', String(m.command ?? ''));
    card.append(head, text, cmd);
    if (save.length) {
      const files = el('div', 'ca-card-files');
      for (const rel of save) {
        const b = button('ca-file-link', rel, 'file', `${rel}: 저장 전 수정 비교`);
        b.addEventListener('click', () => host.post({ type: 'diff', rel }));
        files.append(b);
      }
      card.append(el('div', 'ca-card-label', `저장할 파일 ${save.length}개 (누르면 비교 화면)`), files);
    }
    const actions = el('div', 'ca-card-actions');
    const ok = button('ca-btn ca-btn-primary', runLabel);
    const skip = button('ca-btn ca-btn-secondary', '건너뛰기');
    ok.addEventListener('click', () => host.post({ type: 'runConfirm', id: m.id, answer: 'run' }));
    skip.addEventListener('click', () => host.post({ type: 'runConfirm', id: m.id, answer: 'skip' }));
    actions.append(ok, skip);
    card.append(actions);
    cards.set(m.id, card);
    append(card);
  }

  /** @param {{id: string, answer: string}} m */
  function resolveRunConfirm(m) {
    const card = cards.get(m.id);
    if (!card) return;
    card.classList.add('ca-resolved');
    const result = el('div', `ca-card-result ca-answer-${m.answer}`);
    result.append(icon(m.answer === 'run' ? 'check' : 'info'));
    const label = m.answer === 'run' && card.dataset.save ? '저장하고 실행함' : /** @type {any} */ (RUN_RESULT)[m.answer] ?? m.answer;
    result.append(el('span', undefined, label));
    card.querySelector('.ca-card-actions')?.replaceWith(result);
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
    delete: '파일을 지웁니다(IDE 설정에 따라 휴지통이나 로컬 기록에 남습니다). 읽기 전용이면 지우지 않습니다',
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
    host.post({
      type: 'send',
      text: t,
      context: !!state.ctxFile && !state.ctxOff,
      attachments: state.attachments.map((a) => (a.from ? { path: a.path, from: a.from, to: a.to } : a.path)),
    });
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
    moreBtn.hidden = false;
    compressItem.classList.toggle('ca-on', state.compression);
    compressItem.setAttribute('aria-checked', String(state.compression));
    compressDesc.textContent = state.compression
      ? '켜짐: 지난 턴은 질문과 요약만 보냅니다(답변 아래 "기억할 내용"). 바꾸면 다음 질문부터 적용됩니다.'
      : '꺼짐: 질문마다 지난 대화를 모두 다시 보냅니다. 켜면 대화가 길어져도 보내는 양이 적게 유지됩니다(다음 질문부터).';
  }

  compressItem.addEventListener('click', () => host.post({ type: 'setCompression', on: !state.compression }));

  // ───────────── 더 보기(머리줄) ─────────────
  function closeMoreMenu() {
    if (moreMenu.hidden) return;
    moreMenu.hidden = true;
    moreBtn.setAttribute('aria-expanded', 'false');
  }

  moreBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!moreMenu.hidden) return closeMoreMenu();
    closePicker();
    closeModeMenu();
    closeProfileMenu();
    closeSessions(false);
    moreMenu.style.top = `${header.offsetHeight + 2}px`;
    moreMenu.hidden = false;
    moreBtn.setAttribute('aria-expanded', 'true');
    /** @type {HTMLButtonElement | null} */ (moreMenu.querySelector('.ca-mode-item'))?.focus();
  });

  // ───────────── 작업 모드 ─────────────
  /** 모드 순서(뒤로 갈수록 개발자 확인 없이 더 많이 한다). 이름은 호스트(chatView.ts)와 같게 */
  const EDIT_MODES = ['suggest', 'review', 'auto'];
  const EDIT_MODE_INFO = {
    suggest: { name: '제안만', icon: 'list', desc: '파일은 그대로 두고 고칠 내용을 변경 세트에 제안으로 쌓습니다. 보고 적용하세요.' },
    review: { name: '검토', icon: 'pencil', desc: '편집기에 반영하고 저장은 직접 합니다. 읽기 전용 파일은 체크아웃한 뒤 계속을 누릅니다.' },
    auto: { name: '자동', icon: 'bolt', desc: '편집기에 반영하고 바로 저장합니다. 삭제·이름 바꾸기도 바로 하고, 실행도 묻지 않습니다. 체크아웃하면 알아채고 이어 갑니다.' },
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
    closeProfileMenu();
    closeMoreMenu();
    fillModeMenu();
    modeMenu.hidden = false;
    modeBtn.setAttribute('aria-expanded', 'true');
    /** @type {HTMLButtonElement | null} */ (modeMenu.querySelector('.ca-current, .ca-mode-item:not(:disabled)'))?.focus();
  });
  /**
   * 고르기 목록의 키: Esc로 닫고 버튼으로, 위아래 화살표로 항목을 옮긴다(작업 모드·업무 프로필·더 보기).
   * @param {HTMLElement} menu
   * @param {HTMLButtonElement} btn
   * @param {() => void} close
   */
  function menuKeys(menu, btn, close) {
    menu.addEventListener('keydown', (e) => {
      const items = /** @type {HTMLButtonElement[]} */ ([...menu.querySelectorAll('.ca-mode-item:not(:disabled)')]);
      const at = items.indexOf(/** @type {any} */ (document.activeElement));
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
        btn.focus();
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const next = items[(at + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length];
        next?.focus();
      }
    });
  }
  menuKeys(modeMenu, modeBtn, closeModeMenu);
  menuKeys(moreMenu, moreBtn, closeMoreMenu);
  document.addEventListener('click', (e) => {
    if (!modeMenu.hidden && !modeMenu.contains(/** @type {Node} */ (e.target))) closeModeMenu();
    if (!profileMenu.hidden && !profileMenu.contains(/** @type {Node} */ (e.target))) closeProfileMenu();
    if (!moreMenu.hidden && !moreMenu.contains(/** @type {Node} */ (e.target))) closeMoreMenu();
  });

  // ───────────── 업무 프로필 ─────────────
  /**
   * current는 화면의 대화가 쓰는(질문 전이면 쓸) 프로필, started는 그 대화에서 질문했는지(그러면 다른 것을 고를 때 새 대화가 열림)
   * @type {{profiles: {name: string, title: string, description?: string, default?: boolean}[], current: string, why: string, started: boolean}}
   */
  let profiles = { profiles: [], current: '', why: 'none', started: false };

  function renderProfiles() {
    profileBtn.hidden = profiles.profiles.length === 0;
    syncTabsRow();
    if (profileBtn.hidden) return closeProfileMenu();
    const cur = profiles.profiles.find((p) => p.name === profiles.current);
    const unchosen = profiles.why === 'unchosen';
    const label = cur ? cur.title : unchosen ? '프로필 고르기' : '프로필 없음';
    profileBtn.classList.toggle('ca-profile-unchosen', unchosen);
    profileBtn.replaceChildren(icon('book'), el('span', 'ca-mode-label', label));
    profileBtn.disabled = state.busy;
    if (state.busy) closeProfileMenu();
    const what = cur
      ? `업무 프로필: ${cur.title}${cur.description ? `. ${cur.description}` : ''}.`
      : unchosen
        ? '업무 프로필을 고르지 않아 공통 지침만 씁니다.'
        : '업무 프로필 없이 공통 지침만 씁니다.';
    const how = state.busy
      ? '답변이 끝나면 바꿀 수 있습니다.'
      : profiles.started
        ? '이 대화는 이 프로필로 이어 갑니다. 다른 프로필을 고르면 그 프로필로 새 대화를 엽니다.'
        : '고르면 이 대화의 첫 질문부터 씁니다.';
    const title = `${what} ${how}`;
    profileBtn.title = title;
    profileBtn.setAttribute('aria-label', title);
    if (!profileMenu.hidden) fillProfileMenu();
  }

  function fillProfileMenu() {
    profileMenu.replaceChildren(el('div', 'ca-mode-menu-head', profiles.started ? '업무 프로필 · 고르면 새 대화로 시작' : '업무 프로필'));
    const items = [
      ...profiles.profiles.map((p) => ({ name: p.name, title: p.title, desc: [p.description, p.default && '기본 프로필'].filter(Boolean).join(' · ') })),
      { name: '', title: '프로필 없음', desc: '공통 지침만 씁니다.' },
    ];
    for (const p of items) {
      const current = profiles.current === p.name && profiles.why !== 'unchosen';
      const item = /** @type {HTMLButtonElement} */ (el('button', `ca-mode-item${current ? ' ca-current' : ''}`));
      item.type = 'button';
      item.setAttribute('role', 'menuitemradio');
      item.setAttribute('aria-checked', String(current));
      const text = el('span', 'ca-mode-item-text');
      text.append(el('span', 'ca-mode-item-name', p.title));
      if (p.desc) text.append(el('span', 'ca-mode-item-desc', p.desc));
      item.append(icon(p.name ? 'book' : 'circle'), text, current ? icon('check') : el('span', 'ca-mode-item-pad'));
      item.addEventListener('click', () => {
        closeProfileMenu();
        if (!current) host.post({ type: 'setProfile', name: p.name });
      });
      profileMenu.append(item);
    }
  }

  function closeProfileMenu() {
    if (profileMenu.hidden) return;
    profileMenu.hidden = true;
    profileBtn.setAttribute('aria-expanded', 'false');
  }

  profileBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!profileMenu.hidden) return closeProfileMenu();
    closePicker();
    closeModeMenu();
    closeMoreMenu();
    closeSessions(false);
    profileMenu.style.top = `${tabsRow.offsetTop + tabsRow.offsetHeight + 2}px`;
    fillProfileMenu();
    profileMenu.hidden = false;
    profileBtn.setAttribute('aria-expanded', 'true');
    /** @type {HTMLButtonElement | null} */ (profileMenu.querySelector('.ca-current, .ca-mode-item'))?.focus();
  });
  menuKeys(profileMenu, profileBtn, closeProfileMenu);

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
    addAttachments([{ path: p }]);
    closePicker();
    renderContext();
    autosize();
    input.focus();
  }

  /**
   * 첨부 목록 모양 맞추기: 경로 글은 파일 전체, {path, from, to}는 줄 범위. 모양이 틀린 것은 뺀다.
   * @param {unknown} list
   * @returns {{path: string, from?: number, to?: number}[]}
   */
  function attachList(list) {
    const line = (/** @type {unknown} */ v) => typeof v === 'number' && Number.isInteger(v) && v >= 1;
    /** @type {{path: string, from?: number, to?: number}[]} */
    const out = [];
    for (const x of Array.isArray(list) ? list : []) {
      if (typeof x === 'string' && x) out.push({ path: x });
      else if (x && typeof x.path === 'string' && x.path) {
        out.push(line(x.from) && line(x.to) && x.from <= x.to ? { path: x.path, from: x.from, to: x.to } : { path: x.path });
      }
    }
    return out;
  }

  /** @param {{path: string, from?: number, to?: number}} a */
  const attachKey = (a) => (a.from ? `${a.path}:${a.from}-${a.to}` : a.path);

  /** 줄 범위 글(파일 전체면 빈 글) @param {{from?: number, to?: number}} a */
  function attachRange(a) {
    if (!a.from) return '';
    return a.to && a.to !== a.from ? `${a.from}–${a.to}줄` : `${a.from}줄`;
  }

  /**
   * 첨부를 더한다(같은 것은 한 번, 상한까지). 넘친 것은 알린다.
   * @param {{path: string, from?: number, to?: number}[]} items
   */
  function addAttachments(items) {
    let dropped = 0;
    for (const a of items) {
      if (state.attachments.some((x) => attachKey(x) === attachKey(a))) continue;
      if (state.attachments.length >= ATTACH_MAX) dropped++;
      else state.attachments.push(a);
    }
    if (dropped) addNotice(`첨부는 ${ATTACH_MAX}개까지라 ${dropped}개는 붙이지 않았습니다.`);
  }

  function renderAttachments() {
    attachRow.replaceChildren(
      ...state.attachments.map((a) => {
        const p = a.path;
        const range = attachRange(a);
        const chip = el('span', 'ca-ctx-chip ca-att-chip');
        chip.title = range ? `${p} ${range}\n질문과 함께 이 줄들을 보냅니다(보낼 때의 내용).` : `${p}\n질문과 함께 파일 내용을 보냅니다.`;
        const rm = button('ca-ctx-toggle', undefined, 'x', '첨부 빼기');
        rm.addEventListener('click', () => {
          state.attachments = state.attachments.filter((x) => attachKey(x) !== attachKey(a));
          renderContext();
          input.focus();
        });
        chip.append(icon('at'), el('span', 'ca-ctx-name', p.slice(p.lastIndexOf('/') + 1)));
        if (a.from) chip.append(el('span', 'ca-ctx-loc', `:${a.from}${a.to !== a.from ? `–${a.to}` : ''}`));
        chip.append(rm);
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
    renderProfiles();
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
    closeMoreMenu();
    closeProfileMenu();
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
    'user', 'todos', 'delta', 'assistantEnd', 'toolStart', 'toolEnd', 'checkout', 'checkoutResolved', 'runConfirm', 'runConfirmResolved',
    'notice', 'error', 'memory', 'turnEnd',
  ]);

  /**
   * 저장해 둔 대화(또는 화면을 새로 만들었을 때 지금 대화)를 기록대로 다시 그린다.
   * past면 끝난 대화라서, 답하지 않은 체크아웃·실행 확인 카드는 더 누를 수 없게 한다.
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

  // ───────────── 실행 기록(run-log.js) ─────────────
  const rl = w.CodeAgentRunLog.create(kit, rlList, rlSummary);
  /** 지금 보이는 탭 */
  const runlog = { view: 'chat' };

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
      rl.reset();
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
    rl.stick = rlList.scrollHeight - rlList.scrollTop - rlList.clientHeight < 40;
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
      case 'attach':
        // 편집기에서 붙인 첨부(선택한 줄 범위나 파일 전체). 입력창으로 돌아가 바로 질문을 적게 한다.
        addAttachments(attachList(m.items));
        renderContext();
        input.focus();
        break;
      case 'fileResults':
        if (!pick.open || m.id !== pick.seq) break;
        pick.loading = false;
        pick.items = (Array.isArray(m.items) ? m.items : [])
          .map((/** @type {any} */ x) => x?.path)
          .filter((/** @type {unknown} */ p) => typeof p === 'string' && !state.attachments.some((a) => !a.from && a.path === p));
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
      case 'runConfirm':
        addRunConfirm(m);
        break;
      case 'runConfirmResolved':
        resolveRunConfirm(m);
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
      case 'profiles':
        if (Array.isArray(m.profiles)) {
          profiles = {
            profiles: m.profiles.filter((/** @type {any} */ p) => p && typeof p.name === 'string' && typeof p.title === 'string'),
            current: typeof m.current === 'string' ? m.current : '',
            why: typeof m.why === 'string' ? m.why : 'none',
            started: m.started === true,
          };
          renderProfiles();
        }
        break;
      case 'agent':
        // 이미 그린 답변의 이름·그림도 바꾼다.
        state.agentName = typeof m.name === 'string' ? m.name.trim().slice(0, 40) : '';
        state.agentAvatar = isAvatar(m.avatar) ? m.avatar : DEFAULT_AVATAR;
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
        syncTabsRow();
        renderTitle();
        break;
      case 'runLog':
        if (runlog.view !== 'runlog') break;
        rl.id = String(m.id ?? '');
        rl.reset();
        for (const e of Array.isArray(m.events) ? m.events : []) rl.add(e);
        rl.renderSummary();
        rlList.scrollTop = rlList.scrollHeight;
        break;
      case 'runEvent':
        if (runlog.view === 'runlog' && m.id === rl.id) rl.add(m.event);
        break;
      case 'runLogRequest':
        if (m.id === rl.id) rl.showRequest(m);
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
