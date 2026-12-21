// @ts-check
// 실행 기록 탭: 모델에 보낸 요청과 받은 응답, 툴 실행을 순서대로. 요청의 전체 프롬프트는 펼칠 때 호스트에서 받는다.
// IDE에 의존하지 않는다. chat.js가 create(kit, 목록, 요약줄)로 만든다.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else /** @type {any} */ (root).CodeAgentRunLog = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /** @param {any} kit panel-kit.js의 create() @param {HTMLElement} rlList @param {HTMLElement} rlSummary */
  function create(kit, rlList, rlSummary) {
    const { el, button, host, copyText, compact } = kit;
    // ───────────── 실행 기록 ─────────────
    /**
     * @typedef {{ item: HTMLElement, row: HTMLButtonElement, meta: HTMLElement, detail: HTMLElement,
     *   fill: ((d: HTMLElement) => void) | null, filled: boolean }} RlRow
     */
    const runlog = {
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
          const facts = [e.model, e.harnessVersion && `하네스 ${e.harnessVersion}`, e.skillsVersion && `스킬 ${e.skillsVersion}`, e.profile && `프로필 ${e.profile}`].filter(Boolean);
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

    return {
      /** 보고 있는 대화 ID(그 대화의 기록만 받는다) */
      get id() {
        return runlog.id;
      },
      set id(v) {
        runlog.id = v;
      },
      /** 맨 아래를 따라가는지(사용자가 위로 올리면 멈춘다) */
      get stick() {
        return runlog.stick;
      },
      set stick(v) {
        runlog.stick = v;
      },
      reset: rlReset,
      add: rlAdd,
      renderSummary: rlRenderSummary,
      showRequest: rlShowRequest,
    };
  }

  return { create };
});
