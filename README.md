# 정책 기반 코드 에이전트 (Policy-based Code Agent)

할 수 있는 일을 정책이 정하는 코드 에이전트입니다. 프로그램을 실행하지 않고, 코드를 찾아 읽고 고친 내용을 제안하며, 저장과 적용은 개발자가 합니다.

VS Code 사이드바 채팅으로 질문하면, 확장 안의 에이전트 루프가 정책이 허용한 툴만으로 워크스페이스 코드를 찾아보고 고칩니다.
LLM은 OpenAI 호환 API면 어디든 붙습니다. 원격 설정·스킬·MCP는 주소를 넣었을 때만 쓰고, 비워 두면 그 기능 없이 동작합니다.
프로그램이나 셸 명령을 실행하는 툴은 없습니다.

### 정책 기반이란

- **할 수 있는 일은 정책이 정합니다.** 모델에게 줄 툴(`allowedTools`·`disabledTools`), 막을 경로(`blockedPaths`), 지침(하네스), 반복·크기 상한이 정책입니다.
- **정책은 원격 설정에서 받습니다**(`codeAgent.configUrl`). 주소가 있는데 받지 못하면 시작하지 않습니다. 주소가 비어 있으면 로컬 설정이 곧 정책이고, 기본값은 모든 기능입니다.
- **정책 밖의 툴은 모델이 모릅니다.** 툴 목록·설명·결과 어디에도 이름이 남지 않으므로 쓰자고 제안하지도 않습니다.
- **실제로 막는 곳은 서버입니다.** 확장은 공개 소스라 고쳐 쓸 수 있으므로, 모든 모델 요청이 지나가는 LLM 프록시가 정책 밖 요청을 403으로 막습니다(아래 "서버 쪽 검사").
- **바꾸는 일은 사람이 마무리합니다.** 수정은 저장 전 상태로 반영하고, 읽기 전용 파일·삭제·이름 바꾸기는 제안으로만 쌓아 개발자가 적용합니다.

## 빠르게 돌려 보기 (실제 LLM 없이)

```bash
npm install
npm run mock          # 모의 서버: http://127.0.0.1:4000
```

VS Code로 이 폴더를 열고 F5 실행 구성에서 **확장 실행 (모의 서버)**를 고르면 `sample-mock.code-workspace`가 열린 새 창이 뜹니다. 이 워크스페이스는 LLM·원격 설정·스킬·MCP 주소를 모두 모의 서버로 둡니다.
왼쪽 활동 표시줄의 **정책 기반 코드 에이전트** 아이콘을 눌러 아래처럼 보내 보세요.
오른쪽 사이드바의 Copilot 채팅은 VS Code에 들어 있는 기본 기능이고 이 확장과는 관계가 없습니다.
아이콘이 안 보이면 보기를 끌어서 다른 곳(예: 터미널 탭 안)으로 옮긴 경우입니다. 그 보기의 제목줄을 오른쪽 클릭 → **위치 재설정**으로 되돌립니다.

- `둘러봐줘` → glob → read_file 순서로 파일을 읽고 요약합니다.
- `고쳐줘` → plan_edits → edit_file로 시연용 줄을 하나 넣습니다(저장 전 상태).
- `주문취소 서비스의 입력 필드를 알려줘` → load_skill로 예시 스킬을 읽고, MCP 툴로 서비스를 검색한 뒤 상세를 봅니다.
- 체크아웃 흐름을 보려면 먼저 파일을 읽기 전용으로 만드세요: `chmod a-w sample-workspace/src/*.java`
  (되돌리기: `chmod u+w sample-workspace/src/*.java`)

모의 서버는 정해진 순서로 툴을 부르는 각본 서버입니다. 실제 모델 품질과는 관계가 없습니다.
실제 모델이 스킬과 MCP 툴을 어떻게 쓰는지 보려면, LLM 요청만 다른 서버로 넘기는 중계 모드로 띄웁니다. 확장이 보낸 인증 헤더를 그대로 넘기므로 토큰은 확장에 넣은 것을 씁니다.

```bash
UPSTREAM=https://opencode.ai/inference/go/openai npm run mock   # 모델 이름은 MODEL로 바꿈
```

## OpenCode Go 모델로 돌려 보기

OpenCode Go의 OpenAI 호환 엔드포인트(`/openai/v1/chat/completions`)에 바로 붙여 실제 모델로 시험할 수 있습니다.

1. 실행 구성에서 **확장 실행 (OpenCode Go)**를 고르고 **디버깅 없이 실행(⌃F5)**합니다. `sample-go.code-workspace`가 열리고 아래 설정이 들어갑니다.
   F5(디버깅)로 띄우면 외부 서버 요청이 멈출 수 있습니다. 아래 "응답이 없을 때"를 보세요.
   ```json
   "codeAgent.llmUrl": "https://opencode.ai/inference/go/openai",
   "codeAgent.model": "deepseek-v4.1-flash",
   "codeAgent.sessionHeader": "x-opencode-session"
   ```
2. 새 창에서 명령 팔레트 → **정책 기반 코드 에이전트: API 토큰 설정** → Go를 구독한 워크스페이스의 Console 키(`oc_sk_…`)를 붙여 넣습니다.
   키를 파일에 둔 경우 `pbcopy < ~/.config/opencode-go/api_key`로 복사해 붙여 넣으면 됩니다.
3. 채팅에 고칠 내용을 보냅니다. 예: "src/OrderService.java의 cancelOrder에서 이미 취소된 주문이면 IllegalStateException을 던지도록 고쳐줘"

