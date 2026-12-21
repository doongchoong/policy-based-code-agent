# 서버 API 명세

확장이 서버에 보내는 요청과 서버가 돌려줘야 하는 응답을 요청마다 적은 문서입니다. 서버를 만드는 쪽은 이 문서와 [원격 설정 스키마](remote-config.schema.json)만 보고 구현할 수 있어야 합니다.

- **서버가 맡을 일과 구성**(관리 페이지 포함), **무엇을 정하고 어떻게 막는지**(정책 키의 뜻, 프록시가 막을 기준, 툴 이름)는 [서버 규격](server-spec.md)에 있습니다. 관리 페이지(`/manage/*`)는 확장이 부르지 않아 이 문서에는 없습니다.
- **대상**: 확장 0.2.0. VS Code 확장과 이클립스 플러그인이 같은 코드로 요청을 만들어서, 서버는 IDE를 가리지 않고 같은 요청을 받습니다.
- **시험**: 이 문서의 JSON·SSE 예시는 시험(`test/serverApi.test.ts`)이 실제 코드에 넣어 봅니다. 문서와 코드가 어긋나면 시험이 실패합니다.

## 요약

- **요청은 일곱 가지이고, 주소를 넣은 서버만 부릅니다.** 문서와 로그에서는 아래 ID로 가리킵니다.

  | ID | 요청 | 서버 | 부르는 때 | 주소를 비우면 |
  | --- | --- | --- | --- | --- |
  | C1 | `GET {configUrl}` | 원격 설정 | 새 대화의 첫 질문 | 로컬 설정만 씁니다 |
  | L1 | `GET {llmUrl}/v1/models` | LLM 프록시 | 새 대화의 첫 질문 | (L2와 같은 주소) |
  | L2 | `POST {llmUrl}/v1/chat/completions` | LLM 프록시 | 모델을 부를 때마다 | 대화를 시작하지 않습니다 |
  | S1 | `GET {skillsUrl}` | 스킬 API | 새 대화의 첫 질문 | 스킬 없이 씁니다 |
  | S2 | `GET {skillsUrl}/{name}` | 스킬 API | 모델이 `load_skill`을 부를 때 | (S1과 같은 주소) |
  | M1 | `POST {mcpUrl}` `tools/list` | MCP 서버 | 새 대화의 첫 질문 | MCP 툴 없이 씁니다 |
  | M2 | `POST {mcpUrl}` `tools/call` | MCP 서버 | 모델이 MCP 툴을 부를 때 | (M1과 같은 주소) |

  그 밖에 패널의 "연결 확인" 버튼이 넣은 주소마다 토큰 없이 GET을 하나 보냅니다(8장).
- **꼭 있어야 하는 것은 L2 하나입니다.** 서버를 하나씩 붙일 때마다 쓸 수 있는 기능과 서버가 정하는 범위가 늘어납니다.
- **응답 형식은 이미 있는 규격을 따릅니다.**
  - L1·L2: OpenAI Chat Completions 호환
  - M1·M2: MCP 2026-07-28의 무상태 Streamable HTTP
  - C1·S1·S2: 이 문서가 정한 JSON과 글
- **인증은 `Authorization: Bearer <토큰>` 하나이고, LLM 프록시와 출처가 같은 주소에만 갑니다.** 그래서 네 서버를 한 출처(예: `https://ai.example.com`) 아래 경로로 두기를 권합니다.
- **요청의 정책 위반은 L2에서 응답 헤더를 보내기 전에 403으로 돌려줍니다.** 200으로 스트림을 연 뒤에는 "새 대화"를 권하는 정책 차단으로 알릴 길이 없습니다.
- **모델의 답에 정책 밖 툴 호출이 있으면 확장에 넘기지 않고 스트림 중간에 끊습니다.** `error` 한 줄로 알리고, 확장은 그 답을 통째로 버립니다(5장 "오류 응답").
- **C1이 실패하면 대화를 멈추고, 나머지가 실패하면 줄어든 기능으로 이어 갑니다.** 정책을 받지 못한 채 모든 기능을 여는 일을 막으려는 것입니다.
- **모의 서버가 본보기입니다.** `npm run mock`이 일곱 요청을 모두 받습니다. 직접 만든 서버는 9장의 점검표로 확인합니다.

## 1. 아키텍처

### 전체 구성

개발자 PC의 IDE가 서버로 HTTP(S) 요청을 보내고, 서버는 답만 합니다. 서버가 IDE로 먼저 연결하는 일은 없습니다.

```
개발자 PC
├─ VS Code
│   └─ 확장 프로세스 (Node)
│       ├─ media/        채팅 화면 (웹뷰)
│       ├─ src/host/     공용 채팅 호스트: 대화를 잇고 서버 요청을 만든다
│       └─ src/vsc/      VS Code 어댑터: 편집기·파일·문제 목록
└─ Eclipse 4.19 이상
    ├─ 플러그인 (Java 17)
    │   ├─ media/        채팅 화면 (SWT 브라우저, VS Code와 같은 파일)
    │   └─ *.java        이클립스 어댑터: 편집기·파일·문제 목록
    └─ Node 사이드카: 플러그인이 띄우고, 플러그인과 stdio JSON-RPC로 주고받는다
        └─ src/host/     공용 채팅 호스트: VS Code와 같은 코드

            │  HTTPS: C1 L1 L2 S1 S2 M1 M2
            │  Authorization: Bearer <토큰>, 대화 ID 헤더
            ▼

서버 (이 명세대로 구현, 예: https://ai.example.com 한 출처)
├─ C1  GET  /config               원격 설정: 이 토큰의 정책을 JSON으로
├─ L1  GET  /v1/models            LLM 프록시: 모델 목록과 크기
├─ L2  POST /v1/chat/completions  LLM 프록시: 정책 검사 → 모델 서버 → SSE로 흘려보냄
├─ S1  GET  /skills               스킬 API: 스킬 이름과 설명
├─ S2  GET  /skills/{name}        스킬 API: SKILL.md 본문
├─ M1  POST /mcp  tools/list      MCP 서버: 툴 목록(조회, 시험 실행)
├─ M2  POST /mcp  tools/call      MCP 서버: 툴 부르기
├─ (DB) 정책 저장소: 토큰 → 사용자 → 정책. 관리 페이지가 쓰고, C1·L2·S1·M1이 읽는다
└─ /manage/*  관리 페이지: 권한, MCP 어댑터, 사용량 (확장은 부르지 않음, 서버 규격 2장)

서버 뒤 (IDE는 직접 닿지 않음)
├─ 모델 서버: OpenAI 호환. L2만 부른다
└─ 조회 시스템: 서비스 명세, 코드 표 같은 팀의 자료. M2만 부른다(읽기 전용)
```

- **요청을 만드는 코드는 하나입니다.** 두 IDE 모두 공용 채팅 호스트(`src/host`)와 IDE를 모르는 로직(`src/core`)이 요청을 만듭니다. 서버가 받는 요청에서 IDE에 따라 다른 것은 `User-Agent`뿐입니다.
- **모델 서버와 조회 시스템은 서버 뒤에 둡니다.** IDE가 모델 서버에 곧장 닿을 수 있으면, 확장을 고쳐 프록시를 비켜 갈 수 있습니다.
- **요청을 보내는 코드**: 서버 쪽에서 이상한 요청을 받으면 아래 파일을 보세요.

  ```
  src/core/settings.ts   C1, L1 (resolveConfig, resolveContextWindow)
  src/core/llm.ts        L2 (streamChat)
  src/core/sse.ts        L2 응답 읽기 (sseData, CompletionAccumulator)
  src/core/skills.ts     S1, S2
  src/core/mcp.ts        M1, M2
  src/host/diagnose.ts   연결 확인
  ```

### 한 대화의 요청 순서

새 대화의 첫 질문 때 정책과 목록을 받고, 그 뒤로는 질문마다 L2를 여러 번 부릅니다. S2와 M2는 모델이 그 툴을 부를 때만 갑니다.

```
[새 대화의 첫 질문]
   IDE                                    서버
   │── C1  GET  /config ─────────────────>│  이 토큰의 정책 (5초 안)
   │<─────────────────────────── 200 JSON │
   │── L1  GET  /v1/models ──────────────>│  모델을 정하지 못했을 때만
   │<─────────────────────────── 200 JSON │
   │── S1  GET  /skills ─────────────────>│  ┐ 동시에
   │── M1  POST /mcp  tools/list ────────>│  ┘
   │<─────────────────────────── 200 JSON │
   │── L1  GET  /v1/models ──────────────>│  세션 한도에 쓸 모델 크기 (기다리지 않음)
   │<─────────────────────────── 200 JSON │

[질문마다: 모델 반복]
   │── L2  POST /v1/chat/completions ────>│  대화 전체 + 툴 목록
   │<──────────────── 200 SSE ... [DONE] ─│  답에 tool_calls가 있으면 IDE가 툴을 돌린다
   │── S2  GET  /skills/{name} ──────────>│  모델이 load_skill을 불렀으면
   │── M2  POST /mcp  tools/call ────────>│  모델이 MCP 툴을 불렀으면
   │── L2  POST /v1/chat/completions ────>│  툴 결과를 붙여 다시
   │<──────────────── 200 SSE ... [DONE] ─│  tool_calls가 없으면 답이 끝난다

[다음 질문]
   │── L2  POST /v1/chat/completions ────>│  C1·S1·M1은 다시 부르지 않는다
```

