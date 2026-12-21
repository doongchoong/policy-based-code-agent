#!/usr/bin/env node
// 실제 LLM 없이 확장을 시연하는 모의 서버. 확장의 기능별 주소를 모두 이 서버 한 곳으로 둘 수 있다.
//   /v1/models, /v1/chat/completions   LLM API(OpenAI 호환)          → codeAgent.llmUrl = http://127.0.0.1:4000
//   /config                            원격 설정(업무 프로필 예시 둘 포함) → codeAgent.configUrl = http://127.0.0.1:4000/config
//   /skills, /skills/{name}            스킬 목록과 SKILL.md 본문(지어낸 예시) → codeAgent.skillsUrl = http://127.0.0.1:4000/skills
//   /mcp                               MCP 2026-07-28(무상태) 서버 흉내. 지어낸 조회 툴 6개 → codeAgent.mcpUrl
//                                      서비스 IO(io_*), 표준 용어 사전(dict_*: 용어 → 변수명·컬럼명), DB 스키마(db_*: 구조만)
// 모델은 두 가지 중 하나:
//   npm run mock                                             각본대로 움직이는 가짜 모델
//     glob → read_file → (질문에 "고쳐/수정/바꿔"가 있으면) plan_edits → edit_file
//     질문에 "서비스/전문/IO"가 있으면 load_skill → io_search_service → io_get_service_io
//     (load_skill은 스킬 목록에 legacy-service-io가 있을 때만. 업무 프로필 "배치 개발"은 이 스킬이 없어 바로 검색)
//     질문에 "○○ 테이블"이 있으면 db_search_tables → db_get_table, 금액·번호·코드 등으로 끝나는 한글 용어와
//     "변수/컬럼/이름/추가"가 있으면 dict_make_names(예: "금일결제금액 컬럼을 주문 테이블에 추가하려면?")
//   UPSTREAM=https://opencode.ai/inference/go/openai npm run mock
//     LLM 요청만 그 서버로 넘긴다(확장이 보낸 Authorization·세션 헤더를 그대로 전달). 스킬·MCP는 여기서 답한다.
//     실제 모델이 스킬과 MCP 툴을 어떻게 쓰는지 볼 수 있다. MODEL로 모델 이름을 바꾼다.
// 할 수 있는 일:
//   /config가 allowedTools(할 수 있는 일 목록)를 준다. 확장은 목록에 있는 툴만 모델에게 준다.
//   LLM 요청은 프록시처럼 검사한다: 툴 목록이나 지난 툴 호출에 목록 밖 툴이 있으면 403으로 막는다(확장을 고쳐 툴을 더해도 막힘).
//   UPSTREAM 모델의 답도 검사한다: 목록 밖 툴 호출이 있으면 확장에 넘기지 않고 끊는다(서버 규격 7장 5번).
//   각본 모델은 요청의 툴 목록 안에서만 부르므로 걸릴 일이 없다.
//   POLICY=off면 이 검사들을 건너뛴다. 앞에 정책을 검사하는 게이트웨이가 있을 때 쓴다(server-sample/README.md).
// 기본 포트 4000(PORT 환경 변수로 바꿈)
import http from 'node:http';

const PORT = Number(process.env.PORT ?? 4000);
const UPSTREAM = (process.env.UPSTREAM ?? '').replace(/\/+$/, '');
const MODEL = process.env.MODEL ?? (UPSTREAM ? 'deepseek-v4.1-flash' : 'mock-model');
const SESSION_HEADER = process.env.SESSION_HEADER ?? (UPSTREAM.includes('opencode.ai') ? 'x-opencode-session' : '');
const POLICY_OFF = process.env.POLICY === 'off';
let remainingRequests = 100;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'user') return messages[i].content ?? '';
  return '';
}

/** 마지막 user 메시지 이후의 툴 호출과 결과 목록 */
function exchangesSinceUser(messages) {
  const lastUser = messages.map((m) => m.role).lastIndexOf('user');
  const out = [];
  for (const m of messages.slice(lastUser + 1)) {
    if (m.role === 'assistant' && m.tool_calls) {
      for (const c of m.tool_calls) {
        let args = {};
        try {
          args = JSON.parse(c.function.arguments || '{}');
        } catch {}
        out.push({ id: c.id, name: c.function.name, args, result: '' });
      }
    } else if (m.role === 'tool') {
      const ex = out.find((e) => e.id === m.tool_call_id);
      if (ex) ex.result = m.content ?? '';
    }
  }
  return out;
}

function stripLineNumbers(result) {
  return result
    .split('\n')
    .filter((l) => /^\s*\d+\t/.test(l))
    .map((l) => l.replace(/^\s*\d+\t/, ''));
}

function commentFor(path) {
  if (/\.(py|sh|rb|ya?ml|toml|properties)$/i.test(path)) return '# 에이전트 시연: 모의 서버가 추가한 줄';
  if (/\.(sql)$/i.test(path)) return '-- 에이전트 시연: 모의 서버가 추가한 줄';
  if (/\.(md|txt)$/i.test(path)) return '(에이전트 시연: 모의 서버가 추가한 줄)';
  if (/\.(xml|html)$/i.test(path)) return '<!-- 에이전트 시연: 모의 서버가 추가한 줄 -->';
  return '// 에이전트 시연: 모의 서버가 추가한 줄';
}