참고
- Go는 요청마다 `x-opencode-session` 헤더가 없으면 400을 돌려줍니다. 확장은 대화마다 ID를 만들어 `codeAgent.sessionHeader`에 적은 헤더로 보냅니다. 같은 ID 안에서 프롬프트 캐시도 잡힙니다.
- Go는 rate limit 헤더를 보내지 않아 상태줄에 남은 요청 수는 안 나오고, 응답별 토큰 수만 나옵니다.
- 모델은 툴을 지원하는 것이어야 합니다(`go_models`의 `no-tools`는 안 됨). `no-zdr` 모델은 제공자가 프롬프트를 보관할 수 있으니 피하세요.
- Go는 외부 서비스입니다. 외부로 보내면 안 되는 코드는 보내지 말고 `sample-workspace` 같은 예제로만 시험하세요.

### 응답이 없을 때

- 패널 위쪽 상태줄에 지금 단계("설정 확인 중…", "모델 응답 기다리는 중…")가 나옵니다. 오른쪽 **연결 확인**을 누르면 넣어 둔 주소(LLM·원격 설정·스킬·MCP)마다 DNS → TCP → Node https → fetch 순서로 연결되는지 보여 줍니다.
- 출력 패널 → **정책 기반 코드 에이전트**에 단계별 기록(토큰 유무, 요청 주소, 응답 코드, 걸린 시간)이 남습니다. 토큰 값은 남기지 않습니다.
- **F5로 띄운 개발 창에서는 https·fetch가 멈출 수 있습니다.** 연결 확인에서 DNS·TCP는 되는데 https·fetch만 8초 넘게 끝나지 않으면 이 경우입니다. VS Code 1.147 + js-debug 1.151에서, 디버거가 붙은 확장 프로세스는 요청을 보내기 전 단계에서 멈췄습니다(소켓을 열지 않음). 같은 VS Code에서 디버거 없이 띄우면 정상이었습니다. ⌃F5(디버깅 없이 실행)나 아래 명령으로 띄우세요.
  ```bash
  code --extensionDevelopmentPath="$PWD" "$PWD/sample-go.code-workspace"
  ```
- 서버가 401·403을 돌려주면 오류 아래 **API 토큰 설정** 버튼이 나옵니다.

라이브 테스트(설치된 VS Code를 띄워 `sample-workspace` 복사본을 Go 모델로 고쳐 봄):

```bash
CODE_AGENT_SERVER=https://opencode.ai/inference/go/openai \
CODE_AGENT_MODEL=deepseek-v4.1-flash \
CODE_AGENT_SESSION_HEADER=x-opencode-session \
CODE_AGENT_TOKEN_FILE=~/.config/opencode-go/api_key \
npm run test:live
```

## 설정

기능마다 주소를 따로 넣습니다. LLM API 주소 말고는 **비워 두면 그 기능을 쓰지 않습니다**(빈 주소에서 다른 주소를 짐작해 만들지 않음).

| 설정 | 기본값 | 설명 |
| --- | --- | --- |
| `codeAgent.llmUrl` | (빈 값) | **LLM API**(OpenAI 호환). 이 아래의 `/v1/chat/completions`, `/v1/models`를 부름. 주소가 `/v1`로 끝나도 됨. 비어 있으면 패널이 이 설정을 여는 버튼과 함께 안내하고 요청하지 않음 |
| `codeAgent.model` | (빈 값) | 원격 설정이 모델을 주면 그 값, 둘 다 없으면 `/v1/models`의 첫 모델 |
| `codeAgent.configUrl` | (빈 값) | **원격 설정**. 대화를 시작할 때 GET해 받은 값(할 수 있는 일 목록 포함)이 로컬 설정보다 우선. 비어 있으면 로컬 설정만(모든 기능). 주소가 있는데 받지 못하면 시작하지 않음 |
| `codeAgent.skillsUrl` | (빈 값) | **스킬 API**. 비어 있으면 스킬 없음 |
| `codeAgent.mcpUrl` | (빈 값) | **MCP 서버**(Streamable HTTP). 비어 있으면 MCP 툴 없음 |
| `codeAgent.sessionHeader` | (빈 값) | 대화 ID를 실어 보낼 헤더 이름. 서버 로그·프롬프트 캐시용. OpenCode Go는 `x-opencode-session` |
| `codeAgent.agentName` | (빈 값) | 답변 위에 보이는 에이전트 이름(40자까지). 비어 있으면 "정책 기반 코드 에이전트". 바꾸면 열린 대화에도 바로 반영 |
| `codeAgent.agentAvatar` | `robot` | 이름 앞 그림. `robot`(경비 로봇) 또는 `glasses`(큰 안경을 낀 단발머리). 바꾸면 열린 대화에도 바로 반영 |
| `codeAgent.blockedPaths` | `.git`, `.env`, 키·인증서 등 | 읽기·쓰기를 막을 glob |
| `codeAgent.disabledTools` | `[]` | **모델에게 주지 않을 툴 이름**(로컬·`load_skill`·MCP 모두). 예: `["delete_file", "rename_file"]`. 아래 "툴 끄기" 참고 |
| `codeAgent.maxIterations` | 25 | 질문 하나에 LLM을 부르는 최대 횟수 |
| `codeAgent.maxToolResultChars` | 20000 | 툴 결과 하나의 최대 글자 수 |
| `codeAgent.requestTimeoutSec` | 120 | LLM이 이 시간 동안 아무것도 안 보내면 끊음 |
| `codeAgent.checkoutTimeoutSec` | 600 | 체크아웃 요청에 답이 없으면 "제안으로만 받기"로 처리 |
| `codeAgent.conversationCompression` | 꺼짐 | **대화 압축**. 켜면 턴이 끝날 때 그 턴의 원문을 모델이 쓴 입력 요약·응답 요약으로 바꿔 보냄. 채팅 입력창 아래 스위치와 같은 값. 대화 중에 바꾸면 다음 질문부터 적용 |
| `codeAgent.newChatSuggestTokens` | 60000 | 보낸 대화가 이 토큰 수를 넘으면 새 대화를 권함(대화마다 한 번). 0이면 끔 |
| `codeAgent.contextTrimTokens` | 40000 | **긴 대화 자동 정리**. 보낸 대화가 이 토큰 수를 넘으면 다음 질문 전에 지난 턴의 툴 결과를 짧은 안내로 바꿔 보냄(바로 앞 턴은 그대로). 0이면 끔 |
| `codeAgent.sessionKeepCount` | 50 | 대화 목록에 남길 대화 수(워크스페이스마다). 0이면 저장하지 않고 저장해 둔 대화도 지움 |
| `codeAgent.sessionKeepDays` | 30 | 마지막으로 쓴 지 이 날짜가 지난 대화는 지움. 0이면 기간 제한 없음 |