- 질문 하나에 L2를 부르는 횟수는 `maxIterations`(기본 25)까지입니다.
- 하위 에이전트(`explore`)는 툴 실행 도중에 자기 L2 반복을 따로 돕니다. 같은 주소, 같은 토큰, 같은 대화 ID 헤더로 갑니다(5장 "하위 에이전트의 요청").
- 저장해 둔 대화를 다시 열면 그 대화의 첫 질문 때 C1부터 다시 밟습니다. 다시 연 대화도 지금 정책을 따릅니다.

### LLM 프록시 안의 흐름 (권장)

L2를 받은 프록시가 하면 좋은 일을 차례대로 적었습니다. 1~3은 정책을 지키려면 꼭 해야 하고, 응답 헤더를 보내기 전에 끝내야 합니다. 6의 툴 호출 검사도 꼭 해야 합니다([서버 규격 7장 5번](server-spec.md#7-llm-프록시가-막는-법)).

```
POST /v1/chat/completions 를 받으면
 ├─ 1. Authorization의 토큰을 확인한다
 │     └─ 없거나 틀리면 → 401
 ├─ 2. 토큰으로 사용자와 정책을 찾는다 (C1과 같은 저장소)
 ├─ 3. 요청 본문을 정책과 맞춰 본다
 │     ├─ tools[].function.name 이 모두 허용 목록에 있나
 │     ├─ messages[].tool_calls[].function.name 도 모두 있나
 │     ├─ model 이 허용한 모델인가 (아니면 정책의 모델로 바꿔 넘겨도 된다)
 │     ├─ 요청 크기가 한도 안인가 (고르면)
 │     └─ 하나라도 어기면 → 403 {"error": {"type": "policy", ...}}
 ├─ 4. 사용량 한도를 본다 (고르면)
 │     └─ 넘으면 → 429 + Retry-After
 ├─ 5. 모델 서버로 넘긴다 (본문을 그대로, 또는 model만 바꿔서)
 │     └─ 모델 서버가 오류를 주면 → 그 상태 코드와 OpenAI 오류 본문
 ├─ 6. 모델 서버의 SSE를 받는 대로 흘려보낸다
 │     ├─ 오래 기다리면 ": keep-alive" 주석 줄을 보낸다
 │     ├─ 마지막 조각에 usage가 있게 한다
 │     └─ 툴 호출 조각은 답이 끝날 때까지 모아 두었다가 이름을 정책과 맞춰 본다 (꼭)
 │           ├─ 모두 정책 안 → 모은 조각을 그대로 넘긴다
 │           └─ 하나라도 밖 → 버리고 data: {"error": {"type": "policy", "code": "tool_call_blocked", ...}} 와 [DONE]
 └─ 7. 감사 기록을 남긴다: 토큰(누가), 대화 ID 헤더(어느 대화), 툴 이름, 모델이 부른 툴, 사용량
```

모의 서버(`scripts/mock-llm.mjs`)의 `policyViolation`이 3번의 툴 검사를, `relayChecked`가 6번의 답 검사를 그대로 합니다.

### 누가 무엇을 정하나

서버가 믿어도 되는 것은 토큰과 서버 자신의 정책뿐입니다. 요청에 실린 나머지는 확장이 만든 값이라, 고쳐 쓴 확장이면 무엇이든 올 수 있습니다.

| 요청에 실린 것 | 만드는 곳 | 서버에서 쓰는 법 |
| --- | --- | --- |
| `Authorization` 토큰 | 인증 서버(지금은 개발자가 넣은 API 토큰) | 검증하고, 사용자와 정책을 찾는 데 씁니다 |
| 대화 ID 헤더 | 확장 | 요청을 대화별로 묶는 데만 씁니다. 권한을 주는 데 쓰지 않습니다 |
| `model` | 확장(정책을 따름) | 정책과 맞춰 보거나 정책 값으로 바꿉니다 |
| `tools`, `tool_calls`의 이름 | 확장(정책을 따름) | 정책의 허용 목록과 맞춰 봅니다 |
| 툴 결과(파일 내용 등) | 확장이 개발자 PC에서 읽음 | 모델로 넘기기 전에 비밀값을 걸러 낼 수 있습니다 |
| `User-Agent` | 확장 | 로그에만 씁니다 |

## 2. 공통 규칙

주소는 `http://`나 `https://`로 시작하고, 토큰은 LLM 프록시와 출처가 같은 주소에만 갑니다. C1·L1은 5초 안에, 나머지는 `requestTimeoutSec`(기본 120초) 안에 답해야 합니다.

### 주소 만들기

- 설정한 주소는 앞뒤 공백과 끝의 `/`를 떼고 씁니다.
- `http://`나 `https://`로 시작하지 않으면 요청하지 않고, 그 설정 칸을 여는 버튼과 함께 알립니다.
- 요청마다 이렇게 주소를 만듭니다. `llmUrl`이 이미 `/v1`로 끝나면 `/v1`을 한 번만 넣습니다.

  | 요청 | 주소 | 예 (`llmUrl` = `https://ai.example.com`) |
  | --- | --- | --- |
  | C1 | `{configUrl}` 그대로 | `https://ai.example.com/config` |
  | L1 | `{llmUrl}/v1/models` | `https://ai.example.com/v1/models` |
  | L2 | `{llmUrl}/v1/chat/completions` | `https://ai.example.com/v1/chat/completions` |
  | S1 | `{skillsUrl}` 그대로 | `https://ai.example.com/skills` |
  | S2 | `{skillsUrl}/{name}` | `https://ai.example.com/skills/order-service-io` |
  | M1, M2 | `{mcpUrl}` 그대로 | `https://ai.example.com/mcp` |

- 주소를 비우면 그 기능을 끕니다. 확장은 한 주소로 다른 주소를 짐작해 만들지 않습니다.

### 인증

- `Authorization: Bearer <토큰>`으로 보냅니다. 토큰이 없으면 이 헤더를 빼고 보냅니다.
- **LLM 프록시와 출처(스킴·호스트·포트)가 같은 주소에만 보냅니다.** `llmUrl`이 `https://ai.example.com`이면 이렇게 됩니다.
  - `https://ai.example.com/config` → 보냅니다
  - `https://config.example.com/` → 보내지 않습니다(호스트가 다름)
  - `http://ai.example.com/config` → 보내지 않습니다(스킴이 다름)
- 원격 설정·스킬·MCP가 사용자마다 다르게 답하려면 프록시와 같은 출처에 두세요. 다른 출처에 두면 토큰 없이 요청이 갑니다.
- 토큰은 요청할 때마다 새로 받습니다. 만료되는 토큰이면 확장의 인증 구현이 갱신해서 줍니다.
- L2가 401을 받으면, 인증 구현이 갱신할 수 있을 때만 한 번 갱신해서 다시 보냅니다. 지금 들어 있는 구현(API 토큰)은 갱신하지 않고 토큰을 넣는 버튼을 보여 줍니다.
- 토큰을 어떻게 얻는지(SSO 등)는 확장의 인증 구현이 정합니다. 서버는 받은 토큰을 검증만 하면 됩니다.

### 공통 헤더

| 헤더 | C1 | L1 | L2 | S1 | S2 | M1·M2 |
| --- | --- | --- | --- | --- | --- | --- |
| `Authorization: Bearer <토큰>` | ○ | ○ | ○ | ○ | ○ | ○ |
| 대화 ID 헤더 | | | ○ | ○ | ○ | ○ |
| `User-Agent: policy-based-code-agent/<버전>…` | | | ○ | ○ | ○ | ○ |
| `Content-Type: application/json` | | | ○ | | | ○ |
| `Accept` | | | `text/event-stream` | `application/json` | `text/markdown, text/plain, application/json` | `application/json, text/event-stream` |

- `Authorization`은 출처가 같을 때만 붙습니다(위 "인증").
- 대화 ID 헤더는 `sessionHeader`에 이름이 있을 때만 붙습니다(아래).
- `User-Agent`
  - VS Code: `policy-based-code-agent/0.2.0`
  - 이클립스: `policy-based-code-agent/0.2.0 (<이클립스 제품 이름> 4.42)`처럼 뒤에 IDE를 붙입니다.
- 빈칸인 헤더와 표에 없는 헤더는 실행 환경(Node)이 붙이는 기본값입니다. 거기에 기대지 마세요.
- M1·M2에는 `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`이 더 붙습니다(7장).

### 대화 ID 헤더 (sessionHeader)

확장은 대화마다 ID를 하나 만들고, 그 대화의 요청마다 이 ID를 헤더에 실어 보냅니다. `sessionHeader`는 그 헤더의 **이름**만 정합니다. 비우면 보내지 않고, 보내지 않아도 확장은 똑같이 돌아갑니다.

- **왜 있나**
  - OpenAI 호환 API는 대화를 기억하지 않습니다. 확장은 질문마다 지난 대화 전체를 새 요청으로 보내므로, 서버는 어느 요청들이 한 대화에서 왔는지 알 수 없습니다. 이 헤더가 그 단서입니다.
  - 헤더 이름은 서버마다 달라서 설정으로 둡니다. OpenCode Go는 `x-opencode-session`을 요구하고(없으면 400), 다른 게이트웨이는 `x-session-id` 같은 이름을 씁니다.
- **어떻게 가나**: `"sessionHeader": "x-session-id"`라면 이렇게 갑니다.

  ```
  대화 A 첫 질문의 모델 요청          x-session-id: code-agent-1b2c…
  대화 A에서 툴 결과를 실은 다음 요청  x-session-id: code-agent-1b2c…   같은 값
  대화 A의 스킬·MCP 요청              x-session-id: code-agent-1b2c…   같은 값
  새 대화 B                           x-session-id: code-agent-9f3e…   새 값
  ```

- **값**
  - `code-agent-` 뒤에 UUID를 붙인 글입니다(예: `code-agent-6f1c2a9e-3b7d-4c1e-9a52-0d8e7f6a1b2c`).
  - 새 대화를 열 때만 바뀝니다. 하위 에이전트의 요청도 같은 값을 쓰고, 저장한 대화를 다시 열어도 그대로입니다.
- **붙이는 요청**: L2, S1, S2, M1, M2. C1과 L1에는 붙이지 않습니다.
- **정하는 곳**: 로컬 설정 `codeAgent.sessionHeader`나 C1의 `sessionHeader`. 둘 다 있으면 C1 값을 쓰고, 빈 글은 주지 않은 것으로 봅니다. 헤더를 요구하는 서버라면 C1으로 내려 주는 편이 개발자마다 넣지 않아도 되어 편합니다.
- **서버에서 쓰는 곳**
  - 프롬프트 캐시: 같은 대화의 요청은 앞부분이 같으므로, 같은 캐시(같은 모델 서버)로 보내면 싸고 빠릅니다.
  - 로그와 감사: 토큰(누가)과 이 값(어느 대화)으로 요청을 묶어 남깁니다.
  - 대화별 제한: 대화 하나가 쓰는 양을 따로 셉니다.
- **헷갈리기 쉬운 것**
  - 인증이 아닙니다. 확장이 스스로 만드는 값이라 누구든 아무 값이나 보낼 수 있습니다. 이 값을 보고 권한을 주지 마세요. 사용자는 토큰으로 가립니다.
  - "세션 한도"(대화 크기의 상한)와는 관계없습니다.
  - MCP 규격의 `Mcp-Session-Id`와도 다릅니다. 확장은 MCP 세션을 쓰지 않습니다.
  - 설정 키 이름이 `sessionHeader`인 것은, 처음 붙인 서버(OpenCode Go)가 이 값을 세션이라고 불렀기 때문입니다. 문서에서는 뜻이 드러나게 "대화 ID 헤더"라고 부릅니다.

### 기다리는 시간

| 요청 | 기다리는 시간 | 넘기면 |
| --- | --- | --- |
| C1 | 5초 | 대화를 시작하지 않습니다 |
| L1 | 5초 | 모델을 정하지 못하면 시작하지 않습니다. 세션 한도는 모르는 것으로 둡니다 |
| L2 | 응답 헤더까지, 그리고 바이트와 바이트 사이가 `requestTimeoutSec`(기본 120초) | 끊고 오류를 보여 줍니다 |
| S1, S2, M1, M2 | 요청 하나에 `requestTimeoutSec` | 목록이면 그것 없이 이어 가고, 툴 호출이면 모델에게 오류로 돌려줍니다 |

- L2는 바이트가 올 때마다 시간을 다시 잽니다. 모델이 오래 생각하는 동안 끊기지 않게 하려면 SSE 주석 줄(`: keep-alive`)을 보내세요.
- L2의 응답 헤더도 `requestTimeoutSec` 안에 와야 합니다. 모델 서버의 첫 바이트를 기다렸다가 헤더를 보내는 프록시라면 이 시간을 넘기지 않게 하세요.

### 형식

- 요청 본문(L2, M1, M2)은 UTF-8 JSON입니다.
- 응답은 2xx면 성공으로 봅니다. 그 밖의 상태는 요청마다 정한 대로 실패로 다룹니다.
- 응답 형식을 가리는 법이 요청마다 다릅니다.
  - C1, L1, S1: `Content-Type`을 보지 않고 본문을 JSON으로 읽습니다.
  - L2: `Content-Type`에 `text/event-stream`이 있으면 SSE, 없으면 JSON 하나로 읽습니다.
  - S2: `Content-Type`에 `application/json`이 있으면 JSON에서 `content`를 찾고, 없으면 본문을 글로 씁니다.
  - M1, M2: `Content-Type`에 `text/event-stream`이 있으면 SSE, 없으면 JSON 하나로 읽습니다.
- 글은 UTF-8로 보내세요. JSON의 한글을 `\uXXXX`로 바꿔 보내도 됩니다.
- 리다이렉트(3xx)에 기대지 말고, 그 주소에서 바로 답하세요.

### 네트워크

- **VS Code 확장**은 VS Code의 네트워크 설정(프록시, OS 인증서 저장소)을 따릅니다.
- **이클립스 사이드카**는 이클립스의 프록시 설정을 쓰지 않고 바로 연결합니다.
  - 인증서는 Node에 들어 있는 공인 인증 기관만 믿습니다.
  - 사설 인증 기관이 발급한 인증서라면, 개발자 PC의 환경변수 `NODE_EXTRA_CA_CERTS`에 그 인증서 파일(PEM) 경로를 넣고 이클립스를 다시 띄워야 합니다. 사이드카는 이클립스의 환경변수를 물려받습니다.
- 그래서 서버를 개발자 PC에서 프록시 없이 닿는 곳에 두고 공인 인증서를 쓰면 가장 덜 막힙니다.

## 3. C1 원격 설정: GET {configUrl}

새 대화의 첫 질문 때 한 번 부릅니다. 업무 프로필 목록을 받은 적이 없는 워크스페이스에서는 패널을 열 때, 원격 설정 주소나 토큰을 바꾸면 그때도 한 번 부릅니다(목록만 읽고, 받지 못해도 알리지 않음). 5초 안에 2xx와 JSON 객체를 돌려주세요. 받지 못하거나 값 하나라도 규격에 맞지 않으면 확장은 대화를 시작하지 않습니다.

### 요청

```http
GET /config HTTP/1.1
Host: ai.example.com
Authorization: Bearer <토큰>
```

- 본문이 없습니다.
- 사용자를 가릴 단서는 토큰뿐입니다. 워크스페이스, 프로젝트, 파일 이름은 보내지 않습니다.
- 대화 ID 헤더와 확장의 `User-Agent`는 붙이지 않습니다.

### 성공 응답

```http
HTTP/1.1 200 OK
Content-Type: application/json; charset=utf-8
```

<!-- 원격 설정 예시 -->
```json
{
  "model": "qwen3-coder",
  "allowedTools": [
    "read_file", "glob", "grep", "find_symbol", "file_outline", "go_to_definition", "find_references",
    "get_problems", "plan_edits", "edit_file", "write_file", "todo_write", "open_file", "explore", "load_skill"
  ],
  "maxEditMode": "review",
  "sessionHeader": "x-session-id",
  "contextWindowTokens": 64000,
  "harnessVersion": "2026.12"
}
```

- 본문은 JSON 객체 하나입니다. 준 키만 로컬 설정 위에 덮고, 주지 않은 키는 로컬 설정을 씁니다.
- 빈 객체 `{}`도 받은 것으로 봅니다. 그러면 로컬 설정을 그대로 씁니다.
- 키는 모두 고를 수 있습니다(필수 키 없음). 형식은 아래 표와 같고, 정확한 규칙은 [스키마](remote-config.schema.json)에 있습니다. 키마다 무엇을 하는지는 [서버 규격 6장](server-spec.md#6-원격-설정-configurl)에 있습니다.

  <!-- 원격 설정 형식 표 -->
  | 형식 | 키 |
  | --- | --- |
  | 글 목록(빈 글 없이) | `allowedTools`, `disabledTools`, `blockedPaths` |
  | `suggest`, `review`, `auto` 가운데 하나 | `editMode`, `maxEditMode` |
  | 글(빈 글은 주지 않은 것으로 봄) | `model`, `sessionHeader`, `harness`, `harnessVersion` |
  | 양수(0보다 큰 수) | `maxIterations`, `maxToolResultChars`, `requestTimeoutSec`, `checkoutTimeoutSec` |
  | 0 이상 정수 | `contextWindowTokens`, `contextTrimTokens`, `newChatSuggestTokens`, `sessionKeepCount`, `sessionKeepDays` |
  | 객체(하위 키는 [서버 규격 12장](server-spec.md#12-실행-권한)) | `exec` |
  | 객체 목록(하위 키는 [서버 규격 6장 "업무 프로필"](server-spec.md#업무-프로필)) | `profiles` |

- 표에 없는 키는 무시합니다. 새 키를 먼저 내려 줘도 옛 확장이 깨지지 않습니다.
- 캐시 헤더는 보지 않습니다. 대화마다 새로 요청합니다.
- 응답은 사람(토큰)마다 같아야 합니다. 확장은 워크스페이스를 알리지 않으므로, 업무 유형에 따라 달라지는 지침은 `profiles`로 주고 개발자가 고르게 합니다.

### 실패와 확장의 동작

| 서버가 이렇게 답하면 | 확장은 |
| --- | --- |
| 2xx가 아닌 상태(401, 403, 404, 500 …) | 대화를 시작하지 않고, 설정 칸을 여는 버튼과 함께 "원격 설정을 받지 못해 시작하지 않습니다"를 알립니다 |
| JSON이 아닌 본문 | 위와 같습니다 |
| 객체가 아닌 JSON(배열, 글, 숫자, `null`) | 위와 같습니다 |
| 5초 넘게 걸린 응답 | 위와 같습니다 |
| 아는 키의 값이 형식에 맞지 않음 | 대화를 시작하지 않고, 틀린 키를 모두 알립니다. 예: `allowedTools(빈 글이 없는 글 목록이어야 함)` |

- 틀린 값을 버리고 로컬 값으로 이어 가지 않는 까닭은, 그러면 정책보다 넓게 열릴 수 있기 때문입니다. 예를 들어 `allowedTools`를 글 하나로 잘못 보냈을 때 그 값을 버리면 모든 툴이 열립니다.
- 그러니 응답을 보내기 전에 서버에서 스키마로 검사하세요. 확장의 검사는 스키마와 똑같습니다.
- 자주 틀리는 값
  - `null`: 어느 키에서나 틀린 값입니다. 모든 툴을 열려면 `allowedTools` 키를 빼세요. 빈 목록을 `null`로 내보내는 언어(예: Go의 nil 슬라이스)라면 특히 조심하세요.
  - 양수 키(`maxIterations` 등)의 `0`: 틀린 값입니다. 0 이상 정수 키에서는 0이 "끔"이나 "제한 없음"입니다.
  - 숫자를 글로 보낸 것(`"25"`): 틀린 값입니다.
- **`blockedPaths`는 로컬 목록과 합치지 않고 통째로 바꿉니다.** 기본 목록(`.git`, `.env`, 키·인증서 파일)을 지키려면 함께 넣으세요([서버 규격 6장](server-spec.md#값-검사와-주의할-점)).

### 구현 메모

- 처음에는 정적 JSON 파일이어도 됩니다. 사용자마다 다르게 답하려면 토큰으로 사용자를 찾으세요.
- L2의 검사와 같은 정책을 읽어야 합니다. 둘이 어긋나면, 프록시가 더 좁을 때는 대화 중간에 403이 나고, 더 넓을 때는 확장이 허용된 것보다 적게 씁니다.
- 5초는 짧습니다. 정책을 느린 저장소에서 읽는다면 서버에 캐시를 두세요.

## 4. L1 모델 목록: GET {llmUrl}/v1/models

모델 이름을 정하지 못했을 때 첫 모델을 고르고, 세션 한도에 쓸 모델 크기를 찾으려고 부릅니다. 없어도 되는 경로이지만, 있으면 세션 사용량(%)이 보입니다.

### 요청

```http
GET /v1/models HTTP/1.1
Host: ai.example.com
Authorization: Bearer <토큰>
```

- 새 대화의 첫 질문 때 부릅니다.
  - 모델이 정해지지 않았을 때(C1의 `model`도, 로컬 설정도 비었을 때) 한 번, 기다립니다.
  - 세션 한도에 쓸 모델 크기를 찾으려고 한 번 더, 기다리지 않습니다.
- 대화 ID 헤더와 확장의 `User-Agent`는 붙이지 않습니다.

### 성공 응답

<!-- 모델 목록 예시 -->
```json
{
  "object": "list",
  "data": [
    { "id": "qwen3-coder", "object": "model", "context_length": 131072 },
    { "id": "glm-4.6", "object": "model", "context_length": 200000 }
  ]
}
```

| 필드 | 형식 | 필수 | 쓰는 곳 |
| --- | --- | --- | --- |
| `data` | 배열 | ○ | 모델 목록 |
| `data[].id` | 글 | ○ | 모델 이름. 모델을 정하지 못했으면 빈 글이 아닌 첫 `id`를 씁니다 |
| `data[].context_length` 등 | 양의 정수 | | 모델 크기(토큰). 요청의 `model`과 `id`가 같은 항목에서 읽습니다 |

- 모델 크기는 서버마다 이름이 달라 다음 차례로 보고, 처음 나온 양의 정수를 씁니다.
  1. `limit.context`
  2. `context_length`
  3. `context_window`
  4. `max_model_len`
  5. `max_context_length`
  6. `top_provider.context_length`
- 나머지 필드(`object`, `owned_by` 등)는 보지 않습니다.

### 실패와 확장의 동작

- 2xx가 아니거나, JSON이 아니거나, 5초를 넘기면 받지 못한 것으로 봅니다.
  - 모델을 정해야 했다면: 대화를 시작하지 않고 모델 설정 칸을 여는 버튼과 함께 알립니다.
  - 모델 크기만 찾던 중이면: 세션 한도를 모르는 것으로 두고 이어 갑니다. 그러면 %가 아닌 토큰 수만 보이고, 한도로 막지도 않습니다(C1이나 로컬 설정에 `contextWindowTokens`가 있으면 그 값을 씁니다).

### 구현 메모

- 정책이 허용한 모델만 돌려주면, 확장이 고르는 첫 모델도 정책을 따릅니다.
- 모델 크기를 꼭 넣으세요. 넣지 않으면 개발자가 대화 크기를 볼 수 없습니다.

## 5. L2 모델 요청: POST {llmUrl}/v1/chat/completions

모든 모델 요청이 이곳으로 옵니다. 요청마다 대화 전체를 보내므로 서버는 대화를 기억하지 않아도 됩니다. 정책 검사를 마친 뒤 SSE로 답하고, 마지막 조각에 토큰 사용량을 실어 주세요.

### 요청

```http
POST /v1/chat/completions HTTP/1.1
Host: ai.example.com
Authorization: Bearer <토큰>
Content-Type: application/json
Accept: text/event-stream
User-Agent: policy-based-code-agent/0.2.0
x-session-id: code-agent-6f1c2a9e-3b7d-4c1e-9a52-0d8e7f6a1b2c
```

본문의 필드는 아래가 전부입니다.

| 필드 | 형식 | 보내는 때 | 값 |
| --- | --- | --- | --- |
| `model` | 글 | 늘 | C1의 `model` > 로컬 설정 > L1의 첫 모델 |
| `messages` | 배열 | 늘 | 대화 전체(아래) |
| `tools` | 배열 | 모델에게 줄 툴이 있을 때만 | 툴 정의(아래) |
| `tool_choice` | `"auto"` | `tools`가 있을 때만 | |
| `stream` | `true` | 늘 | |
| `stream_options` | `{"include_usage": true}` | 늘 | 마지막 조각에 사용량을 달라는 뜻 |

- `temperature`, `top_p`, `max_tokens`, `stop`, `parallel_tool_calls`, `response_format`, `user`는 보내지 않습니다. 정해야 하면 프록시가 넣어서 넘기세요.

#### messages

| `role` | 모양 | 들어가는 것 |
| --- | --- | --- |
| `system` | `{ "role", "content": 글 }` | 맨 앞에 하나. 시스템 프롬프트 |
| `user` | `{ "role", "content": 글 }` | 개발자의 질문. 확장 알림도 이 역할로 갑니다 |
| `assistant` | `{ "role", "content": 글 또는 null, "tool_calls"?: [...] }` | 모델의 지난 답. 툴을 불렀으면 `tool_calls`가 붙고, 글이 없으면 `content`가 `null`입니다 |
| `tool` | `{ "role", "tool_call_id": 글, "content": 글 }` | 툴 결과 |

- **`content`는 늘 글(문자열)입니다.** 배열 형식(멀티모달)이나 그림은 보내지 않습니다.
- **차례는 OpenAI 규칙을 지킵니다.**
  - `system`이 맨 앞에 하나 있습니다.
  - `tool_calls`가 있는 `assistant` 뒤에는, 그 호출마다 같은 `id`의 `tool` 메시지가 하나씩 옵니다. 개발자가 중단해 돌리지 못한 호출에도 "사용자가 중단해 실행하지 않았습니다."를 채워 짝을 맞춥니다.
  - 질문 하나는 `user` 메시지 하나로 시작합니다.
- **`system`**: 시스템 프롬프트는 이 차례로 만듭니다. 대화 내내 같아서 프롬프트 캐시가 앞부분에서 맞습니다.
  1. 하네스(C1의 `harness`, 없으면 내장 하네스)
  2. `작업 폴더: <폴더 이름>`
  3. 워크스페이스의 `AGENTS.md`(있으면 2만 자까지)
  4. 스킬 목록(S1의 이름과 설명)
  5. 대화 압축 규칙(개발자가 압축을 켰으면)
- **`user`**: 질문 앞에 문단이 붙을 수 있습니다. 붙으면 질문 원문은 `[질문]` 아래에 갑니다.
  - `[IDE 현재 정보]`: 개발자가 보던 파일의 경로, 커서 줄이나 선택한 줄, 선택한 글(50줄까지)
  - `[첨부 파일]`: 개발자가 `@`로 붙인 파일이나 선택한 줄의 내용
  - `[확장 알림]`으로 시작하는 `user` 메시지: 모델이 없는 툴만 불렀을 때, 다음 요청 한 번에만 끝에 붙습니다(바로 앞에 그 응답의 글만 담은 `assistant`도 함께). 대화 기록에는 남지 않습니다.
- **`tool`**: 툴 결과 글입니다. `maxToolResultChars`(기본 2만 자)에서 자릅니다.
  - 툴이 실패하면 `오류: `로 시작합니다. 모델이 읽고 고쳐 부르게 하려는 것입니다.
  - MCP 툴과 스킬의 결과도 이 역할로 갑니다.
- **대화가 바뀌는 때**: 아래 둘만 앞부분이 바뀌어 프롬프트 캐시가 한 번 깨집니다.
  - 긴 대화 정리: 지난 턴의 `tool` 내용이 짧은 안내로 바뀝니다. `tool_calls`는 그대로 남습니다.
  - 대화 압축(개발자가 켰을 때): 지난 턴이 질문과 요약 한 쌍(`user`, `assistant`)으로 줄고, 그 턴의 `tool_calls`도 사라집니다.

#### tools

```json
{
  "type": "function",
  "function": {
    "name": "grep",
    "description": "정규식으로 워크스페이스의 줄을 찾습니다. …",
    "parameters": { "type": "object", "properties": { "pattern": { "type": "string" } }, "required": ["pattern"] }
  }
}
```

- 이름은 `^[A-Za-z0-9_-]{1,64}$`에 맞습니다. 확장의 툴 이름은 [서버 규격 9장](server-spec.md#9-툴-이름)에 있습니다.
- MCP 툴은 M1이 준 이름, 설명, `inputSchema`를 그대로 씁니다.
- 정책(`allowedTools`, `disabledTools`)으로 뺀 툴은 목록에 없습니다. 줄 툴이 하나도 없으면 `tools`와 `tool_choice`를 빼고 보냅니다.

#### 요청 본문 예시

모델이 `grep`을 부른 뒤, 그 결과를 실어 다시 부르는 요청입니다.

<!-- 모델 요청 예시 -->
```json
{
  "model": "qwen3-coder",
  "messages": [
    { "role": "system", "content": "당신은 개발자를 돕는 코드 에이전트입니다. …\n\n작업 폴더: order-app" },
    { "role": "user", "content": "[IDE 현재 정보] 사용자가 질문할 때 보고 있던 편집기입니다. …\n- 파일: src/order/OrderService.java (Java)\n- 커서: 88줄\n\n[질문]\ncancelOrder가 어디서 불리지?" },
    { "role": "assistant", "content": null, "tool_calls": [
      { "id": "call_01", "type": "function", "function": { "name": "grep", "arguments": "{\"pattern\":\"cancelOrder\\\\(\"}" } }
    ] },
    { "role": "tool", "tool_call_id": "call_01", "content": "src/order/OrderController.java:42: service.cancelOrder(id);\nsrc/batch/ExpireJob.java:17: orders.cancelOrder(o.getId());" }
  ],
  "tools": [
    { "type": "function", "function": { "name": "grep", "description": "…", "parameters": { "type": "object", "properties": { "pattern": { "type": "string" } }, "required": ["pattern"] } } }
  ],
  "tool_choice": "auto",
  "stream": true,
  "stream_options": { "include_usage": true }
}
```

### 성공 응답: 스트리밍 (권장)

```http
HTTP/1.1 200 OK
Content-Type: text/event-stream
Cache-Control: no-cache
```

- **이벤트 형식**
  - 이벤트 하나는 `data: <JSON>` 줄과 빈 줄입니다. `data:` 줄이 여럿이면 줄바꿈으로 이어 붙여 JSON 하나로 읽습니다.
  - `:`로 시작하는 줄(주석)과 `event:`, `id:`, `retry:` 줄은 무시합니다. 기다리는 동안 `: keep-alive`를 보내 연결을 살려 두세요.
  - 줄 끝은 `\n`과 `\r\n` 둘 다 됩니다.
  - JSON으로 읽히지 않는 `data`는 건너뜁니다.
  - `data: [DONE]`에서 끝납니다. `[DONE]` 없이 연결을 닫아도 그때까지 받은 것으로 답을 끝내지만, 보내 주세요.
- **확장이 읽는 필드**: 아래 밖의 필드는 보지 않습니다.

  | 필드 | 확장이 하는 일 |
  | --- | --- |
  | `choices[0].delta.content` | 받는 대로 화면에 보이고, 이어 붙여 답으로 남깁니다 |
  | `choices[0].delta.tool_calls` | 아래 규칙으로 모아 툴 호출로 만듭니다 |
  | `choices[0].finish_reason` | 받아 두기만 합니다. 툴을 부를지는 `tool_calls`가 있는지로만 정합니다 |
  | `usage` | 어느 조각에 있든 받고, 여럿이면 마지막 것을 씁니다 |
  | `error` | 그 메시지로 오류를 내고 멈춥니다. 그 답은 툴 호출까지 통째로 버립니다(아래 "오류 응답") |

  - `id`, `object`, `model`, `created`, `delta.role`, `logprobs`, `choices[1]` 이후는 보지 않습니다.
  - `delta.reasoning_content` 같은 생각 과정도 보지 않습니다. 화면에도, 다음 요청에도 쓰지 않으니 답은 `content`로 보내세요.
- **`tool_calls` 모으기**
  - 조각의 `index`로 어느 호출인지 가립니다. 보통 첫 조각에 `index`, `id`, `function.name`을, 뒤 조각에 `index`와 `function.arguments`의 이어지는 부분을 보냅니다.
  - `index`가 없으면 `id`로 찾고, `id`도 없으면 바로 앞 호출의 이어지는 조각으로 봅니다.
  - `function.name`은 한 번에 보내세요. 조각마다 같은 이름을 되풀이해도 한 번만 씁니다.
    - 나뉘어 오면 앞 조각과 다른 조각만 이어 붙입니다(`delete_` + `file` → `delete_file`).
    - 프록시가 답의 툴 이름을 검사할 때도 이 규칙 그대로 모으세요([서버 규격 7장 5번](server-spec.md#7-llm-프록시가-막는-법)).
  - `function.arguments`는 받은 차례대로 이어 붙입니다. 다 붙인 글이 JSON 객체여야 합니다.
    - 비어 있으면 `{}`로 봅니다.
    - JSON 객체가 아니면 그 툴을 돌리지 않고, 모델에게 "오류: 툴 인자가 올바른 JSON 객체가 아닙니다"를 돌려줍니다.
  - `id`가 없으면 확장이 `call_<시각>_<순번>`을 지어 넣습니다. 이 `id`는 다음 요청의 `assistant.tool_calls[].id`와 `tool.tool_call_id`에 그대로 갑니다.
  - 이름이 끝까지 오지 않은 호출은 버립니다.
  - 한 응답에 호출 여러 개와 글을 함께 보내도 됩니다.
- **`usage`**

  | 필드 | 쓰는 곳 |
  | --- | --- |
  | `prompt_tokens` | 입력창 아래 "컨텍스트 N%", 답변 아래 토큰 수 |
  | `completion_tokens` | 위와 같습니다 |
  | `total_tokens` | 실행 기록 |
  | `prompt_tokens_details.cached_tokens` | 출력 패널 로그(프롬프트 캐시가 맞은 양) |

  - OpenAI처럼 `choices`가 빈 마지막 조각에 실으면 됩니다. 다른 조각에 실어도 받습니다.
  - `usage`가 없으면 %가 나오지 않고, 세션 한도로 막지도 못합니다.
- **응답 헤더의 요청 한도**: 아래 헤더를 주면 패널 머리줄에 남은 요청 수가 보입니다. 모두 고를 수 있습니다.
  - `x-ratelimit-limit-requests`, `x-ratelimit-remaining-requests`, `x-ratelimit-reset-requests`
  - `x-ratelimit-limit-tokens`, `x-ratelimit-remaining-tokens`, `x-ratelimit-reset-tokens`

#### 스트림 예시: 글로 답할 때

<!-- 모델 응답 예시 -->
```text
data: {"id":"chatcmpl-1","object":"chat.completion.chunk","model":"qwen3-coder","choices":[{"index":0,"delta":{"role":"assistant","content":"cancelOrder는 "}}]}

data: {"id":"chatcmpl-1","object":"chat.completion.chunk","model":"qwen3-coder","choices":[{"index":0,"delta":{"content":"두 곳에서 불립니다."}}]}

: keep-alive

data: {"id":"chatcmpl-1","object":"chat.completion.chunk","model":"qwen3-coder","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}

data: {"id":"chatcmpl-1","object":"chat.completion.chunk","model":"qwen3-coder","choices":[],"usage":{"prompt_tokens":5120,"completion_tokens":12,"total_tokens":5132,"prompt_tokens_details":{"cached_tokens":4096}}}

data: [DONE]

```

#### 스트림 예시: 툴을 부를 때

인자를 두 조각으로 나눠 보낸 예입니다.

<!-- 모델 응답 예시 -->
```text
data: {"id":"chatcmpl-2","object":"chat.completion.chunk","model":"qwen3-coder","choices":[{"index":0,"delta":{"role":"assistant","content":null,"tool_calls":[{"index":0,"id":"call_01","type":"function","function":{"name":"grep","arguments":"{\"pattern\":"}}]}}]}

data: {"id":"chatcmpl-2","object":"chat.completion.chunk","model":"qwen3-coder","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"cancelOrder\\\\(\"}"}}]}}]}

data: {"id":"chatcmpl-2","object":"chat.completion.chunk","model":"qwen3-coder","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}

data: {"id":"chatcmpl-2","object":"chat.completion.chunk","model":"qwen3-coder","choices":[],"usage":{"prompt_tokens":4980,"completion_tokens":18,"total_tokens":4998}}

data: [DONE]

```

### 성공 응답: 스트리밍 없이

스트리밍을 못 하는 서버라면 JSON 하나로 답해도 됩니다. `Content-Type`에 `text/event-stream`이 없으면 확장은 본문 전체를 응답 하나로 읽습니다. 답은 한꺼번에 화면에 나옵니다.

<!-- 모델 응답 예시 (JSON) -->
```json
{
  "id": "chatcmpl-3",
  "object": "chat.completion",
  "model": "qwen3-coder",
  "choices": [
    {
      "index": 0,
      "message": {
        "role": "assistant",
        "content": null,
        "tool_calls": [
          { "id": "call_01", "type": "function", "function": { "name": "read_file", "arguments": "{\"path\":\"src/order/OrderService.java\"}" } }
        ]
      },
      "finish_reason": "tool_calls"
    }
  ],
  "usage": { "prompt_tokens": 4980, "completion_tokens": 21, "total_tokens": 5001 }
}
```

- 읽는 필드는 스트리밍과 같고, `delta` 대신 `message`를 봅니다.
- `tool_calls`마다 `id`를 꼭 넣으세요.

### 오류 응답

오류 본문은 OpenAI 형식으로 씁니다. 정책 때문에 막을 때는 403에 `"type": "policy"`를 넣으세요. 확장이 사유와 "새 대화" 버튼을 보여 줍니다.

```json
{ "error": { "type": "policy", "code": "tool_not_allowed", "message": "허용되지 않은 툴입니다: delete_file", "tools": ["delete_file"] } }
```

| 상태 | 확장이 하는 일 |
| --- | --- |
| 401 | 인증 구현이 갱신할 수 있으면 한 번 갱신해서 다시 보냅니다. 아니면 "서버가 인증을 거부했습니다(401)"와 토큰을 넣는 버튼을 보여 줍니다 |
| 403, `error.type`이 `"policy"` | "서버가 권한 밖 요청이라 막았습니다: `<error.message>`"와 "새 대화" 버튼을 보여 줍니다 |
| 403, `"policy"`이고 `error.code`가 `"tool_call_blocked"` | 모델의 답을 막은 것입니다. 아래 "모델의 답을 정책으로 막을 때"처럼 다룹니다(새 대화를 권하지 않음) |
| 403, 그 밖 | 401과 같은 안내를 보여 줍니다. 다시 보내지 않습니다 |
| 429, 503 | `Retry-After`(초 또는 HTTP 날짜)만큼 기다렸다가 같은 본문을 다시 보냅니다 |
| 그 밖 | "LLM 서버 오류 `<상태>`: `<본문 앞 500자>`"를 보여 줍니다 |

- **다시 보내기(429, 503)**
  - 세 번까지 다시 보냅니다. 네 번째도 429나 503이면 오류로 보여 줍니다.
  - `Retry-After`가 없으면 2초, 4초, 8초를 기다립니다. 한 번에 120초보다 오래 기다리지 않습니다.
  - 기다리는 동안 패널에 남은 시간과 사유가 보입니다.
- **오류 본문**
  - `error.message`는 500자까지 보여 줍니다. 개발자가 읽고 알아들을 말로 쓰세요.
  - `error.type`은 `"policy"`인지만 봅니다. `code`와 `tools`는 확장이 쓰지 않으니, 서버 로그와 맞춰 볼 때 쓰세요.
- **스트림을 연 뒤의 오류**
  - 200을 보낸 뒤에 문제가 생기면 `data: {"error": {"message": "…"}}`를 보내고 닫으세요. 확장은 "LLM 서버 오류: `<message>`"를 보여 주고 멈춥니다.
  - 이때는 상태 코드가 이미 200이라 다시 보내지 않고, "새 대화" 버튼도 나오지 않습니다.
  - 그래서 **요청의 정책 검사와 사용량 검사는 응답 헤더를 보내기 전에** 끝내야 합니다.
  - 확장은 이 오류를 받으면 그 답을 통째로 버립니다. 앞서 받은 툴 호출 조각도 돌리지 않고, 그 답은 대화 기록에 남지 않습니다.
- **모델의 답을 정책으로 막을 때**: 툴 호출 조각을 넘기지 않고 아래 한 줄과 `data: [DONE]`을 보냅니다. `code`는 `"tool_call_blocked"`로 하고, `tools`에 막은 툴 이름을 넣으세요.
  - 확장은 그 답을 버리고, 모델에게 `tools`의 툴이 없는 툴이라고 알려 다시 묻습니다(한 질문에서 두 번까지).
  - 그래도 막히면 "서버가 정책에 따라 모델의 답을 막았습니다: `<message>`"를 보여 주고 그 질문을 끝냅니다. 대화는 그대로 이어 갈 수 있습니다.
  - 스트리밍이 아닌 답이면 헤더를 보내기 전이니 403에 같은 본문을 돌려주세요.

  ```json
  { "error": { "type": "policy", "code": "tool_call_blocked", "message": "허용되지 않은 툴(run_shell)을 부르려 했습니다. 질문을 바꿔 다시 보내세요.", "tools": ["run_shell"] } }
  ```
- **연결이 끊기면**: 연결하지 못하거나 스트림 도중에 끊기면 "LLM 서버에 연결하지 못했습니다"를 보여 줍니다. 다시 보내지 않습니다.

### 하위 에이전트의 요청

- 모델이 `explore`를 부르면, 확장은 그 툴을 돌리는 동안 하위 대화를 따로 엽니다. 하위 대화의 모델 요청도 L2로 옵니다.
- 같은 토큰, 같은 대화 ID 헤더, 같은 `model`로 옵니다. 따로 붙이는 표시는 없습니다.
- 가려내려면 이 둘을 보세요.
  - 시스템 프롬프트가 "당신은 상위 코드 에이전트가 맡긴 조사를 하는 하위 에이전트입니다"로 시작합니다.
  - `tools`에 읽기 전용 툴만 있습니다.
- 반복 횟수는 `maxIterations`와 20 가운데 작은 값까지입니다.

### 구현 메모

- **검사**: 프록시가 막을 기준과 막는 법은 [서버 규격 7장](server-spec.md#7-llm-프록시가-막는-법)에 있습니다. 1장의 "LLM 프록시 안의 흐름"이 그 차례입니다.
- **모델 서버로 넘기기**: 본문을 그대로 넘겨도 됩니다. 확장은 OpenAI 규격 밖의 필드를 보내지 않습니다.
- **모델 서버 고르기**: 모델 서버는 tool calling을 지원해야 합니다(vLLM이면 `--enable-auto-tool-choice`와 `--tool-call-parser`).
- **캐시**: 같은 대화 ID 헤더의 요청을 같은 모델 서버로 보내면 프롬프트 캐시가 잘 맞습니다.

## 6. S1·S2 스킬 API

목록(S1)과 본문(S2), GET 두 가지만 받습니다. 시스템 프롬프트에는 이름과 설명만 들어가고, 본문은 모델이 `load_skill`을 부를 때 받습니다. 스킬은 글일 뿐이라, 스킬에 딸린 스크립트는 내려받지도 실행하지도 않습니다.

### S1 목록: GET {skillsUrl}

```http
GET /skills HTTP/1.1
Host: ai.example.com
Accept: application/json
Authorization: Bearer <토큰>
User-Agent: policy-based-code-agent/0.2.0
x-session-id: code-agent-6f1c2a9e-3b7d-4c1e-9a52-0d8e7f6a1b2c
```

- 새 대화의 첫 질문 때 M1과 동시에 부릅니다.
- 정책이 `load_skill`을 빼면 부르지 않습니다.

<!-- 스킬 목록 예시 -->
```json
{
  "version": "2026.12-1",
  "skills": [
    { "name": "order-service-io", "description": "주문 서비스의 입력·출력 필드를 다룰 때 읽는다." },
    { "name": "java-logging-rules", "description": "자바 코드에 로그를 넣거나 고칠 때 읽는다." }
  ]
}
```

| 필드 | 형식 | 필수 | 쓰는 곳 |
| --- | --- | --- | --- |
| `version` | 글 | | 실행 기록에 턴마다 남습니다. 어느 버전의 스킬로 답했는지 나중에 맞춰 볼 때 씁니다 |
| `skills` | 배열 | ○ | 스킬 목록 |
| `skills[].name` | 글 | ○ | `^[a-z0-9][a-z0-9-]{0,63}$`. S2 주소에도 그대로 들어갑니다 |
| `skills[].description` | 글 | ○ | 모델이 보고 스킬을 읽을지 정합니다. 1024자에서 자릅니다. "언제 읽는지"를 쓰세요 |

- 이름이 규칙에 맞지 않거나, 앞에서 나온 이름이거나, `description`이 글이 아닌 항목은 뺍니다.
- `skills`가 비었으면 모델에게 `load_skill`을 주지 않습니다.
- 모델은 시스템 프롬프트에서 이렇게 봅니다.

  ```
  ## 스킬
  아래는 쓸 수 있는 스킬 목록입니다. …
  - order-service-io: 주문 서비스의 입력·출력 필드를 다룰 때 읽는다.
  ```

- **실패**: 2xx가 아니거나, JSON이 아니거나, 시간을 넘기면 스킬 목록을 받지 못했다고 알리고 스킬 없이 이어 갑니다.

### S2 본문: GET {skillsUrl}/{name}

```http
GET /skills/order-service-io HTTP/1.1
Host: ai.example.com
Accept: text/markdown, text/plain, application/json
Authorization: Bearer <토큰>
User-Agent: policy-based-code-agent/0.2.0
x-session-id: code-agent-6f1c2a9e-3b7d-4c1e-9a52-0d8e7f6a1b2c
```

- 모델이 `load_skill`을 부를 때 부릅니다. S1 목록에 없는 이름이면 부르지 않고 모델에게 오류로 돌려줍니다.
- 한 대화에서 스킬마다 한 번만 부릅니다. 두 번째부터는 받아 둔 본문을 씁니다.
- 응답은 둘 가운데 하나로 주세요.
  - SKILL.md 본문을 글로: `Content-Type: text/markdown; charset=utf-8`(또는 `text/plain`)
  - JSON으로: `Content-Type: application/json`에 `{ "content": "…" }`. `content`가 글이 아니면 본문 전체를 글로 씁니다.

  ```http
  HTTP/1.1 200 OK
  Content-Type: text/markdown; charset=utf-8

  # 주문 서비스 입출력
  - 주문 ID는 ORD로 시작하는 12자리다.
  - …
  ```

- 모델에게는 `# 스킬: <이름>` 줄 뒤에 본문을 붙여 툴 결과로 줍니다. `maxToolResultChars`에서 자릅니다.
- **실패**: 2xx가 아니거나 시간을 넘기면 모델에게 "오류: 스킬 본문을 받지 못했습니다(`<상태>`): `<이름>`"을 돌려줍니다. 대화는 이어 갑니다.

## 7. M1·M2 MCP 서버

MCP 2026-07-28의 무상태 Streamable HTTP로 붙고, `tools/list`와 `tools/call`만 씁니다. 툴은 서버에서 돌고, 읽기 전용이어야 합니다.

### 공통 요청

```http
POST /mcp HTTP/1.1
Host: ai.example.com
Content-Type: application/json
Accept: application/json, text/event-stream
MCP-Protocol-Version: 2026-07-28
Mcp-Method: tools/call
Mcp-Name: io_search_service
Authorization: Bearer <토큰>
User-Agent: policy-based-code-agent/0.2.0
x-session-id: code-agent-6f1c2a9e-3b7d-4c1e-9a52-0d8e7f6a1b2c
```

- 본문은 JSON-RPC 2.0 요청 하나입니다. `params._meta`에 프로토콜 버전을 싣습니다.
- `id`는 숫자이고, 대화마다 1부터 하나씩 늘어납니다. 응답에 같은 `id`를 넣어 주세요.
- `Mcp-Name`은 `tools/call`일 때만 붙습니다.
- `initialize`를 보내지 않고, MCP 세션(`Mcp-Session-Id`)도 쓰지 않습니다. 쓰는 MCP 서버 라이브러리가 세션을 요구하면 무상태(stateless) 모드로 띄우세요.
- `GET`은 보내지 않습니다. 서버가 먼저 보내는 SSE를 쓰지 않는다면 `GET`에는 `405`로 답하면 됩니다.

### 공통 응답

- JSON 하나로 답해도 되고(`Content-Type: application/json`), SSE로 답해도 됩니다(`text/event-stream`).
- SSE로 답하면 확장은 본문을 끝까지 받은 뒤 `id`가 맞는 JSON-RPC 응답을 찾아 씁니다. 중간 알림(`notifications/progress` 등) 같은 다른 이벤트는 건너뜁니다. 응답을 보냈으면 스트림을 닫으세요.
- 실패는 이렇게 다룹니다.

  | 서버가 이렇게 답하면 | M1(목록)이면 | M2(툴 호출)이면 |
  | --- | --- | --- |
  | 2xx가 아닌 상태 | MCP 툴 목록을 받지 못했다고 알리고 확장의 툴만으로 이어 갑니다 | 모델에게 "오류: MCP 서버가 `<상태>`을(를) 돌려줬습니다: `<본문 앞 200자>`"를 돌려줍니다 |
  | JSON-RPC `error` | 위와 같습니다 | 모델에게 "오류: MCP 오류: `<error.message>`"를 돌려줍니다 |
  | JSON이 아닌 본문, SSE에서 `id`가 맞는 응답이 없음 | 위와 같습니다 | 모델에게 오류로 돌려줍니다 |
  | `requestTimeoutSec`를 넘김 | 위와 같습니다 | 모델에게 오류로 돌려줍니다 |

- **JSON-RPC `error`와 `isError`를 가려 쓰세요.**
  - 요청 자체가 틀렸으면(없는 툴, 틀린 메서드) JSON-RPC `error`로 답합니다. 예: `{"code": -32602, "message": "없는 툴: …"}`
  - 툴은 돌았지만 결과가 실패면(검색 결과 없음, 인자가 틀림) `result.isError: true`로 답합니다. 모델이 그 글을 읽고 고쳐서 다시 부릅니다.

### M1 tools/list

<!-- MCP 요청 예시 -->
```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/list",
  "params": { "_meta": { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } }
}
```

<!-- MCP 툴 목록 예시 -->
```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "tools": [
      {
        "name": "io_search_service",
        "title": "서비스 찾기",
        "description": "업무 이름이나 서비스 ID로 서비스를 찾습니다. 결과의 ID로 io_get_service_io를 부르세요.",
        "inputSchema": { "type": "object", "properties": { "keyword": { "type": "string" } }, "required": ["keyword"] },
        "annotations": { "readOnlyHint": true }
      }
    ]
  }
}
```

- 새 대화의 첫 질문 때 S1과 동시에 부릅니다.
- `result.nextCursor`가 있으면 `params.cursor`에 그 값을 넣어 이어 받습니다. 20쪽까지 받습니다.
- 툴마다 이 값을 씁니다.

  | 필드 | 형식 | 필수 | 쓰는 곳 |
  | --- | --- | --- | --- |
  | `name` | 글 | ○ | 모델이 보는 툴 이름. `^[A-Za-z0-9_-]{1,64}$` |
  | `description` | 글 | | 모델이 보는 설명. 없으면 `title`을, 그것도 없으면 이름을 씁니다 |
  | `inputSchema` | 객체 | | 모델이 보는 인자 스키마. 없으면 빈 객체 스키마를 씁니다 |
  | `title` | 글 | | 패널의 단계 줄에 보이는 이름 |
  | `annotations.readOnlyHint` | 참·거짓 | | `true`면 하위 에이전트도 이 툴을 씁니다. 시험 실행 툴은 `false`로 줍니다 |

- 이런 툴은 빼고, 출력 패널에 이름을 남깁니다.
  - 이름이 규칙에 맞지 않는 툴
  - 이름이 확장의 툴(꺼 둔 것 포함), `explore`, `load_skill`과 겹치는 툴
  - 앞에서 이미 나온 이름의 툴
- 정책에 `allowedTools`가 있으면, 그 목록에 이름이 있는 MCP 툴만 모델에게 갑니다.

### M2 tools/call

<!-- MCP 요청 예시 -->
```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "method": "tools/call",
  "params": {
    "name": "io_search_service",
    "arguments": { "keyword": "주문취소" },
    "_meta": { "io.modelcontextprotocol/protocolVersion": "2026-07-28" }
  }
}
```

<!-- MCP 툴 결과 예시 -->
```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "result": {
    "content": [ { "type": "text", "text": "1건 찾음: ORD-CANCEL-01 주문취소. 정확한 ID로 io_get_service_io를 부르세요." } ],
    "isError": false
  }
}
```

- 모델이 MCP 툴을 부를 때마다 부릅니다. `arguments`는 모델이 만든 JSON 객체 그대로입니다.
- 결과는 이렇게 글로 바꿔 모델에게 줍니다.

  | `content[]` 항목 | 모델이 받는 글 |
  | --- | --- |
  | `{"type": "text", "text"}` | `text` 그대로 |
  | `{"type": "resource", "resource": {"text"}}` | `resource.text` 그대로 |
  | `{"type": "resource_link", "uri"}` | `(자료 링크: <uri>)` |
  | 그 밖(그림, 소리 등) | 글로 받을 수 없어 뺐다는 안내 |

  - 항목이 여럿이면 줄바꿈으로 잇습니다.
  - `content`가 비었고 `structuredContent`가 있으면 그것을 JSON 글로 줍니다.
  - 아무것도 없으면 `(빈 결과)`를 줍니다.
  - `maxToolResultChars`에서 자릅니다.
- `isError: true`면 모델에게 `오류: <글>`로 줍니다. 모델이 고쳐서 다시 부를 수 있게 무엇이 틀렸는지 쓰세요.

### 구현 메모

- MCP 툴은 조회이거나 시험 환경 안의 실행이어야 합니다. 운영 시스템에 쓰거나 지우는 툴을 두지 마세요([서버 규격 "어댑터 종류"](server-spec.md#어댑터-종류)).
- 확장은 툴이 실제로 무엇을 하는지 알 수 없어서 `readOnlyHint`를 믿습니다. `true`인 툴은 하위 에이전트도 쓰고, 아닌 툴(빠뜨린 툴 포함)은 M2를 보내기 전에 실행 확인 규칙에 따라 개발자에게 묻습니다. 지금은 `exec.confirm`이 `always`일 때만 묻습니다([서버 규격 12장 "실행 확인"](server-spec.md#실행-확인)). 개발자가 건너뛰면 M2를 보내지 않습니다. 0.1.0은 묻지 않고 불렀습니다.
- 툴 결과는 L2를 거쳐 모델로 갑니다. 결과에 개인정보나 비밀값이 섞이지 않게 MCP 서버에서 거르세요.

## 8. 연결 확인

패널 머리줄의 "연결 확인" 버튼은 넣은 주소마다 연결을 단계별로 확인합니다. 서버는 이 요청에 아무 상태로나 답하면 됩니다.

- **보내는 주소**: `llmUrl`, `configUrl`, `skillsUrl`, `mcpUrl`에 넣은 주소 그대로입니다. `llmUrl`이면 `/v1/models`가 아니라 `https://ai.example.com` 같은 뿌리 주소로 갑니다.
- **단계**: DNS 조회 → TCP 연결 → Node `https` 모듈로 GET → `fetch`로 GET. 단계마다 걸린 시간과 결과를 보여 줍니다.
- **토큰을 붙이지 않습니다.** 그래서 401, 404가 와도 "연결됨"입니다. 응답이 오기만 하면 됩니다.
- 끝에 IDE의 네트워크 설정(프록시 환경변수 등)을 덧붙여, 개발자가 연결 문제를 서버 담당자에게 그대로 전할 수 있게 합니다.

## 9. 서버 시험하기

`npm run mock`으로 띄우는 모의 서버가 이 명세의 본보기입니다. 직접 만든 서버는 아래 명령으로 요청마다 확인하고, 마지막에 확장으로 확인하세요.

### 본보기: 모의 서버

`scripts/mock-llm.mjs` 파일 하나에 일곱 요청이 다 들어 있습니다. 바깥 패키지 없이 Node만으로 돕니다.

| 경로 | ID | 하는 일 |
| --- | --- | --- |
| `GET /config` | C1 | 원격 설정. `allowedTools`에 삭제와 이름 바꾸기를 넣지 않았습니다 |
| `GET /v1/models` | L1 | 모델 하나를 돌려줍니다 |
| `POST /v1/chat/completions` | L2 | 정책을 검사한 뒤(`policyViolation`), 정해 둔 각본대로 SSE로 답합니다(`streamCompletion`). `UPSTREAM`으로 넘길 때는 모델의 답도 검사합니다(`relayChecked`) |
| `GET /skills`, `GET /skills/{name}` | S1, S2 | 지어낸 예시 스킬 세 개 |
| `POST /mcp` | M1, M2 | 지어낸 조회 툴 여섯 개(`handleMcp`): 서비스 IO(`io_*`), 표준 용어 사전(`dict_*`), DB 스키마(`db_*`). `GET`에는 405 |

실제로 세울 때 시작점으로 쓸 샘플은 [server-sample/](../server-sample/README.md)에 있습니다. 파이썬 게이트웨이와 LiteLLM으로 C1·L1·L2·S1·S2를 받고, 이 장의 점검표를 그대로 통과합니다.

`UPSTREAM=<OpenAI 호환 주소> npm run mock`으로 띄우면 L1·L2만 그 주소로 넘기고, 요청과 모델의 답 검사는 그대로 합니다. 실제 모델이 정책 안에서 어떻게 움직이는지 볼 때 씁니다.

### 요청마다 확인하기

아래 명령은 `BASE`(서버 주소)와 `TOKEN`(시험용 토큰)을 환경변수로 받습니다. 모의 서버라면 `BASE=http://127.0.0.1:4000`이고 토큰은 아무 값이나 됩니다.

1. **C1**: JSON 객체가 오고, [스키마](remote-config.schema.json)에 맞아야 합니다.

   ```bash
   curl -s -w "\n%{http_code} %{time_total}s\n" -H "Authorization: Bearer $TOKEN" "$BASE/config"
   ```

   - [ ] `200`과 JSON 객체, 5초 안
   - [ ] 스키마 검사기(JSON Schema 2020-12)로 검사해 틀린 곳이 없음
   - [ ] 토큰이 틀리면 2xx가 아닌 상태
2. **L1**: `data[].id`와 모델 크기가 와야 합니다.

   ```bash
   curl -s -H "Authorization: Bearer $TOKEN" "$BASE/v1/models"
   ```

   - [ ] 정책의 모델이 `data`에 있고, 그 항목에 모델 크기(`context_length` 등)가 있음
3. **L2 스트림**: `data:` 줄이 이어지고, `usage`와 `[DONE]`으로 끝나야 합니다.

   ```bash
   curl -sN -X POST "$BASE/v1/chat/completions" \
     -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -H "Accept: text/event-stream" \
     -d '{"model":"qwen3-coder","messages":[{"role":"user","content":"안녕"}],"stream":true,"stream_options":{"include_usage":true}}'
   ```

   - [ ] `Content-Type: text/event-stream`(헤더를 보려면 `-i`)
   - [ ] 마지막 쪽 조각에 `usage`, 끝에 `data: [DONE]`
4. **L2 정책 검사**: 목록 밖 툴이면 403 `policy`가 와야 합니다.

   ```bash
   curl -s -w "\n%{http_code}\n" -X POST "$BASE/v1/chat/completions" \
     -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
     -d '{"model":"qwen3-coder","messages":[{"role":"user","content":"x"}],"tools":[{"type":"function","function":{"name":"run_shell","parameters":{"type":"object"}}}]}'
   ```

   - [ ] `403`과 `"type":"policy"`
   - [ ] `tools`는 그대로 두고 `messages`에 목록 밖 툴의 `tool_calls`를 넣어도 `403`
   - [ ] 모델의 답에 목록 밖 툴 호출이 있으면 그 조각은 오지 않고 `"type":"policy"`, `"code":"tool_call_blocked"`인 `error` 줄과 `[DONE]`으로 끝남. 실제 모델로는 만들기 어려우니, 정해 둔 답을 하는 가짜 모델 서버를 앞에 두고 확인합니다(본보기: `server-sample/test_gateway.py`, `test/mockServer.test.ts`)

     ```bash
     curl -s -w "\n%{http_code}\n" -X POST "$BASE/v1/chat/completions" \
       -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
       -d '{"model":"qwen3-coder","messages":[{"role":"user","content":"x"},{"role":"assistant","content":null,"tool_calls":[{"id":"c1","type":"function","function":{"name":"run_shell","arguments":"{}"}}]},{"role":"tool","tool_call_id":"c1","content":"ok"}]}'
     ```

5. **S1·S2**

   ```bash
   curl -s -H "Authorization: Bearer $TOKEN" -H "Accept: application/json" "$BASE/skills"
   curl -s -H "Authorization: Bearer $TOKEN" "$BASE/skills/<목록에 있는 이름>"
   ```

   - [ ] 목록의 `name`이 모두 규칙에 맞고 겹치지 않음
   - [ ] 본문이 글(`text/markdown`)이나 `{"content": …}`로 옴
6. **M1·M2**

   ```bash
   curl -s -X POST "$BASE/mcp" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
     -H "Accept: application/json, text/event-stream" -H "MCP-Protocol-Version: 2026-07-28" -H "Mcp-Method: tools/list" \
     -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28"}}}'
   ```

   - [ ] `initialize` 없이 바로 `result.tools`가 옴
   - [ ] 툴 이름이 확장의 툴 이름([서버 규격 9장](server-spec.md#9-툴-이름))과 겹치지 않음
   - [ ] 없는 툴을 부르면 JSON-RPC `error`, 툴이 실패하면 `isError: true`

### 확장으로 확인하기

1. 설정에 주소를 넣고 머리줄의 "연결 확인"을 누릅니다.
   - [ ] 넣은 주소가 모두 연결된다고 나옴
2. 새 대화에서 질문 하나를 보내고 출력 패널 "정책 기반 코드 에이전트"를 봅니다.
   - [ ] `할 수 있는 일(원격 설정): …`과 `모델에게 주지 않는 툴: …`이 기대대로 찍힘
   - [ ] `스킬 N개`, `MCP 툴 N개`가 기대한 수로 찍힘
   - [ ] `이름이 겹치거나 규격에 맞지 않아 뺀 MCP 툴`이 찍히지 않음
3. 채팅의 "실행 기록" 탭에서 요청을 펼칩니다.
   - [ ] 보낸 메시지와 툴 목록이 기대대로임
   - [ ] 입력창 아래 "컨텍스트 N%"가 보임(`usage`와 모델 크기를 받았다는 뜻)
4. 서버를 끄거나 C1 값 하나를 일부러 틀리게 내려 줍니다(예: `"allowedTools": "read_file"`).
   - [ ] 확장이 대화를 시작하지 않고, 틀린 키를 알림

## 10. 버전과 호환

- **더할 때는 고를 수 있는 것만 더합니다.** 응답의 새 필드는 옛 확장이 무시하고, 요청의 새 필드는 서버가 무시해도 되게 만듭니다.
- **C1의 모르는 키는 무시합니다.** 새 키를 먼저 내려 줘도 옛 확장이 깨지지 않습니다.
- **MCP 프로토콜 버전은 `2026-07-28`로 고정했습니다.** `_meta`의 키 이름(`io.modelcontextprotocol/protocolVersion`)은 정식 규격과 게이트웨이 구현을 보고 바꿀 수 있습니다(`src/core/mcp.ts`의 `MCP_META_VERSION_KEY`).
- **기록과 맞춰 보기**: `harnessVersion`(C1)과 스킬의 `version`(S1)은 실행 기록에 턴마다 남습니다. 답이 이상할 때 어느 버전이었는지 맞춰 보세요.
- **이 문서의 바뀜**: 요청이나 응답의 모양이 바뀌면 이 문서와 시험(`test/serverApi.test.ts`)을 함께 고칩니다.