// ───────────── 지어낸 예시 스킬 ─────────────
const SKILLS = {
  'legacy-service-io': {
    description: '레거시 서비스 IO(전문) 정의를 찾을 때. 서비스 ID, 입력·출력 필드, 필드 길이를 묻거나 서비스를 호출하는 코드를 쓸 때 먼저 읽는다.',
    body: `---
name: legacy-service-io
description: 레거시 서비스 IO(전문) 정의를 찾을 때
---
# 서비스 IO 조회

1. 서비스 ID를 모르면 io_search_service로 업무 이름(예: "주문취소")을 검색한다. 결과가 여러 건이면 개발자에게 어느 것인지 묻는다.
2. 정확한 ID로 io_get_service_io를 불러 입력·출력 필드를 받는다. 필드를 추측해서 쓰지 않는다.
3. 답할 때는 필드를 표로 보여 준다: 필드, 타입(길이), 필수, 설명.
4. 결과 끝의 "기준" 시각을 함께 알린다(동기화 사본이라 최신이 아닐 수 있음).
5. 코드에 전문을 매핑할 때는 필드 길이를 넘지 않는지 검사하는 코드를 함께 제안한다.`,
  },
  'mybatis-mapper-rules': {
    description: 'MyBatis 매퍼 XML을 고치거나 새로 쓸 때 지키는 팀 규칙(파라미터 바인딩, 동적 SQL, 페이징).',
    body: `---
name: mybatis-mapper-rules
description: MyBatis 매퍼 XML 팀 규칙
---
# MyBatis 매퍼 규칙

- 값은 #{}로만 바인딩한다. \${}는 정렬 컬럼처럼 허용 목록으로 검사한 값에만 쓴다.
- WHERE는 <where>와 <if>로 만든다. "WHERE 1=1"은 쓰지 않는다.
- 페이징은 공통 include(paging.head / paging.tail)를 쓴다.
- resultType 대신 resultMap을 쓰고, 컬럼 별칭은 카멜 표기로 맞춘다.`,
  },
  'commit-message': {
    description: '커밋 메시지나 변경 요약을 쓸 때 쓰는 팀 형식.',
    body: `---
name: commit-message
description: 팀 커밋 메시지 형식
---
# 커밋 메시지

[업무코드] 한 줄 요약 (50자 이내)

- 무엇을 왜 바꿨는지
- 영향 받는 서비스 ID
- 요청 번호: REQ-xxxx`,
  },
};

// ───────────── 지어낸 레거시 서비스 IO (MCP 툴) ─────────────
const SERVICES = [
  {
    id: 'SVC_ORD_001',
    name: '주문취소',
    input: [['ORD_NO', 'string(20)', 'Y', '주문번호'], ['CNCL_RSN_CD', 'string(2)', 'Y', '취소사유코드 01 고객요청, 02 재고부족'], ['USER_ID', 'string(12)', 'Y', '처리자 ID']],
    output: [['RSLT_CD', 'string(4)', '', '0000 정상, E409 마감되어 취소 불가'], ['CNCL_DTM', 'string(14)', '', '취소일시 YYYYMMDDHH24MISS']],
  },
  {
    id: 'SVC_ORD_002',
    name: '주문조회',
    input: [['ORD_NO', 'string(20)', 'Y', '주문번호']],
    output: [['ORD_STAT_CD', 'string(2)', '', '10 접수, 20 결제, 30 마감, 90 취소'], ['ORD_AMT', 'number(15)', '', '주문금액'], ['CLOSE_DTM', 'string(14)', '', '마감일시(마감 전이면 빈 값)']],
  },
  {
    id: 'SVC_ORD_010',
    name: '주문취소이력조회',
    input: [['ORD_NO', 'string(20)', 'Y', '주문번호'], ['FROM_DT', 'string(8)', 'N', '조회 시작일']],
    output: [['HIST_CNT', 'number(5)', '', '이력 건수'], ['HIST_LIST', 'array', '', '취소 이력(CNCL_DTM, CNCL_RSN_CD, USER_ID)']],
  },
  {
    id: 'SVC_DLV_003',
    name: '배송상태조회',
    input: [['ORD_NO', 'string(20)', 'Y', '주문번호']],
    output: [['DLV_STAT_CD', 'string(2)', '', '10 준비, 20 출고, 30 배송중, 40 완료']],
  },
];
const SYNCED = '2026-12-18 02:00 동기화 사본';

// ───────────── 지어낸 표준 용어 사전 (MCP 툴) ─────────────
// 이름은 모델이 아니라 사전이 만든다: 용어를 표준 단어로 나누고(긴 단어부터), 단어마다 영문 약어를 붙인다.
// 등록된 표준 용어면 그 이름을 그대로 쓰고(낱말로 나눈 것과 다를 수 있음), 맨 끝 단어(분류어)가 도메인(타입·길이)을 정한다.
// 사전에 없는 말이 있으면 이름을 만들지 않는다(모델이 지어내지 않게).
const WORDS = {
  금일: 'tdy', 전일: 'prv', 결제: 'stlt', 주문: 'ord', 고객: 'cust', 계좌: 'acnt', 취소: 'cncl', 사유: 'rsn',
  수단: 'mthd', 상태: 'stat', 마감: 'close', 매수: 'buy', 매도: 'sell', 체결: 'cntr', 사업자: 'bzpr', 등록: 'reg',
  금액: 'amt', 수량: 'qty', 번호: 'no', 코드: 'cd', 일자: 'dt', 일시: 'dtm', 명: 'nm', 여부: 'yn',
};
/** 분류어(맨 끝 단어) → 도메인 */
const DOMAINS = {
  금액: 'NUMBER(18)', 수량: 'NUMBER(15)', 번호: 'VARCHAR2(20)', 코드: 'VARCHAR2(10)', 일자: 'CHAR(8) YYYYMMDD',
  일시: 'CHAR(14) YYYYMMDDHH24MISS', 명: 'VARCHAR2(100)', 여부: 'CHAR(1) Y/N',
};
/** 등록된 표준 용어: 낱말을 이은 것과 이름이 다른 것(사업자등록번호 → bzpr_reg_no가 아니라 brno) */
const TERMS = { 사업자등록번호: { name: 'brno', domain: '번호' }, 고객번호: { name: 'cust_no', domain: '번호' } };
/** 금칙어·비슷한 말 → 표준 단어 */
const SYNONYMS = { 당일: '금일', 오늘: '금일', 결재: '결제', 가격: '금액', 날짜: '일자', 구분: '코드' };
const DICT_SYNCED = '표준 용어 사전 2026-12-18 판';
const DICT_MAX = 50;

const camel = (snake) => snake.replace(/_([a-z])/g, (_, c) => c.toUpperCase());