주소는 `http://`나 `https://`로 시작해야 합니다. 잘못된 주소면 패널이 그 설정을 여는 버튼과 함께 알립니다.

토큰은 명령 팔레트의 **정책 기반 코드 에이전트: API 토큰 설정**으로 넣습니다(OS 키체인에 저장). 비워 두면 Authorization 헤더 없이 호출합니다.
토큰은 **LLM API와 같은 출처(스킴·호스트·포트)인 주소에만** 보냅니다. 원격 설정·스킬·MCP를 다른 서버로 두면 그쪽에는 토큰 없이 요청하므로, LLM 토큰이 다른 서버로 새지 않습니다.
LiteLLM 같은 OpenAI 호환 게이트웨이나 vLLM 서버에 바로 붙일 수 있습니다. 모델 서버는 tool calling을 지원해야 합니다(vLLM은 `--enable-auto-tool-choice`와 `--tool-call-parser`).

### 원격 설정(`codeAgent.configUrl`) 응답 형식

대화를 시작할 때 한 번 GET합니다. 받은 값이 로컬 설정보다 우선하고, 없는 키는 로컬 설정을 씁니다. `disabledTools`만은 덮지 않고 로컬 목록과 **합칩니다**(원격 설정이 끈 툴은 로컬에서 다시 켤 수 없음).

**주소가 있는데 받지 못하면 대화를 시작하지 않습니다.** 할 수 있는 일을 원격 설정이 정하므로, 못 받은 채로 모든 기능을 열고 가지 않습니다. 주소가 비어 있으면 원격 설정 없이 로컬 설정만 따르고, 기본값은 모든 기능입니다.

```json
{
  "model": "qwen3-coder",
  "allowedTools": ["read_file", "glob", "grep", "plan_edits", "edit_file", "write_file", "get_problems", "todo_write", "load_skill", "io_search_service"],
  "blockedPaths": ["**/.git/**", "**/.env", "**/*.pem"],
  "disabledTools": ["delete_file", "rename_file"],
  "maxIterations": 25,
  "maxToolResultChars": 20000,
  "requestTimeoutSec": 120,
  "checkoutTimeoutSec": 600,
  "sessionHeader": "x-session-id",
  "newChatSuggestTokens": 60000,
  "contextTrimTokens": 40000,
  "sessionKeepCount": 50,
  "sessionKeepDays": 30,
  "harnessVersion": "2026.12",
  "harness": "(선택) 하네스 전문. 없으면 확장에 내장된 하네스를 씀"
}
```

`harness`를 주면 내장 하네스 대신 그 글이 시스템 프롬프트 맨 앞에 들어갑니다(뒤에 작업 폴더, `AGENTS.md`, 스킬 목록, 대화 압축 규칙이 그대로 붙음). 시스템 프롬프트는 모든 요청에 함께 가고, 대화 내내 바뀌지 않습니다.

- `allowedTools`: **할 수 있는 일 목록**. 툴 이름(로컬 툴, `load_skill`, MCP 툴 모두)이고, 있으면 이 목록에 있는 툴만 모델에게 줍니다. 빈 목록이면 툴 없이 대화만 합니다. 없으면 모든 툴입니다. 서버에 MCP 툴을 새로 만들었으면 여기에도 이름을 넣어야 쓰입니다.
- 목록은 새 대화를 시작할 때 다시 받습니다. 대화 중에는 툴 목록을 바꾸지 않습니다(서버 앞부분 캐시와 모델 혼란 때문).

### 서버 쪽 검사 (LLM 프록시)

확장의 허용 목록은 **협조하는 확장**에만 통합니다. 확장은 공개 소스라 고쳐 쓸 수 있고, 설정을 바꿔 원격 설정을 빼 버릴 수도 있습니다. 실제로 막는 곳은 모든 모델 요청이 지나가는 LLM 프록시(`llmUrl`)여야 합니다. 프록시가 할 일은 다음과 같습니다.

- 요청의 `tools`에 할 수 있는 일 목록 밖의 이름이 있으면 막습니다.
- `messages` 안 assistant 메시지의 `tool_calls`에 목록 밖 이름이 있어도 막습니다. 목록 밖 툴을 몰래 실행하고 결과를 돌려보내는 것까지 막기 위해서입니다.
- 막을 때는 HTTP 403에 OpenAI 형식 오류를 돌려줍니다. `type`이 `"policy"`이면 확장이 사유(`message`)와 함께 "새 대화 시작" 버튼을 보여 줍니다(권한이 대화 중에 바뀐 경우를 위해).

```json
{ "error": { "type": "policy", "code": "tool_not_allowed", "message": "허용되지 않은 툴입니다: delete_file", "tools": ["delete_file"] } }
```

- 사람이 직접 파일을 지우거나 명령을 실행하는 것은 원래 할 수 있는 일이라 막을 대상이 아닙니다. 막는 대상은 모델이 스스로 하는 일이고, 그건 모두 프록시를 지납니다.
- `npm run mock`의 모의 서버가 이 검사를 흉내 냅니다(목록에 삭제·이름 바꾸기는 없음).

### 스킬과 MCP 툴

`codeAgent.skillsUrl`이나 `codeAgent.mcpUrl`에 주소가 있으면, 새 대화의 첫 질문 때 원격 설정에 이어 둘을 동시에 받습니다. 받은 목록은 그 대화 내내 바꾸지 않습니다(서버 앞부분 캐시와 모델 혼란 때문).

- **스킬** `GET {skillsUrl}` → `{ version, skills: [{ name, description }] }`. 시스템 프롬프트에는 이름과 설명만 넣고, 모델이 `load_skill(name)`을 부르면 `GET {skillsUrl}/{name}`(SKILL.md 본문, 글 또는 `{ content }`)을 받아 툴 결과로 줍니다. 한 대화에서 같은 스킬은 한 번만 받습니다. 이름은 Agent Skills 규칙(소문자·숫자·하이픈)만 받습니다. 스킬에 딸린 스크립트는 내려받거나 실행하지 않습니다.
- **MCP** `POST {mcpUrl}` (MCP 2026-07-28, 무상태). `initialize` 없이 요청마다 `MCP-Protocol-Version` 헤더와 `params._meta`에 버전을 싣습니다. `tools/list`(쪽 나눔 이어 받기)로 받은 툴을 로컬 툴 뒤에 붙이고, 모델이 부르면 `tools/call`로 넘깁니다. 로컬 툴과 이름이 겹치거나 함수 이름 규격에 맞지 않는 툴은 빼고 로그에 남깁니다. 응답은 JSON·SSE 둘 다 받습니다.
- 세션 헤더는 LLM 요청과 같은 것을 보내고, 토큰은 위 규칙대로 LLM API와 같은 출처일 때만 보냅니다.
- 받지 못하면 알리고 그것 없이 진행합니다(스킬 없이, 또는 로컬 툴만으로).
- `npm run mock`의 모의 서버가 지어낸 예시 스킬 3개와 MCP 툴 2개(`io_search_service`, `io_get_service_io`)를 제공합니다.

## 동작

### 로컬 툴

| 툴 | 동작 |
| --- | --- |
| `read_file` | 줄 번호를 붙여 읽음. 편집기에 열린 저장 전 내용, 체크아웃 대기 중인 제안 내용을 우선 돌려줌 |
| `glob` | `workspace.findFiles`로 경로 목록(최대 200개) |
| `grep` | JS 정규식으로 줄 검색(최대 200줄). 셸이나 ripgrep을 실행하지 않음 |
| `plan_edits` | 고칠 파일 목록을 먼저 받아, 읽기 전용 파일을 모아 한 번에 체크아웃을 요청 |
| `edit_file` | `old_string` → `new_string`(정확히 한 곳). `WorkspaceEdit`로 저장 전 상태로 반영 |
| `write_file` | 새 파일을 만들고 내용을 저장 전 상태로 넣음(빈 파일은 바로 디스크에 생김). 이미 있는 파일은 거절. 형상관리 등록은 개발자가 함 |
| `get_problems` | IDE가 알고 있는 문제(컴파일 오류·경고)를 경로·등급으로 골라 읽음. 셸 없이 고친 결과를 확인하는 수단. 분석이 끝날 때까지 잠깐(최대 3초) 기다림 |
| `todo_write` | 여러 단계 작업의 할 일 목록을 적고 갱신. 입력창 위 "할 일" 카드에 그대로 보임 |
| `delete_file` | 파일 삭제를 **제안**. 변경 세트에 "삭제 제안"으로 쌓고, 개발자가 적용해야 지움 |
| `rename_file` | 파일 이름 바꾸기·옮기기를 **제안**. 변경 세트에 쌓고, 개발자가 적용해야 옮김 |
| `find_symbol` | 이름(일부)으로 클래스·메서드 등의 선언 위치를 찾음(최대 50개) |
| `file_outline` | 파일의 선언 목록을 줄 범위와 함께. 큰 파일은 이걸로 위치를 본 뒤 필요한 부분만 읽음 |
| `go_to_definition` | `path`·`line`·`symbol`로 가리킨 이름이 선언된 곳 |
| `find_references` | 같은 방식으로 가리킨 이름을 쓰는 곳(최대 100곳, 파일별로 묶음). 같은 이름의 다른 메서드는 섞이지 않음 |
| `open_file` | 개발자가 열어 달라고 한 파일을 편집기에 열고 그 줄로 이동(채팅 입력창 포커스는 그대로). 내용은 돌려주지 않고 그 줄만 확인용으로 돌려줌 |
| `explore` | 넓은 조사를 **하위 에이전트**에게 맡기고 보고만 받음(아래 참고) |

코드 탐색 툴 네 개는 IDE의 언어 지원이 분석한 결과를 읽기만 합니다(VS Code는 언어 확장이 등록한 제공자, `vscode.executeDefinitionProvider` 등). 툴의 이름·설명·결과 형식은 `src/core/codeNav.ts`가 정하고 IDE는 조회만 채우므로(`CodeNavigator`), 이클립스에서도 모델은 같은 툴을 봅니다. 결과에서 워크스페이스 밖·`blockedPaths` 위치는 이름도 넣지 않고 뺍니다. 그 언어의 확장이 없으면 "찾지 못했다"고 답하고 `grep`을 권합니다.

"cancelOrder 정의 열어줘"는 `find_symbol`(또는 커서 줄에서 `go_to_definition`)로 위치를 찾고 `open_file`로 엽니다. 이름을 모르면 `grep`으로 찾은 뒤 엽니다. 내장 하네스는 답변에서 위치를 `src/A.java:12`처럼 인라인 코드로 쓰게 해, 툴로 열지 않은 위치도 눌러서 열 수 있습니다.

툴을 언제 쓰는지(고친 뒤 `get_problems`로 확인, 세 단계 이상이면 `todo_write` 등)는 하네스가 아니라 각 툴의 설명에 적혀 있습니다. 툴을 끄면 사용법도 같이 빠지게 하기 위해서입니다.
`plan_edits`는 모델이 고칠 파일 목록을 먼저 내놓게 해, 읽기 전용 파일을 모아 한 번에 체크아웃을 요청하는 툴입니다. 스킬 주소가 있으면 `load_skill`, MCP 주소가 있으면 MCP 툴이 이 뒤에 붙습니다.