/** 용어 하나를 이름으로. 사전에 없는 말이 있으면 name 없이 unknown만 */
function makeName(term) {
  const t = String(term ?? '').replace(/\s+/g, '');
  if (TERMS[t]) return { term: t, name: TERMS[t].name, how: '등록된 표준 용어', domain: TERMS[t].domain, replaced: [], unknown: [] };
  const keys = [...Object.keys(WORDS), ...Object.keys(SYNONYMS)].sort((a, b) => b.length - a.length);
  const words = [];
  const replaced = [];
  const unknown = [];
  let miss = '';
  for (let i = 0; i < t.length; ) {
    const k = keys.find((w) => t.startsWith(w, i));
    if (!k) {
      miss += t[i++];
      continue;
    }
    if (miss) unknown.push(miss), (miss = '');
    const word = SYNONYMS[k] ?? k;
    if (SYNONYMS[k]) replaced.push(`${k}→${word}`);
    words.push(word);
    i += k.length;
  }
  if (miss) unknown.push(miss);
  const last = words.at(-1);
  if (unknown.length || !words.length) return { term: t, unknown: unknown.length ? unknown : [t], replaced, words };
  return { term: t, name: words.map((w) => WORDS[w]).join('_'), how: words.map((w) => `${w}(${WORDS[w]})`).join('+'), domain: DOMAINS[last] ? last : undefined, replaced, unknown };
}

function makeNamesText(terms) {
  const lines = terms.map((term) => {
    const r = makeName(term);
    if (!r.name) return `${r.term} → 이름을 만들지 못함 | 사전에 없는 말: ${r.unknown.join(', ')}. 이름을 지어내지 말고 개발자에게 알리세요.`;
    const domain = r.domain ? `도메인 ${r.domain} ${DOMAINS[r.domain]}` : '도메인 없음(맨 끝 단어가 금액·번호·코드 같은 분류어가 아님. 개발자에게 확인)';
    const fixed = r.replaced.length ? ` | 표준어로 바꿈: ${r.replaced.join(', ')}` : '';
    return `${r.term} → ${r.name} | 자바 ${camel(r.name)} | 컬럼 ${r.name.toUpperCase()} | ${r.how} | ${domain}${fixed}`;
  });
  return `${lines.join('\n')}\n(기준: ${DICT_SYNCED})`;
}

/** 한글 단어·용어, 영문 약어, 이미 있는 이름(tdy_stlt_amt, tdyStltAmt)으로 찾는다. */
function lookupText(keyword) {
  const kw = String(keyword ?? '').trim();
  const byAbbr = Object.fromEntries(Object.entries(WORDS).map(([ko, en]) => [en, ko]));
  const termByName = Object.fromEntries(Object.entries(TERMS).map(([ko, t]) => [t.name, ko]));
  const out = [];
  // 이미 있는 이름: 약어마다 한글로
  const parts = kw.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase().split('_').filter(Boolean);
  if (termByName[parts.join('_')]) out.push(`${kw} = ${termByName[parts.join('_')]}(등록된 표준 용어)`);
  else if (parts.length > 1 && parts.every((x) => byAbbr[x])) out.push(`${kw} = ${parts.map((x) => byAbbr[x]).join('')} (${parts.map((x) => `${x}=${byAbbr[x]}`).join(', ')})`);
  for (const [ko, en] of Object.entries(WORDS)) {
    if (ko === kw || en === kw.toLowerCase() || (kw.length > 1 && ko.includes(kw))) out.push(`표준 단어 ${ko} = ${en}${DOMAINS[ko] ? `(분류어, 도메인 ${DOMAINS[ko]})` : ''}`);
  }
  for (const [ko, t] of Object.entries(TERMS)) if (kw.length > 1 && (ko.includes(kw) || t.name === kw.toLowerCase())) out.push(`표준 용어 ${ko} = ${t.name}`);
  for (const [bad, good] of Object.entries(SYNONYMS)) if (bad === kw) out.push(`${bad}: 표준어가 아님 → ${good}(${WORDS[good]})`);
  return out.length ? `${[...new Set(out)].join('\n')}\n(기준: ${DICT_SYNCED})` : undefined;
}

// ───────────── 지어낸 DB 스키마 (MCP 툴) ─────────────
// 구조(메타 정보)만 준다. 데이터 행은 다루지 않는다(운영 DB가 아니라 메타 정보를 모은 곳에서 읽는다고 본다).
const TABLES = [
  {
    name: 'TB_ORD',
    comment: '주문',
    columns: [
      ['ORD_NO', 'VARCHAR2(20)', 'N', 'PK', '주문번호'],
      ['CUST_NO', 'VARCHAR2(20)', 'N', '', '고객번호'],
      ['ORD_DT', 'CHAR(8)', 'N', '', '주문일자'],
      ['ORD_STAT_CD', 'VARCHAR2(10)', 'N', '', '주문상태코드 10 접수, 20 결제, 30 마감, 90 취소'],
      ['ORD_AMT', 'NUMBER(18)', 'N', '', '주문금액'],
      ['CLOSE_DTM', 'CHAR(14)', 'Y', '', '마감일시'],
    ],
    indexes: ['PK_TB_ORD (ORD_NO)', 'IX_TB_ORD_01 (CUST_NO, ORD_DT)'],
  },
  {
    name: 'TB_ORD_CNCL_HIST',
    comment: '주문취소이력',
    columns: [
      ['ORD_NO', 'VARCHAR2(20)', 'N', 'PK', '주문번호'],
      ['CNCL_SEQ', 'NUMBER(5)', 'N', 'PK', '취소순번'],
      ['CNCL_DTM', 'CHAR(14)', 'N', '', '취소일시'],
      ['CNCL_RSN_CD', 'VARCHAR2(10)', 'N', '', '취소사유코드 01 고객요청, 02 재고부족'],
      ['USER_ID', 'VARCHAR2(12)', 'N', '', '처리자 ID'],
    ],
    indexes: ['PK_TB_ORD_CNCL_HIST (ORD_NO, CNCL_SEQ)'],
  },
  {
    name: 'TB_STLT',
    comment: '결제',
    columns: [
      ['STLT_NO', 'VARCHAR2(20)', 'N', 'PK', '결제번호'],
      ['ORD_NO', 'VARCHAR2(20)', 'N', '', '주문번호'],
      ['STLT_MTHD_CD', 'VARCHAR2(10)', 'N', '', '결제수단코드 01 카드, 02 계좌이체'],
      ['STLT_AMT', 'NUMBER(18)', 'N', '', '결제금액'],
      ['STLT_DTM', 'CHAR(14)', 'N', '', '결제일시'],
    ],
    indexes: ['PK_TB_STLT (STLT_NO)', 'IX_TB_STLT_01 (ORD_NO)'],
  },
];
const DB_SYNCED = '메타 정보 2026-12-18 02:00 사본';

const MCP_TOOLS = [
  {
    name: 'io_search_service',
    title: '서비스 IO 검색',
    description: '업무 이름이나 서비스 ID 일부로 레거시 서비스를 검색합니다. ID를 모르면 먼저 이것을 쓰세요. 최대 20건.',
    inputSchema: { type: 'object', properties: { keyword: { type: 'string', description: '업무 이름 또는 서비스 ID 일부' } }, required: ['keyword'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'io_get_service_io',
    title: '서비스 IO 상세',
    description: '서비스 ID로 입력·출력 필드 정의를 가져옵니다. 정확한 ID가 필요합니다(io_search_service로 찾기).',
    inputSchema: { type: 'object', properties: { serviceId: { type: 'string', description: '예: SVC_ORD_001' } }, required: ['serviceId'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'dict_make_names',
    title: '표준 용어로 이름 만들기',
    description: `한글 업무 용어를 표준 단어로 나눠 변수명·컬럼명을 만듭니다(예: 금일결제금액 → tdy_stlt_amt, 자바 tdyStltAmt). 변수명·컬럼명을 새로 지을 때는 반드시 이것을 쓰고 결과의 이름을 그대로 쓰세요. 도메인(타입·길이)도 알려 줍니다. 사전에 없는 말이 있으면 이름을 지어내지 말고 개발자에게 알리세요. 한 번에 ${DICT_MAX}개까지.`,
    inputSchema: {
      type: 'object',
      properties: { terms: { type: 'array', items: { type: 'string' }, description: '한글 용어 목록. 예: ["금일결제금액", "고객번호"]' } },
      required: ['terms'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'dict_lookup',
    title: '표준 단어 찾기',
    description: '표준 단어·용어를 찾습니다. 한글(예: 결제), 영문 약어(예: stlt), 이미 있는 이름(예: tdy_stlt_amt, tdyStltAmt)으로 찾을 수 있습니다. 코드에 있는 이름의 뜻을 알아볼 때 씁니다.',
    inputSchema: { type: 'object', properties: { keyword: { type: 'string', description: '한글 단어, 영문 약어, 또는 이름' } }, required: ['keyword'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'db_search_tables',
    title: 'DB 테이블 검색',
    description: '테이블 이름·설명이나 컬럼 이름·설명 일부로 테이블을 찾습니다. 구조(메타 정보)만 다루며 데이터는 조회하지 않습니다. 최대 20건.',
    inputSchema: { type: 'object', properties: { keyword: { type: 'string', description: '예: 주문, 결제금액, STLT_AMT' } }, required: ['keyword'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'db_get_table',
    title: 'DB 테이블 상세',
    description: '테이블 이름으로 컬럼(이름·타입·NULL 여부·PK·설명)과 인덱스를 가져옵니다. 정확한 이름이 필요합니다(db_search_tables로 찾기). 데이터는 주지 않습니다.',
    inputSchema: { type: 'object', properties: { table: { type: 'string', description: '예: TB_ORD' } }, required: ['table'] },
    annotations: { readOnlyHint: true },
  },
];

// ───────────── 업무 프로필(지어낸 예시) ─────────────
// 개발자가 패널에서 고른다. 지침을 더하고, 보여 줄 스킬을 좁힌다(권한은 그대로). 기본 프로필이 없어 처음엔 고르라고 알린다.
const PROFILES = [
  {
    name: 'framework',
    title: '표준 프레임워크',
    description: '화면·서비스·매퍼로 나뉜 업무 코드',
    instructions: [
      '- 업무 코드는 컨트롤러 → 서비스 → 매퍼 순서로 따라가며 찾는다.',
      '- 서비스 메서드 하나는 거래 하나다. 거래 안에서 다른 서비스의 거래를 새로 열지 않는다.',
      '- SQL은 매퍼 XML에만 둔다. 자바 코드에 SQL 글을 만들지 않는다.',
    ].join('\n'),
    skills: ['legacy-service-io', 'mybatis-mapper-rules', 'commit-message'],
  },
  {
    name: 'batch',
    title: '배치 개발',
    description: '정해진 시각에 도는 대량 처리 작업',
    instructions: [
      '- 배치 작업은 다시 돌려도 결과가 같게 짠다(이미 처리한 건은 건너뜀).',
      '- 건마다 커밋하지 않고 정해진 묶음 크기로 커밋한다.',
      '- 실패한 건은 기록하고 다음 건으로 넘어간다. 작업 전체를 멈추는 것은 설정 오류일 때뿐이다.',
    ].join('\n'),
    skills: ['mybatis-mapper-rules', 'commit-message'],
  },
];

// ───────────── 할 수 있는 일 ─────────────
// 삭제·이름 바꾸기(delete_file, rename_file)는 넣지 않았다. 목록을 고치면 다음 대화부터 그대로 따른다.
const ALLOWED_TOOLS = [
  'read_file',
  'glob',
  'grep',
  'plan_edits',
  'edit_file',
  'write_file',
  'get_problems',
  'todo_write',
  'find_symbol',
  'file_outline',
  'go_to_definition',
  'find_references',
  'open_file',
  'explore',
  'load_skill',
  ...MCP_TOOLS.map((t) => t.name),
];

/**
 * 프록시 검사. 요청의 툴 목록과 대화 기록의 툴 호출이 모두 할 수 있는 일 목록 안에 있는지 본다.
 * 밖이 있으면 그 이름들을 돌려준다(→ 403). 지난 호출까지 보는 것은, 확장을 고쳐 목록 밖 툴을 몰래 실행하고
 * 결과를 돌려보내는 것도 막기 위해서다.
 */
function policyViolation(request) {
  const allowed = new Set(ALLOWED_TOOLS);
  const names = new Set();
  for (const t of request.tools ?? []) names.add(t?.function?.name);
  for (const m of request.messages ?? []) for (const c of m.tool_calls ?? []) names.add(c?.function?.name);
  return [...names].filter((n) => typeof n === 'string' && !allowed.has(n));
}

function callMcpTool(name, args) {
  const text = (t, isError = false) => ({ content: [{ type: 'text', text: t }], isError });
  if (name === 'io_search_service') {
    const kw = String(args.keyword ?? '').trim();
    if (!kw) return text('keyword가 비어 있습니다. 업무 이름(예: 주문취소)으로 다시 검색하세요.', true);
    const hits = SERVICES.filter((s) => s.name.includes(kw) || s.id.includes(kw.toUpperCase()) || kw.includes(s.name));
    if (!hits.length) return text(`"${kw}"(으)로 검색된 서비스가 없습니다. 다른 업무 이름으로 검색하세요.`, true);
    return text(`${hits.length}건 검색됨: ${hits.map((s) => `${s.id} ${s.name}`).join(', ')}. 정확한 ID로 io_get_service_io를 호출하세요. (기준: ${SYNCED})`);
  }
  if (name === 'io_get_service_io') {
    const s = SERVICES.find((x) => x.id === String(args.serviceId ?? '').trim().toUpperCase());
    if (!s) return text('서비스를 찾을 수 없습니다. io_search_service로 먼저 검색하세요.', true);
    const rows = (list) => list.map(([f, t, req, d]) => `${f} ${t}${req === 'Y' ? ' 필수' : ''} ${d}`).join('\n');
    return text(`${s.id} ${s.name}\n[입력]\n${rows(s.input)}\n[출력]\n${rows(s.output)}\n(기준: ${SYNCED})`);
  }
  if (name === 'dict_make_names') {
    const terms = Array.isArray(args.terms) ? args.terms.filter((t) => typeof t === 'string' && t.trim()) : [];
    if (!terms.length) return text('terms가 비어 있습니다. 한글 용어 목록(예: ["금일결제금액"])으로 다시 부르세요.', true);
    if (terms.length > DICT_MAX) return text(`한 번에 ${DICT_MAX}개까지입니다. 나눠서 부르세요.`, true);
    return text(makeNamesText(terms));
  }
  if (name === 'dict_lookup') {
    const found = lookupText(args.keyword);
    return found ? text(found) : text(`"${String(args.keyword ?? '')}"에 맞는 표준 단어가 없습니다. 지어내지 말고 개발자에게 알리세요.`, true);
  }
  if (name === 'db_search_tables') {
    const kw = String(args.keyword ?? '').trim().toUpperCase();
    if (!kw) return text('keyword가 비어 있습니다. 업무 이름(예: 주문)이나 컬럼 이름으로 다시 검색하세요.', true);
    const hits = TABLES.map((t) => ({ t, cols: t.columns.filter(([n, , , , c]) => n.includes(kw) || c.includes(kw)) })).filter(
      ({ t, cols }) => t.name.includes(kw) || t.comment.includes(kw) || cols.length,
    );
    if (!hits.length) return text(`"${kw}"(으)로 찾은 테이블이 없습니다. 다른 이름으로 검색하세요.`, true);
    // 테이블 이름·설명이 맞으면 테이블만, 컬럼만 맞으면 맞은 컬럼(5개까지)도 보인다.
    const lines = hits.slice(0, 20).map(({ t, cols }) => {
      const byTable = t.name.includes(kw) || t.comment.includes(kw);
      const shown = cols.slice(0, 5).map(([n, , , , c]) => `${n} ${c.split(' ')[0]}`).join(', ');
      return `${t.name} ${t.comment} (컬럼 ${t.columns.length}개)${byTable ? '' : ` 맞은 컬럼: ${shown}${cols.length > 5 ? ' …' : ''}`}`;
    });
    return text(`${hits.length}건:\n${lines.join('\n')}\n정확한 이름으로 db_get_table을 부르세요. (기준: ${DB_SYNCED})`);
  }
  if (name === 'db_get_table') {
    const t = TABLES.find((x) => x.name === String(args.table ?? '').trim().toUpperCase());
    if (!t) return text('테이블을 찾을 수 없습니다. db_search_tables로 먼저 검색하세요.', true);
    const cols = t.columns.map(([n, type, nullable, pk, c]) => `${n} ${type}${nullable === 'N' ? ' NOT NULL' : ''}${pk ? ` ${pk}` : ''} ${c}`).join('\n');
    return text(`${t.name} ${t.comment}\n[컬럼]\n${cols}\n[인덱스]\n${t.indexes.join('\n')}\n(구조만, 데이터는 주지 않음. 기준: ${DB_SYNCED})`);
  }
  return undefined;
}

function handleMcp(req, body) {
  let msg;
  try {
    msg = JSON.parse(body || '{}');
  } catch {
    return { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON이 아닙니다' } };
  }
  const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
  console.log(`[mock] MCP ${msg.method}${msg.params?.name ? ` ${msg.params.name}` : ''} (프로토콜 ${req.headers['mcp-protocol-version'] ?? '없음'})`);
  if (msg.method === 'tools/list') return reply({ tools: MCP_TOOLS });
  if (msg.method === 'tools/call') {
    const r = callMcpTool(msg.params?.name, msg.params?.arguments ?? {});
    return r ? reply(r) : fail(-32602, `없는 툴: ${msg.params?.name}`);
  }
  return fail(-32601, `지원하지 않는 메서드: ${msg.method}`);
}

// ───────────── 모델의 답 검사(서버 규격 7장 5번) ─────────────
// server-sample/gateway.py의 CallNames, relay_stream과 같은 규칙이다.

const TOOL_CALL_BLOCKED = 'tool_call_blocked';

/**
 * 모델의 답에 든 툴 호출 이름을 확장과 같은 규칙으로 모은다(src/core/sse.ts의 CompletionAccumulator).
 * index로 호출을 가리고, 없으면 id로, id도 없으면 바로 앞 호출의 이어지는 조각으로 본다.
 * 이름 조각은 앞 조각과 다를 때만 이어 붙인다. 확장이 보지 않는 choices[1] 이후도 같이 검사한다(더 엄격하게).
 */
class CallNames {
  constructor() {
    /** @type {Map<number, Map<unknown, {id: string, name: string}>>} */
    this.choices = new Map();
    this.invalid = false;
    this.deltas = 0;
  }

  push(chunk) {
    if (!chunk || typeof chunk !== 'object') return;
    let choices = chunk.choices;
    if (choices && typeof choices === 'object' && !Array.isArray(choices)) choices = [choices['0']];
    if (!Array.isArray(choices)) return;
    choices.forEach((choice, n) => {
      if (!choice || typeof choice !== 'object') return;
      const delta = choice.delta ?? choice.message;
      if (delta && typeof delta === 'object' && Array.isArray(delta.tool_calls)) {
        if (!this.choices.has(n)) this.choices.set(n, new Map());
        this.calls(this.choices.get(n), delta.tool_calls);
      }
    });
  }

  calls(calls, deltas) {
    const length = () => Math.max(-1, ...[...calls.keys()].filter((k) => Number.isInteger(k))) + 1;
    for (const tc of deltas) {
      if (!tc || typeof tc !== 'object') continue;
      this.deltas++;
      let key;
      if (typeof tc.index === 'number' && tc.index >= 0) key = Number.isInteger(tc.index) ? tc.index : `frac:${tc.index}`;
      else {
        key = -1;
        if (typeof tc.id === 'string' && tc.id) {
          for (let k = 0; k < length(); k++) {
            if (calls.get(k)?.id === tc.id) {
              key = k;
              break;
            }
          }
          if (key === -1) key = length();
        } else key = length() - 1;
        if (key === -1) key = length();
      }
      if (!calls.has(key)) calls.set(key, { id: '', name: '' });
      const slot = calls.get(key);
      if (typeof tc.id === 'string' && tc.id) slot.id = tc.id;
      const name = tc.function && typeof tc.function === 'object' ? tc.function.name : undefined;
      if (name === undefined || name === null || name === '' || name === 0 || name === false) continue;
      if (typeof name !== 'string') {
        this.invalid = true; // 이름이 글이 아니면 정상적인 호출이 아니다
        continue;
      }
      if (name !== slot.name) slot.name += name;
    }
  }

  names() {
    const out = new Set();
    for (const calls of this.choices.values()) for (const c of calls.values()) if (c.name) out.add(c.name);
    return [...out].sort();
  }
}

/** 답의 툴 호출 가운데 할 수 있는 일 목록 밖인 것 */
function responseBlocked(watch) {
  const allowed = new Set(ALLOWED_TOOLS);
  const blocked = watch.names().filter((n) => !allowed.has(n));
  if (watch.invalid) blocked.push('(이름이 글이 아닌 호출)');
  return blocked;
}

const blockedError = (blocked) => ({
  error: {
    type: 'policy',
    code: TOOL_CALL_BLOCKED,
    tools: blocked,
    message: `허용되지 않은 툴(${blocked.join(', ')})을 부르려 했습니다. 질문을 바꿔 다시 보내세요.`,
  },
});

/** SSE 이벤트 하나(줄 목록)의 data 값. 확장처럼 data: 줄만 모아 줄바꿈으로 잇는다. */
function sseEventData(lines) {
  const data = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, ''));
  return data.length ? data.join('\n') : undefined;
}

/**
 * SSE를 중계하며 검사한다. 글은 받는 대로 넘기고, 툴 호출 조각이 나온 뒤로는 답이 끝날 때까지 모아 둔다.
 * 끝에서 툴 이름이 모두 목록 안이면 모은 것을 넘기고, 하나라도 밖이면 버리고 error 한 줄로 끝낸다.
 */
async function relayChecked(upstream, res) {
  const watch = new CallNames();
  const decoder = new TextDecoder();
  /** @type {string[]} */
  const held = [];
  let holding = false;
  let lastWrite = Date.now();
  let buf = '';
  let event = [];
  const write = (text) => {
    res.write(text);
    lastWrite = Date.now();
  };
  const finish = (done) => {
    const blocked = responseBlocked(watch);
    if (blocked.length) {
      console.log(`[mock] 모델의 답 차단(목록 밖 툴 호출): ${blocked.join(', ')}`);
      write(`data: ${JSON.stringify(blockedError(blocked))}\n\ndata: [DONE]\n\n`);
    } else write(held.join('') + done);
    res.end();
  };
  /** 이벤트 하나를 처리한다. [DONE]이면 true */
  const handle = (lines) => {
    const raw = lines.map((l) => `${l}\n`).join('') + '\n';
    const data = sseEventData(lines);
    if (data === '[DONE]') {
      finish(raw);
      return true;
    }
    if (data !== undefined) {
      let chunk;
      try {
        chunk = JSON.parse(data);
      } catch {}
      const seen = watch.deltas;
      watch.push(chunk);
      holding = holding || watch.deltas > seen; // 첫 툴 호출 조각부터 끝까지 모은다
    }
    if (holding) {
      held.push(raw);
      // 모으는 동안 확장의 '응답 없음' 시간 한도가 차지 않게 SSE 주석을 보낸다(확장은 읽지 않음).
      if (Date.now() - lastWrite > 5000) write(':\n\n');
    } else write(raw);
    return false;
  };
  for await (const chunk of upstream.body) {
    buf += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      if (line !== '') {
        event.push(line);
        continue;
      }
      if (!event.length) continue;
      const lines = event;
      event = [];
      if (handle(lines)) return;
    }
  }
  buf += decoder.decode();
  if (buf.replace(/\r$/, '')) event.push(buf.replace(/\r$/, ''));
  if (event.length && handle(event)) return;
  finish(''); // [DONE] 없이 끝난 답도 모아 둔 것을 검사한 뒤 넘긴다
}

/** LLM 요청을 UPSTREAM으로 넘긴다. 확장이 보낸 인증·세션 헤더를 그대로 붙이고, 모델의 답은 검사하며 흘려보낸다. */
async function proxy(req, res, body) {
  const headers = { 'content-type': 'application/json' };
  for (const [k, v] of Object.entries(req.headers)) {
    if (k === 'authorization' || k === 'accept' || k === 'user-agent' || k.startsWith('x-')) headers[k] = String(v);
  }
  const upstream = await fetch(`${UPSTREAM}${req.url}`, { method: req.method, headers, body: req.method === 'POST' ? body : undefined });
  const out = {};
  upstream.headers.forEach((v, k) => {
    if (k === 'content-type' || k === 'retry-after' || k.startsWith('x-ratelimit-')) out[k] = v;
  });
  const checking = !POLICY_OFF && upstream.ok && req.method === 'POST' && req.url === '/v1/chat/completions';
  if (!checking) {
    res.writeHead(upstream.status, out);
    if (upstream.body) for await (const chunk of upstream.body) res.write(chunk);
    return res.end();
  }
  if (!(upstream.headers.get('content-type') ?? '').includes('text/event-stream')) {
    // 스트리밍이 아닌 답: 다 받아 보고, 막으면 헤더를 보내기 전이라 403으로.
    const text = await upstream.text();
    const watch = new CallNames();
    try {
      watch.push(JSON.parse(text));
    } catch {}
    const blocked = responseBlocked(watch);
    if (blocked.length) {
      console.log(`[mock] 모델의 답 차단(목록 밖 툴 호출): ${blocked.join(', ')}`);
      return res.writeHead(403, { 'Content-Type': 'application/json' }).end(JSON.stringify(blockedError(blocked)));
    }
    res.writeHead(upstream.status, out);
    return res.end(text);
  }
  res.writeHead(upstream.status, out);
  await relayChecked(upstream, res);
}

/** 시스템 프롬프트의 스킬 목록("- 이름: 설명")에 그 스킬이 있는지 */
function skillListed(messages, name) {
  const system = messages.find((m) => m.role === 'system')?.content;
  return typeof system === 'string' && system.split('\n').some((line) => line.startsWith(`- ${name}: `));
}

/** 대화 상태를 보고 다음 응답(text, call)을 정한다. */
function decide(messages, toolNames) {
  const wantsEdit = /고쳐|수정|바꿔|edit/i.test(lastUserText(messages));
  const exchanges = exchangesSinceUser(messages);
  const last = exchanges.at(-1);
  const find = (name) => exchanges.filter((e) => e.name === name).at(-1);

  // 이름·테이블 질문: "○○ 테이블"이 있으면 DB 스키마로 찾고, 한글 용어(금액·번호·코드… 로 끝남)가 있으면 사전으로 이름을 만든다.
  // 예: "금일결제금액 컬럼을 주문 테이블에 추가하려면?" → db_search_tables → db_get_table → dict_make_names → 정리
  const ask = lastUserText(messages);
  const terms = [...new Set(ask.match(/[가-힣]+(?:금액|수량|번호|코드|일자|일시|여부)/g) ?? [])];
  const tableKw = /([가-힣A-Za-z_]+)\s*테이블/.exec(ask)?.[1];
  const wantsNames = terms.length > 0 && /변수|컬럼|이름|추가/.test(ask) && toolNames.has('dict_make_names');
  const wantsTable = Boolean(tableKw) && toolNames.has('db_search_tables') && toolNames.has('db_get_table');
  if (wantsNames || wantsTable) {
    const searched = find('db_search_tables');
    const table = find('db_get_table');
    const named = find('dict_make_names');
    if (wantsTable && !searched) return { text: `"${tableKw}" 테이블을 찾습니다.\n`, call: ['db_search_tables', { keyword: tableKw }] };
    if (wantsTable && !table) {
      const name = /TB_[A-Z_]+/.exec(searched.result)?.[0];
      if (!name) return { text: `테이블을 찾지 못했습니다. ${searched.result}` };
      return { text: `${name}의 컬럼을 봅니다.\n`, call: ['db_get_table', { table: name }] };
    }
    if (wantsNames && !named) return { text: '표준 용어 사전으로 이름을 만듭니다.\n', call: ['dict_make_names', { terms }] };
    const body = (r) => r.split('\n').filter((l) => !l.startsWith('(기준')).join('\n');
    const parts = [];
    if (table) parts.push(`### ${table.result.split('\n')[0]}\n\n\`\`\`\n${body(table.result).split('\n').slice(1).join('\n')}\n\`\`\``);
    if (named) parts.push(`### 표준 용어로 만든 이름\n\n\`\`\`\n${body(named.result)}\n\`\`\``);
    if (table && named) {
      const tableName = table.result.split(' ')[0];
      for (const line of body(named.result).split('\n')) {
        const m = /컬럼 (\w+) \|.*도메인 \S+ (\S+)/.exec(line);
        if (!m) continue;
        parts.push(table.result.includes(`\n${m[1]} `) ? `${tableName}에는 ${m[1]}이(가) 이미 있습니다.` : `${tableName}에 ${m[1]} ${m[2]} 컬럼을 추가하면 됩니다.`);
      }
    }
    return { text: `${parts.join('\n\n')}\n\n(모의 서버 각본 답변입니다.)` };
  }

  // 레거시 서비스 IO 질문: 스킬을 읽고 MCP 툴로 찾는다.
  if (/서비스|전문|\bIO\b/i.test(lastUserText(messages)) && toolNames.has('io_search_service')) {
    const keyword = /취소이력/.test(lastUserText(messages)) ? '주문취소이력' : /취소/.test(lastUserText(messages)) ? '주문취소' : '주문';
    // 스킬은 시스템 프롬프트의 스킬 목록에 있을 때만 읽는다(업무 프로필이 스킬을 좁히면 빠진다).
    if (!last && toolNames.has('load_skill') && skillListed(messages, 'legacy-service-io')) {
      return { text: '서비스 IO 조회 스킬을 먼저 읽겠습니다.\n', call: ['load_skill', { name: 'legacy-service-io' }] };
    }
    if (!last || last.name === 'load_skill') return { text: `"${keyword}" 서비스를 검색합니다.\n`, call: ['io_search_service', { keyword }] };
    if (last.name === 'io_search_service') {
      const id = /SVC_[A-Z]+_\d+/.exec(last.result)?.[0];
      if (!id) return { text: `서비스를 찾지 못했습니다. ${last.result}` };
      return { text: `${id}의 입출력을 확인합니다.\n`, call: ['io_get_service_io', { serviceId: id }] };
    }
    if (last.name === 'io_get_service_io') {
      const lines = last.result.split('\n');
      return { text: `## ${lines[0]}\n\n\`\`\`\n${lines.slice(1).join('\n')}\n\`\`\`\n\n(모의 서버 각본 답변입니다.)` };
    }
  }

  if (!last) return { text: '워크스페이스를 둘러볼게요.\n', call: ['glob', { pattern: '**/*' }] };

  switch (last.name) {
    case 'glob': {
      const paths = last.result.split('\n').map((l) => l.trim());
      const file =
        paths.find((l) => /\.(ts|js|java|py|go|cs|sql|xml)$/i.test(l)) ?? paths.find((l) => /\.(md|txt)$/i.test(l));
      if (!file) return { text: '읽을 만한 텍스트 파일을 찾지 못했습니다.' };
      return { text: `${file} 파일을 읽어 보겠습니다.\n`, call: ['read_file', { path: file }] };
    }
    case 'read_file': {
      const path = last.args.path;
      const lines = stripLineNumbers(last.result);
      if (!wantsEdit) {
        const first = lines.find((l) => l.trim()) ?? '';
        return {
          text: `${path}는 ${lines.length}줄짜리 파일입니다. 첫 줄은 "${first.trim()}"입니다.\n\n파일을 고치는 흐름을 보려면 "고쳐줘"라고 보내 보세요.`,
        };
      }
      return { text: '고칠 파일 목록을 먼저 제시하겠습니다.\n', call: ['plan_edits', { paths: [path] }] };
    }
    case 'plan_edits': {
      const read = find('read_file');
      const path = read?.args.path;
      const lines = stripLineNumbers(read?.result ?? '');
      const content = lines.join('\n');
      const target = lines.find((l) => l.trim().length > 3 && content.split(l).length === 2);
      if (!path || !target) return { text: '한 곳만 가리키는 줄을 찾지 못해 고치지 않았습니다.' };
      return {
        text: `${path}에 시연용 줄을 하나 추가하겠습니다.\n`,
        call: ['edit_file', { path, old_string: target, new_string: `${target}\n${commentFor(path)}` }],
      };
    }
    case 'edit_file': {
      if (last.result.includes('pending_checkout')) {
        return {
          text: '체크아웃 전이라 수정 내용을 변경 세트에 제안으로 쌓았습니다. 형상관리에서 체크아웃한 뒤, 아래 변경 세트에서 "적용"을 누르세요.',
        };
      }
      if (last.result.startsWith('오류')) return { text: `편집하지 못했습니다. ${last.result}` };
      return { text: '편집했습니다. 저장 전 상태이니 변경 세트의 "비교"로 확인한 뒤 저장하세요.' };
    }
    default:
      return { text: '끝났습니다.' };
  }
}

async function streamCompletion(res, messages, tools) {
  const { text, call } = decide(messages, new Set((tools ?? []).map((t) => t.function?.name)));
  remainingRequests = remainingRequests > 1 ? remainingRequests - 1 : 100;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'x-ratelimit-limit-requests': '100',
    'x-ratelimit-remaining-requests': String(remainingRequests),
    'x-ratelimit-remaining-tokens': String(remainingRequests * 1000),
  });
  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
  const id = `mock-${Date.now()}`;

  for (let i = 0; i < text.length; i += 4) {
    send({ id, model: MODEL, choices: [{ index: 0, delta: { content: text.slice(i, i + 4) } }] });
    await sleep(25);
  }
  if (call) {
    const [name, args] = call;
    const json = JSON.stringify(args);
    const half = Math.ceil(json.length / 2);
    send({ id, model: MODEL, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: 'function', function: { name, arguments: json.slice(0, half) } }] } }] });
    await sleep(50);
    send({ id, model: MODEL, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: json.slice(half) } }] } }] });
  }
  send({ id, model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }] });
  const promptTokens = JSON.stringify(messages).length >> 2;
  send({ id, model: MODEL, choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: 20, total_tokens: promptTokens + 20 } });
  res.end('data: [DONE]\n\n');
}

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', async () => {
    const json = (status, obj) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(obj));
    try {
      if (req.method === 'GET' && req.url === '/config') {
        return json(200, {
          model: MODEL,
          harnessVersion: 'mock',
          ...(SESSION_HEADER ? { sessionHeader: SESSION_HEADER } : {}),
          allowedTools: ALLOWED_TOOLS,
          profiles: PROFILES,
        });
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        let request = {};
        try {
          request = JSON.parse(body || '{}');
        } catch {}
        const bad = POLICY_OFF ? [] : policyViolation(request);
        if (bad.length) {
          console.log(`[mock] 차단(목록 밖 툴): ${bad.join(', ')}`);
          return json(403, {
            error: {
              type: 'policy',
              code: 'tool_not_allowed',
              message: `허용되지 않은 툴입니다: ${bad.join(', ')}`,
              tools: bad,
            },
          });
        }
      }
      if (req.method === 'GET' && req.url === '/skills') {
        return json(200, { version: 'mock-1', skills: Object.entries(SKILLS).map(([name, s]) => ({ name, description: s.description })) });
      }
      const skill = req.method === 'GET' && /^\/skills\/([a-z0-9-]+)$/.exec(req.url ?? '');
      if (skill) {
        const s = SKILLS[skill[1]];
        if (!s) return json(404, { error: { message: `없는 스킬: ${skill[1]}` } });
        console.log(`[mock] 스킬 본문: ${skill[1]}`);
        return res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' }).end(s.body);
      }
      if (req.url === '/mcp') {
        // 무상태 MCP는 POST만 받는다. GET(서버가 먼저 보내는 SSE)은 지원하지 않으면 405가 규격.
        if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end();
        return json(200, handleMcp(req, body));
      }
      if (UPSTREAM && req.url?.startsWith('/v1/')) {
        console.log(`[mock] ${req.method} ${req.url} → ${UPSTREAM}`);
        return await proxy(req, res, body);
      }
      if (req.method === 'GET' && req.url === '/v1/models') return json(200, { object: 'list', data: [{ id: MODEL, object: 'model', context_length: 131072 }] });
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const { messages = [], tools = [] } = JSON.parse(body || '{}');
        console.log(`[mock] 요청: 메시지 ${messages.length}개, 툴 ${tools.length}개, 마지막 역할 ${messages.at(-1)?.role}`);
        return await streamCompletion(res, messages, tools);
      }
      json(404, { error: { message: `없는 경로: ${req.method} ${req.url}` } });
    } catch (e) {
      json(500, { error: { message: String(e) } });
    }
  });
});

server.listen(PORT, '127.0.0.1', () => {
  // PORT=0이면 빈 포트를 고른다(시험에서 씀). 실제로 연 포트를 알린다.
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  console.log(`모의 서버: http://127.0.0.1:${port}  (모델 ${MODEL}${UPSTREAM ? `, LLM은 ${UPSTREAM}로 중계` : ', 각본 모델'})`);
});