### 하위 에이전트 (`explore`)

"이 값이 어디서 만들어져 어디까지 가는지"처럼 파일을 여러 개 뒤져야 하는 조사를 모델이 `explore`로 맡기면, 새 대화를 따로 돌려 결론만 툴 결과로 받습니다. 조사하며 읽은 파일 내용은 하위 대화에만 남아 본 대화가 짧게 유지됩니다.

- 하위 에이전트는 그 대화에서 쓸 수 있는 **읽기 전용 툴**만 받습니다: `read_file`·`glob`·`grep`·`get_problems`·코드 탐색 네 개, 서버가 `annotations.readOnlyHint: true`라고 밝힌 MCP 툴. 고치기·할 일·`explore` 자신은 없어서, 억지로 불러도 실행하지 않습니다.
- 시스템 프롬프트는 하위 에이전트용(`src/core/subagent.ts`)에 작업 폴더 이름과 `AGENTS.md`를 붙입니다. 본 대화의 내용은 받지 않으므로 모델이 `task`에 배경을 적어야 합니다(툴 설명에 있음).
- 모델 요청은 본 대화와 같은 길로 가서 로그·실행 기록에 같이 남고, 같은 토큰·세션 헤더·서버 검사를 받습니다. 반복 상한은 `maxIterations`와 20 중 작은 값입니다.
- 패널에는 `explore` 단계 줄이 돌고, 그 아래 "하위 에이전트 · 읽기 src/A.java"처럼 지금 하는 일이 보입니다.
- `disabledTools`·`allowedTools`에 `explore`를 넣어 끄거나 허용합니다.

### 질문 전으로 되돌리기

질문 말풍선에 마우스를 올리면 왼쪽에 되돌리기 버튼이 보입니다. 누르고 한 번 더 확인하면:

1. 그 질문부터 이 창에서 에이전트가 **바로 고친 파일**을 그 질문 직전 내용으로 되돌립니다(저장 전 상태). 그동안 새로 만든 파일은 지웁니다.
2. 그동안 쌓은 **제안**(체크아웃 대기·삭제·이름 바꾸기)은 변경 세트에서 그 전 상태로 돌립니다.
3. 대화에서 그 질문과 뒤를 지웁니다. 다음 질문은 그 앞 대화에 이어지고, 지운 대화는 모델에게 가지 않습니다.
4. 그 질문을 입력창에 다시 넣습니다. 고쳐서 보내면 "질문 고쳐 다시 보내기"가 됩니다.

건드리지 않는 것은 알림에 이유와 함께 나옵니다:

- 에이전트가 고친 뒤 **사람이 또 고친 파일**(내용이 에이전트가 써 둔 것과 다름). 덮어쓰지 않습니다.
- 개발자가 이미 **적용한 제안**(삭제·이름 바꾸기·체크아웃 후 적용). 형상관리 도구나 편집기에서 직접 되돌리세요.
- 다른 창에서 한 질문, VS Code를 다시 열기 전에 한 질문의 수정. 파일 기록은 메모리에만 있어 대화만 되돌립니다.

실행 기록은 지우지 않습니다. 답변 중에는 되돌릴 수 없습니다.

### 체크아웃과 변경 세트

1. 읽기 전용 파일을 고치려 하면 패널에 체크아웃 카드가 뜨고, 같은 내용의 알림도 뜹니다. 루프는 답을 기다립니다.
   모달 대화상자는 쓰지 않습니다. 형상관리 도구가 VS Code 확장이면 모달이 그 화면을 막기 때문입니다.
2. **체크아웃 완료, 계속**: 쓰기 권한을 다시 확인합니다. 아직 읽기 전용이면 남은 파일로 다시 묻습니다.
3. **제안으로만 받기** 또는 시간 초과: 파일은 그대로 두고 diff만 변경 세트에 쌓습니다. 모델은 `{"status": "pending_checkout", "path": "..."}`를 받습니다. 그 파일을 다시 읽으면 제안 내용을 돌려줍니다.
4. 패널 아래 **변경 세트**에서 파일별로 비교·적용·버리기를 합니다. "적용"은 쓰기 권한을 다시 확인하고, 제안을 만든 뒤 파일이 바뀌었으면 충돌로 표시하고 반영하지 않습니다.

**삭제·이름 바꾸기**는 체크아웃과 상관없이 늘 제안으로만 쌓입니다(파일은 그대로). 적용 전에는 그 파일을 고칠 수 없고(`edit_file`이 거절), 처리하지 않은 제안이 있거나 저장하지 않은 파일은 제안도 받지 않습니다. 변경 세트에서 "적용"을 누르면:

- **읽기 전용 파일은 지우거나 옮기지 않습니다.** 형상관리 대상이면 형상관리 도구로 해야 이력이 남기 때문입니다. 형상관리 도구로 지우거나 옮긴 뒤 "적용"을 누르면 목록만 정리합니다.
- 쓰기 가능한 파일은 VS Code의 파일 지우기·이름 바꾸기와 같은 길(`WorkspaceEdit`)로 반영합니다. 지운 파일은 `files.enableTrash`(기본 켬)가 켜져 있으면 휴지통으로 갑니다.
- 삭제 제안 뒤 파일 내용이 바뀌었거나, 옮길 경로에 파일이 생겼으면 충돌로 표시합니다.
- "모두 적용"은 수정 제안만 적용합니다. 삭제·이름 바꾸기는 하나씩 확인하고 누릅니다.

확장은 체크아웃 명령을 실행하지 않고, 읽기 전용 속성도 풀지 않습니다. 저장도 개발자가 합니다.

### 툴 끄기 (`disabledTools`)

모델이 아는 것은 요청마다 보내는 **툴 목록**과 **시스템 프롬프트**뿐입니다. 그래서 툴을 끄면 둘 다에서 그 이름이 사라지게 했습니다.

- 끈 툴은 요청의 툴 목록에 넣지 않습니다. 실행할 수 없는 것은 물론, 모델은 그런 기능이 있는 줄 모르므로 쓰자고 제안하지도 않습니다.
- 툴 사용법은 각 툴 설명에만 있고 내장 하네스에는 없습니다(단위 테스트가 확인). 툴과 함께 빠집니다.
- 다른 툴의 설명·결과도 끈 툴을 가리키지 않습니다. 예: `write_file`을 끄면 `edit_file`·`plan_edits`가 "새 파일은 write_file로 만드세요" 대신 "없는 파일"이라고만 답합니다(통합 테스트가 보낸 요청 전체를 검사).
- `read_file`·`edit_file`·`plan_edits`는 내장 하네스가 전제로 하는 기본 툴입니다. 이것까지 꺼서 읽기 전용으로 쓰려면 원격 설정의 `harness`도 맞춰 주세요.
- 같은 이름의 MCP 툴도 빠지고, `load_skill`을 끄면 스킬 목록도 받지 않습니다.
- 원격 설정의 `harness`가 끈 툴을 언급하면 모델이 그 툴을 찾으므로, 하네스를 쓰는 쪽에서 맞춰 주세요.
- "이 파일은 이제 안 쓰니 지워도 됩니다" 같은 **말로 하는 조언은 막지 않습니다.** 막으려고 "삭제 기능은 없다"를 하네스에 쓰면 오히려 그 기능을 떠올리게 하므로 권하지 않습니다.
- 새 대화부터 적용합니다(대화 중에 툴 목록을 바꾸지 않음).
팀에 배포할 때는 VS Code 기본 설정에 `"files.readonlyFromPermissions": true`를 넣어, 체크아웃하지 않은 파일은 편집기에서도 못 고치게 하세요.

### 채팅 화면

- **@ 파일 첨부**: 입력창에서 `@`를 치거나 클립 버튼을 누르면 파일 고르기 목록이 뜹니다(이름 일치 순, ↑↓·Enter). 고른 파일은 칩으로 붙고, 보내면 그 내용이 `read_file`과 같은 형식으로 질문 앞에 들어갑니다(10개까지, 길면 앞부분만). 워크스페이스 밖·`blockedPaths` 파일은 목록에 나오지 않고 보낼 수도 없습니다.
- **할 일**: 모델이 `todo_write`로 적은 목록이 입력창 위에 진행 상황(n/m)과 함께 보입니다. 다 끝난 목록은 다음 질문 때 치웁니다.
- 지금 보고 있는 파일이 입력창 위에 칩으로 보이고, 질문과 함께 모델에게 갑니다: 경로, 커서 줄(선택했으면 선택한 줄과 글, 50줄까지). "이 파일", "선택한 부분 설명해줘"처럼 물으면 됩니다. 칩의 ×를 누르면 그 질문에서만 뺍니다. 워크스페이스 밖이나 `blockedPaths`에 걸린 파일은 이름도 보내지 않습니다.
- **대화 목록**: 머리줄의 대화 제목을 누르면 지난 대화 목록이 내려옵니다(오늘·어제·지난 7일·이전, 검색). 고르면 그 대화를 그대로 다시 그리고 다음 질문부터 이어서 보냅니다. 휴지통을 누르면 그 줄에서 한 번 더 확인한 뒤 지웁니다(되돌릴 수 없음). 답변 중에 다른 대화를 고르면 멈추고 옮길지 묻습니다. **+**는 새 대화입니다. 대화는 질문이 끝날 때마다 이 PC의 VS Code 저장 폴더에 저장하고, 보관 기준(`sessionKeepCount`·`sessionKeepDays`)을 넘으면 지웁니다. 변경 세트는 대화와 상관없이 남습니다.
- **실행 기록**: 머리줄 아래 **실행 기록** 탭에서 턴마다 모델에 보낸 요청과 받은 응답, 툴 호출과 결과를 순서대로 봅니다(사용자·요청·어시스턴트·도구). 요청을 펼치면 그때 보낸 프롬프트 전체가 나오고, 이전 요청과 같은 메시지는 접혀 있습니다. 대화와 함께 저장하되 같은 내용은 한 번만 남깁니다(`docs/webview-protocol.md`의 "실행 기록").
- **대화 기록**: 기본은 질문마다 지난 대화를 모두 다시 보냅니다(OpenAI 호환 API는 서버가 대화를 기억하지 않음). 그 전에 보낸 대화가 `contextTrimTokens`를 넘으면 지난 턴의 툴 결과(파일 내용·검색 결과)를 짧은 안내로 바꿔 보내고(바로 앞 턴은 그대로, 화면에 알림), 그래도 `newChatSuggestTokens`를 넘으면 새 대화를 권합니다. 입력창 아래 **대화 압축** 스위치를 켜면(다음 질문부터 적용) 턴마다 모델이 답변 끝에 입력 요약·응답 요약을 덧붙이고(화면에는 안 보임), 다음 턴부터는 그 턴을 질문 원문과 요약 한 쌍으로만 보냅니다. 요약은 뒤에 덧붙기만 해서 서버의 앞부분 캐시가 계속 맞습니다. 답변 아래 "기억할 내용"에서 모델이 무엇을 기억하는지 볼 수 있습니다.
- 답변은 마크다운으로 그립니다: 제목, 목록, 표, 코드 블록(언어 표시·복사 버튼), 인용, 링크. 모델이 HTML을 내놓아도 실행하지 않고 글자 그대로 보입니다.
- 코드는 언어별로 색을 칠합니다(자바·SQL·XML·JSP·셸·YAML 등 27개). 언어 표시가 없거나 모르는 확장자면 내용으로 언어를 추정하고 "추정"이라고 표시합니다.
- 파일을 고친 단계 아래에는 **수정 내용(diff)** 카드가 붙습니다: 바뀐 줄과 앞뒤 3줄, 줄 안에서 바뀐 글자 강조, +N −M. 체크아웃 전 제안이면 "제안", 새 파일이면 "새 파일" 표시. 파일 이름을 누르면 그 줄을 열고, **비교**는 VS Code 비교 화면을 엽니다. git은 쓰지 않고 고치기 전·후 글로 직접 계산합니다.
- 답변 속 `src/A.java:12` 같은 인라인 코드는 눌러서 그 줄을 엽니다(워크스페이스 안, 막힌 경로가 아닌 파일만). 파일 이름만 있으면 워크스페이스에서 찾아 하나일 때 엽니다.
- 툴 호출은 "검색 · 읽기 · 수정" 같은 단계 줄로 보이고, 펼치면 입력과 결과가 나옵니다. 5개가 넘으면 앞쪽을 접습니다.
- 응답을 기다리는 동안 무엇을 하는지(설정 확인 중, 모델 응답 기다리는 중) 표시하고, 끝나면 답변 아래에 복사 버튼·걸린 시간·토큰을 붙입니다.
- 빈 화면의 추천 질문, 위로 올려 읽는 중이면 뜨는 "최신 메시지" 버튼, 빈 입력에서 ↑로 보낸 질문 다시 불러오기, Esc로 중단.
- 머리줄에 대화 제목(누르면 대화 목록), 연결 표시와 모델 이름(좁으면 점만, 마우스를 올리면 모델·남은 한도), **연결 확인**과 **새 대화** 버튼이 있습니다. 버튼은 모두 화면 안에 있어 이클립스에서도 같습니다.

화면은 IDE에 의존하지 않게 만들어 이클립스(SWT `Browser`)에서도 같은 파일을 씁니다. 호스트와 주고받는 메시지와 테마 토큰은 [docs/webview-protocol.md](docs/webview-protocol.md)에 있습니다.

### 보안

- 모든 경로를 realpath로 풀어 워크스페이스 밖(`../`, 절대경로, 밖을 가리키는 심볼릭 링크)을 막습니다.
- `blockedPaths`에 걸리는 경로는 읽기·쓰기·검색 결과에서 모두 뺍니다(대소문자 무시).
- 툴 결과 크기, 루프 반복 횟수, LLM 대기 시간에 상한이 있습니다. 429·503은 `Retry-After`만큼 기다렸다가 다시 시도합니다.
- 신뢰하지 않은 워크스페이스(Restricted Mode)에서는 동작하지 않습니다. `AGENTS.md`를 모델 지침으로 읽기 때문입니다.
- 인증은 `src/vsc/auth/`에 따로 있습니다(아래 "인증 바꾸기"). 토큰은 요청마다 받아 LLM API와 같은 출처에만 붙입니다.
- 패널은 인터넷이 막힌 환경(폐쇄망)에서도 똑같이 보입니다. 외부 주소·웹폰트·그림을 쓰지 않고(글꼴은 IDE·OS 글꼴, 아이콘은 코드 안의 SVG), 웹뷰 CSP가 외부 요청을 모두 막습니다. 실행에 필요한 npm 패키지도 없어 vsix 하나로 설치됩니다. `test/offline.test.ts`가 이를 확인합니다.

### 인증 바꾸기

지금은 API 토큰을 `codeAgent.setToken` 명령으로 넣어 VS Code SecretStorage에 둡니다. 인증 방식은 한 곳에 모여 있어, SSO로 바꿀 때 다른 코드를 고치지 않습니다.

```
src/core/auth.ts         TokenSource: get()(요청마다), refresh()(401이면 한 번), name
src/vsc/auth/index.ts    HostTokenSource(+ 로그인 버튼 글, 로그인, 명령 등록), createTokenSource() ← 여기서 고름
src/vsc/auth/apiKey.ts   지금 쓰는 구현: API 토큰
```

- 패널과 에이전트는 `HostTokenSource`만 씁니다. 401 오류의 버튼 글(`signInLabel`)과 안내 문구(`name`)도 구현이 정합니다.
- 토큰은 LLM 요청·원격 설정·스킬·MCP 요청마다 `get()`으로 받습니다. 만료되는 토큰이면 `get()`이 갱신해 돌려주면 됩니다.
- 서버가 401을 주면 `refresh()`가 있을 때 한 번만 갱신하고 다시 보냅니다.

SSO로 바꾸려면 `src/vsc/auth/sso.ts`를 만들고 `createTokenSource`에서 그것을 돌려줍니다. VS Code의 인증 제공자(조직 IdP용 확장 또는 이 확장 안의 `vscode.authentication.registerAuthenticationProvider`)를 쓰는 예:

```ts
export class SsoTokenSource implements HostTokenSource {
  readonly name = '로그인';
  readonly signInLabel = '로그인';
  async get() {
    const s = await vscode.authentication.getSession('my-idp', ['openid'], { silent: true });
    return s?.accessToken;
  }
  async refresh() {
    const s = await vscode.authentication.getSession('my-idp', ['openid'], { forceNewSession: true });
    return !!s;
  }
  async signIn() {
    await vscode.authentication.getSession('my-idp', ['openid'], { createIfNone: true });
  }
  register() {
    return [];
  }
}
```

이클립스는 같은 `TokenSource`를 Equinox Secure Storage나 그쪽 SSO 플러그인으로 채웁니다.

## 구조

```
src/
  core/            vscode에 의존하지 않는 로직 (단위 테스트 대상)
    agent.ts       에이전트 루프
    llm.ts         OpenAI 호환 스트리밍 클라이언트, rate limit 헤더, 429 재시도
    sse.ts         SSE 파서, tool_calls 조각 모으기
    pathGuard.ts   경로 검사 (realpath, 워크스페이스 밖·막힌 경로)
    glob.ts        blockedPaths용 glob 매처
    textEdit.ts    한 곳 바꾸기, 줄 번호
    diff.ts        줄 diff(화면용 수정 내용)
    editorContext.ts  질문에 붙이는 현재 파일 정보
    compress.ts    대화 압축(요약 규칙, 화면에서 요약 숨기기, 턴을 요약 한 쌍으로 바꾸기)
    sessions.ts    대화 목록 저장소(JSON 파일, 보관 기준), 화면 기록, 실행 기록 파일
    runlog.ts      실행 기록(요청·응답·툴, 같은 내용은 한 번만 저장하고 볼 때 다시 만듦)
    skills.ts      스킬 목록·본문 받기, load_skill 툴
    mcp.ts         MCP 클라이언트(무상태 Streamable HTTP), MCP 툴 → 에이전트 툴
    harness.ts     내장 하네스와 시스템 프롬프트 조립(스킬 목록 포함)
    settings.ts    설정 키·기본값, 값 검사, 원격 설정 합치기, 모델 고르기(IDE는 값만 넘김)
    problems.ts    문제 목록(IDE 진단) → 모델에게 줄 글
    todos.ts       할 일 목록 툴(todo_write)
    attachments.ts @ 첨부·현재 파일 정보를 질문 앞에 붙이기
    trim.ts        긴 대화 자동 정리(지난 턴의 툴 결과 줄이기)
    codeNav.ts     코드 탐색 툴 4개의 형식과 CodeNavigator(IDE가 채우는 조회)
    openFile.ts    open_file 툴의 형식과 EditorOpener(IDE가 편집기를 엶)
    subagent.ts    하위 에이전트(explore): 읽기 전용 툴로 새 대화를 돌려 보고만 돌려줌
    checkpoints.ts 질문 전으로 되돌리기용 기록(질문마다 처음 손대기 전 상태)
    auth.ts        TokenSource(인증 방식을 갈아끼우는 자리)
  vsc/             VS Code 연동
    chatView.ts    사이드바 채팅 패널, 세션 관리
    tools.ts       로컬 파일 툴 8개(읽기·찾기·고치기·삭제/이름 바꾸기 제안)
    problems.ts    get_problems(VS Code 진단 읽기)
    codeNav.ts     CodeNavigator의 VS Code 구현(언어 지원 제공자에게 묻기)
    openFile.ts    EditorOpener의 VS Code 구현(showTextDocument)
    auth/          인증 방식: index.ts(고르기), apiKey.ts(API 토큰)
    checkout.ts    체크아웃 요청
    changeSet.ts   변경 세트(수정·삭제·이름 바꾸기 제안과 적용, 질문 전으로 되돌리기), diff용 가상 문서
    editorContext.ts  열린 편집기 읽기(경로 검사 포함)
    config.ts      VS Code 설정(codeAgent.*)을 읽어 core 설정으로 넘김
  extension.ts
media/             패널 화면. IDE 공용 (이클립스도 같은 파일을 씀)
  chat.js          화면 만들기, 호스트 메시지 처리
  markdown.js      답변 마크다운 → DOM
  highlight.js     코드 색, 언어 추정
  chat.css         --ca-* 테마 토큰
docs/
  webview-protocol.md    화면 ↔ 호스트 메시지 규격, 이클립스 연결 방법, 테마 토큰
scripts/
  mock-llm.mjs           시연용 모의 서버(LLM·원격 설정·스킬·MCP, UPSTREAM이면 LLM만 중계)
  run-vscode-tests.mjs   설치된 VS Code로 통합 테스트(test-vscode/suite.ts)·라이브 테스트(live.ts) 실행
  webview-preview.html   패널 화면 미리보기: VS Code 테마 2개 + 이클립스 기본 팔레트 2개 (정적 서버로 열기)
  webview-panel.html     미리보기가 싣는 패널 하나 (가짜 호스트)
```

## 테스트와 패키징

```bash
npm test               # 단위 테스트 (경로 검사, SSE, 스트리밍 클라이언트, 에이전트 루프, 마크다운, diff, 코드 색·언어 추정, 현재 파일 정보, 대화 압축, 대화 목록 저장소, 실행 기록, MCP·스킬, 설정, 문제 목록·할 일·첨부·긴 대화 정리, 코드 탐색·편집기에 열기·하위 에이전트·되돌리기·인증)
npm run test:vscode    # 설치된 VS Code를 띄워 툴·체크아웃·변경 세트 흐름을 각본 서버로 검사 (창이 잠깐 뜸)
npm run test:live      # 실제 LLM 서버로 끝까지 돌려 봄 (환경 변수는 위 "OpenCode Go 모델로 돌려 보기" 참고)
npm run package        # policy-based-code-agent-0.1.0.vsix 생성
```

`test:vscode`는 VS Code를 내려받지 않고 설치된 것을 씁니다. 경로가 다르면 `VSCODE_PATH`에 실행 파일 경로를 넣으세요.

## 아직 없는 것

- SSO 로그인 구현 — 자리(`src/vsc/auth/`)와 갱신 흐름(`refresh`)은 있고, 지금 구현은 API 토큰
- 스킬 목록·MCP 툴 목록 캐시(버전이 같으면 다시 받지 않기, `ttlMs` 따르기), 받지 못했을 때 마지막으로 받은 것 쓰기
- 사용량 표시, 남은 한도가 적을 때 미리 속도 늦추기, 큰 작업 전 확인
- 멀티 루트 워크스페이스(지금은 첫 번째 폴더만)

## 알려진 한계

- `grep`은 디스크 파일을 UTF-8로 읽습니다. EUC-KR(CP949) 파일의 한글은 찾지 못합니다. 편집기에 열린 파일과 `read_file`·`edit_file`은 VS Code 인코딩 설정을 따르므로 괜찮습니다.
- `grep`의 정규식은 확장 호스트에서 돌기 때문에, 역추적이 심한 패턴은 잠시 멈출 수 있습니다.
- 언어 추정은 패턴 점수 방식이라 아주 짧은 조각(한두 줄)은 틀리거나 칠하지 않을 수 있습니다.

## 라이선스

[MIT](LICENSE)
