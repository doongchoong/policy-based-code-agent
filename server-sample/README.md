# 서버 샘플

## 요약

- **확장이 부르는 서버를 가장 작게 세운 본보기입니다.** 게이트웨이 하나(`gateway.py`, 파이썬 표준 라이브러리만)와 LiteLLM으로 돕니다.
- **게이트웨이가 한 출처에서 모두 받습니다.** 확장은 토큰을 `llmUrl`과 같은 출처로만 보내므로, 사용자를 가려야 하는 경로를 한곳에 둡니다.

  | 경로 | 요청 | 하는 일 |
  | --- | --- | --- |
  | `GET /login`, `POST /login` | 포털 | 로그인한 개발자에게 개인 토큰을 발급합니다 |
  | `GET /config` | C1 | 팀의 원격 설정 JSON을 그대로 돌려줍니다 |
  | `GET /v1/models` | L1 | LiteLLM에 묻고, 정책의 모델만 모델 크기를 붙여 돌려줍니다 |
  | `POST /v1/chat/completions` | L2 | 툴 이름을 정책과 맞춰 본 뒤 LiteLLM으로 넘기고 SSE를 흘려보냅니다. 모델의 답에 정책 밖 툴 호출이 있으면 넘기지 않고 끊습니다 |
  | `GET /skills`, `GET /skills/{name}` | S1, S2 | 팀에 허용한 `SKILL.md`만 내려 줍니다 |

- **정책은 JSON 파일입니다.** 관리 페이지 대신 `data/`의 파일을 고칩니다. 게이트웨이는 요청마다 파일을 읽어 바로 따르고, 확장은 새 대화부터 따릅니다.
- **인증은 포털 토큰입니다.** 회사 SSO는 `/login` 앞에만 둡니다. 개발자는 발급받은 토큰을 확장의 API 토큰 칸에 붙여 넣으므로, 확장은 고치지 않습니다.
- **LiteLLM은 모델 쪽만 맡습니다.** 모델 서버 연결, 모델 이름 바꾸기, 사용량 기록을 합니다. 게이트웨이 뒤에 두어 개발자 PC가 직접 닿지 못하게 합니다.
  - MIT 코드만 씁니다. 같이 깔리는 유료 라이선스 패키지는 지우고 돌립니다("LiteLLM 라이선스").
- **운영용이 아닙니다.** 파일 저장소와 프로세스 하나로 도는 본보기입니다. 운영에 쓰기 전에 볼 것은 맨 아래 "샘플이 하지 않는 것"에 있습니다.

```
개발자 PC (VS Code·이클립스의 확장)
   │  Authorization: Bearer <개인 토큰>, 대화 ID 헤더
   ▼
게이트웨이 gateway.py :8080 ─── data/  policy.json, config/*.json, skills/*/SKILL.md
   │  ├─ /login   ← 회사 SSO 프록시가 로그인시키고 사용자 헤더를 붙인다
   │  └─ state/   tokens.json(토큰 해시), audit.jsonl(요청 기록)
   │  Authorization: Bearer <LiteLLM 마스터 키>
   ▼
LiteLLM :4000 (litellm.yaml 또는 litellm-opencode-go.yaml)
   │  모델 서버의 키
   ▼
모델 서버 (직접 띄운 vLLM, OpenCode Go 등 OpenAI 호환)
```

## 파일

| 파일 | 내용 |
| --- | --- |
| `gateway.py` | 게이트웨이. `serve`(기본), `check`, `issue <사용자>`, `revoke <사용자>` 명령 |
| `litellm.yaml` | LiteLLM 설정. 모델 이름 `coder`를 모델 서버(직접 띄운 서버, 모의 모델)에 잇습니다 |
| `litellm-opencode-go.yaml` | LiteLLM 설정. `coder`를 OpenCode Go의 `deepseek-v4.1-flash`에 잇습니다 |
| `data/policy.json` | 팀(원격 설정 파일, 쓸 수 있는 스킬)과 사용자(팀, 이름) |
| `data/config/<팀>.json` | 그 팀에 `/config`로 내려 줄 원격 설정 |
| `data/skills/<이름>/SKILL.md` | 스킬. 머리말의 `description`이 목록에 들어갑니다 |
| `test_gateway.py` | 게이트웨이 시험(가짜 LiteLLM을 띄워 확인) |

## 이 PC에서 띄워 보기

모델 자리에는 OpenCode Go(실제 모델)나 저장소의 모의 서버(각본대로 답하는 가짜 모델)를 둡니다. 명령은 `server-sample` 폴더에서 돌립니다.

1. **LiteLLM을 깝니다.**
   - 가상환경에 넣기를 권합니다.
   - 같이 깔리는 `litellm-enterprise`는 유료 라이선스 패키지라 바로 지웁니다. 샘플은 이 패키지 없이 돕니다(아래 "LiteLLM 라이선스").

   ```bash
   python3 -m venv .venv && .venv/bin/pip install 'litellm[proxy]' && .venv/bin/pip uninstall -y litellm-enterprise
   ```

2. **LiteLLM을 띄웁니다.** 모델 자리를 둘 중 하나로 고릅니다. 마스터 키는 `sk-`로 시작해야 합니다.
   - **OpenCode Go**: Go 키가 필요합니다. 아래는 키를 파일에 둔 경우입니다. Go는 외부 서비스이므로 예제 코드로만 시험합니다.

     ```bash
     MODEL_API_KEY="$(tr -d '\n' < ~/.config/opencode-go/api_key)" LITELLM_MASTER_KEY=sk-sample-master .venv/bin/litellm --config litellm-opencode-go.yaml --host 127.0.0.1 --port 4000
     ```

   - **모의 모델(키 없이)**: 모의 서버를 먼저 띄우고 LiteLLM을 띄웁니다. `POLICY=off`는 모의 서버의 자체 정책 검사를 끕니다. 검사는 게이트웨이가 합니다.

     ```bash
     POLICY=off PORT=4100 node ../scripts/mock-llm.mjs
     ```

     ```bash
     MODEL_API_BASE=http://127.0.0.1:4100/v1 MODEL_API_KEY=sk-mock LITELLM_MASTER_KEY=sk-sample-master .venv/bin/litellm --config litellm.yaml --host 127.0.0.1 --port 4000
     ```

3. **게이트웨이를 띄웁니다.**
   - `DEV_LOGIN=1`은 SSO 없이 사용자를 골라 로그인하는 시험용 화면을 켭니다. 이 PC(127.0.0.1)에서만 켜집니다.
   - `UPSTREAM_SESSION_HEADER=x-opencode-session`은 확장이 보낸 대화 ID를 Go가 원하는 헤더 이름으로 넘깁니다. 모의 모델에서는 없어도 됩니다.

   ```bash
   DEV_LOGIN=1 UPSTREAM_KEY=sk-sample-master UPSTREAM_SESSION_HEADER=x-opencode-session python3 gateway.py
   ```

4. **토큰을 받아 확장에 넣습니다.**
   - 브라우저로 `http://127.0.0.1:8080/login`을 열고 사용자를 골라 **토큰 발급**을 누릅니다.
   - 확장 설정에 주소를 넣습니다.
     - `llmUrl`: `http://127.0.0.1:8080`
     - `configUrl`: `http://127.0.0.1:8080/config`
     - `skillsUrl`: `http://127.0.0.1:8080/skills`
   - 토큰은 **API 토큰 설정**에 붙여 넣습니다.
   - 새 대화에서 질문합니다. `dev-user`와 `partner-user`로 바꿔 보면 팀마다 작업 모드, 툴, 스킬이 다르게 열립니다.

윈도 PowerShell에서는 환경 변수를 `$env:DEV_LOGIN="1"`처럼 먼저 넣고 명령을 돌립니다. 가상환경의 실행 파일은 `.venv\Scripts\litellm.exe`입니다.

## 정책 파일

### policy.json

```json
{
  "teams": {
    "dev": { "config": "config/dev.json", "skills": "*" },
    "partner": { "config": "config/partner.json", "skills": ["java-review"] }
  },
  "users": {
    "dev-user": { "team": "dev", "name": "개발팀 시험 사용자" }
  }
}
```

- **팀**
  - `config`: `/config`로 내려 줄 파일(`data` 폴더 기준)
  - `skills`: `"*"`면 모든 스킬, 목록이면 그 스킬만. 빼면 하나도 주지 않습니다.
- **사용자**: 사용자 ID는 SSO가 알려 주는 값(사번, 계정 이름 등)과 같게 씁니다. 목록에서 빼면 그 사람의 토큰은 바로 막힙니다.
- 고친 뒤에는 `python3 gateway.py check`로 확인합니다.

### config/<팀>.json

- **확장에 그대로 내려 갑니다.** 키는 [서버 규격 6장](../docs/server-spec.md#6-원격-설정-configurl)과 [스키마](../docs/remote-config.schema.json)를 따릅니다. 값 하나라도 틀리면 확장이 대화를 시작하지 않습니다.
- **게이트웨이도 같은 파일로 막습니다.** 그래서 확장이 받은 정책과 프록시가 막는 기준이 어긋나지 않습니다.
  - `allowedTools`(있으면) 밖이거나 `disabledTools` 안인 툴은 403 `policy`
  - `run_task`는 `exec`가 켜져 있을 때만
  - 요청의 툴 목록과 지난 툴 호출 이름을 둘 다 봅니다.
  - `model`이 있으면 요청의 모델을 그 값으로 바꿔 넘깁니다.
- **샘플의 두 팀**

  | 팀 | 작업 모드 | 툴 | 실행 권한 | 스킬 |
  | --- | --- | --- | --- | --- |
  | `dev` | 자동까지 | 삭제·이름 바꾸기 빼고 모두 | `test` 작업(`npm test`) | 모두 |
  | `partner` | '제안만'으로 고정 | 삭제·이름 바꾸기·실행 빼고 모두 | 없음 | `java-review` |

  `partner`는 기본 `blockedPaths`에 `**/config/prod/**`를 더했습니다. `blockedPaths`는 로컬 목록과 합치지 않고 통째로 바꾸므로 기본 목록도 함께 넣었습니다.

### skills/<이름>/SKILL.md

```markdown
---
name: java-review
description: 자바 코드를 고치거나 검토할 때 읽는다. 예외 처리, 로그, 널 검사 규칙이 있다.
---
# 자바 코드 규칙
…
```

- 폴더 이름이 스킬 이름입니다. `^[a-z0-9][a-z0-9-]{0,63}$`에 맞아야 합니다.
- `description`에는 "언제 읽는지"를 씁니다. 모델은 이것만 보고 본문을 읽을지 정합니다.
- 본문은 머리말을 뺀 나머지를 그대로 내려 줍니다.

## 인증: 포털 토큰과 SSO

### 흐름

1. 개발자가 브라우저로 `/login`을 엽니다.
2. 앞에 둔 SSO 프록시가 회사 SSO로 로그인시키고, 사용자 ID를 헤더(`SSO_USER_HEADER`, 예: `X-SSO-User`)에 붙여 넘깁니다.
3. 게이트웨이는 그 사용자를 `policy.json`에서 찾아 토큰을 발급합니다(기본 30일).
4. 개발자는 토큰을 확장의 **API 토큰 설정**에 붙여 넣습니다. 그 뒤 확장의 요청은 이 토큰으로 사용자를 가립니다.

### SSO 붙이기

- **`/login`만 SSO를 거치게 합니다.** `/config`, `/v1`, `/skills`는 확장이 부르는 경로라 브라우저 로그인을 할 수 없습니다. 이 경로들은 토큰으로 가립니다.
- **게이트웨이에는 SSO 프록시를 거쳐서만 닿게 합니다.**
  - 게이트웨이는 `SSO_USER_HEADER` 헤더를 그대로 믿습니다. 개발자 PC가 게이트웨이에 바로 닿으면, 이 헤더를 지어내 남의 토큰을 받을 수 있습니다.
  - SSO 프록시는 바깥에서 들어온 같은 이름의 헤더를 지우고 자기 값만 넣어야 합니다.
- **SSO 제품을 가리지 않습니다.** 로그인한 사용자를 헤더로 넘겨 주는 리버스 프록시나 SSO 에이전트면 됩니다. OIDC를 쓴다면 oauth2-proxy 같은 프록시가 이 일을 합니다.
- 다른 사이트에서 보낸 발급 요청(`Origin`이 다름)은 받지 않습니다. 발급 화면은 캐시하지 않습니다.

### 토큰 규칙

- 한 사람에 토큰 하나입니다. 새로 발급하면 이전 토큰은 바로 막힙니다. VS Code와 이클립스에는 같은 토큰을 넣습니다.
- 파일(`state/tokens.json`)에는 토큰의 SHA-256 해시만 남습니다. 발급 화면을 닫으면 다시 볼 수 없습니다.
- 토큰을 거두는 법은 둘입니다.
  - `python3 gateway.py revoke <사용자>`: 그 사람의 토큰만 거둡니다.
  - `policy.json`에서 사용자를 뺍니다: 토큰과 함께 권한도 없앱니다.

### 이 방식을 고른 이유와 한계

- **확장을 고치지 않습니다.** 지금 확장의 API 토큰 칸을 그대로 씁니다.
- **SSO가 표준(OIDC)이 아니어도 됩니다.** 웹 페이지 하나만 SSO 뒤에 두면 됩니다.
- **한계**
  - 개발자가 토큰을 붙여 넣어야 하고, 만료되면 다시 발급받아야 합니다. 만료된 토큰으로는 원격 설정부터 401로 막혀, 확장이 새 대화를 시작하지 않습니다.
  - 토큰이 새면 만료나 거둘 때까지 쓸 수 있습니다. 만료 기간(`TOKEN_DAYS`)을 짧게 두면 위험이 줄고, 대신 자주 발급받아야 합니다.
- 나중에 확장 안에서 로그인(OIDC)하게 바꾸려면 확장의 인증 자리(저장소 README "인증 바꾸기")에 구현을 넣고, 게이트웨이의 토큰 확인을 IdP 토큰 검증으로 바꿉니다.

## 환경 변수

### 게이트웨이

| 변수 | 기본값 | 뜻 |
| --- | --- | --- |
| `GATEWAY_HOST`, `GATEWAY_PORT` | `127.0.0.1`, `8080` | 받을 주소 |
| `UPSTREAM_URL` | `http://127.0.0.1:4000` | LiteLLM 주소 |
| `UPSTREAM_KEY` | (없음) | LiteLLM 마스터 키. 개발자 PC에는 주지 않습니다 |
| `DATA_DIR`, `STATE_DIR` | `./data`, `./state` | 정책 파일, 토큰·기록 파일을 둘 곳 |
| `SSO_USER_HEADER` | (없음) | SSO 프록시가 사용자 ID를 넣는 헤더. 정하면 이 헤더만 믿습니다 |
| `DEV_LOGIN` | (없음) | `1`이면 사용자를 골라 로그인하는 시험용 화면. 127.0.0.1에서만 켜집니다 |
| `TOKEN_DAYS` | `30` | 토큰을 쓰는 날수 |
| `PUBLIC_URL` | (요청의 Host) | 발급 화면과 오류 안내에 보일 바깥 주소. 예: `https://ai.example.com` |
| `UPSTREAM_SESSION_HEADER` | (원격 설정의 `sessionHeader`) | 대화 ID를 LiteLLM에 넘길 헤더 이름. 모델 서버가 정한 이름이 있을 때 씁니다(OpenCode Go: `x-opencode-session`) |

`SSO_USER_HEADER`와 `DEV_LOGIN`이 둘 다 없으면 `/login`은 토큰을 발급하지 않습니다.

### LiteLLM (`litellm*.yaml`이 읽음)

| 변수 | 뜻 |
| --- | --- |
| `MODEL_API_BASE` | 모델 서버 주소(`/v1`까지). `litellm.yaml`만 읽습니다 |
| `MODEL_API_KEY` | 모델 서버의 키 |
| `LITELLM_MASTER_KEY` | LiteLLM 마스터 키(`sk-`로 시작). 게이트웨이의 `UPSTREAM_KEY`와 같게 둡니다 |

## 모델 서버 바꾸기

- **모델 이름(`coder`)은 그대로 두고 `litellm_params`만 바꿉니다.** 확장과 원격 설정은 `coder`만 압니다.
- **직접 띄운 vLLM**: `litellm.yaml`의 주석 예시처럼 `model: openai/<모델>`, `api_base: http://<서버>/v1`로 둡니다. vLLM은 tool calling을 켜고 띄웁니다(`--enable-auto-tool-choice`, `--tool-call-parser`).
- **OpenCode Go**: `litellm-opencode-go.yaml`을 쓰고, `MODEL_API_KEY`에 Go 키를 넣습니다.
  - **대화 ID 헤더가 꼭 있어야 합니다.** Go는 요청마다 `x-opencode-session` 헤더가 없으면 400을 돌려줍니다.
    - 게이트웨이를 `UPSTREAM_SESSION_HEADER=x-opencode-session`으로 띄웁니다.
    - 그러면 확장이 원격 설정의 `sessionHeader`(샘플은 `x-session-id`)로 보낸 대화 ID를 그 이름으로 바꿔 넘깁니다. 팀 설정은 고치지 않습니다.
    - 팀 설정에 `sessionHeader`가 없으면 확장이 대화 ID를 보내지 않아 Go가 받지 않습니다.
  - LiteLLM의 `forward_client_headers_to_llm_api`가 이 헤더를 Go까지 넘깁니다. 게이트웨이는 대화 ID 헤더 하나만 LiteLLM에 넘기므로, 개발자 PC가 보낸 다른 헤더는 모델 서버에 닿지 않습니다.
  - 모델은 툴을 쓸 수 있고 `no-zdr`가 아닌 것으로 고릅니다. `no-zdr` 모델은 제공자가 프롬프트를 보관할 수 있습니다.
  - 외부 모델 서비스로 보내도 되는 코드인지 먼저 확인하세요.
- 모델 크기는 `model_info.max_input_tokens`에 적습니다. 게이트웨이가 `/v1/models`에 `context_length`로 붙여, 확장이 세션 사용량(%)을 보여 줍니다.

## LiteLLM 라이선스

- **LiteLLM 본체는 MIT입니다.** 라이브러리와 프록시 서버 코드가 여기에 듭니다. 저장소의 `litellm/enterprise/` 폴더만 예외입니다.
- **`litellm[proxy]`로 깔면 `litellm-enterprise` 패키지가 같이 깔립니다.** 이 패키지는 BerriAI의 독점 라이선스입니다.
  - 운영에서 쓰려면 BerriAI 구독이 있어야 합니다. 개발·시험 목적으로는 구독 없이 쓸 수 있습니다.
  - 관리 화면 SSO 같은 유료 기능이 이 패키지에 있습니다.
- **샘플은 이 패키지 없이 돕니다.** 프록시는 패키지가 없으면 유료 기능만 건너뜁니다. 샘플이 쓰는 기능은 모두 MIT 코드에 있습니다.
  - 모델 이름 연결, 모델 크기(`/model/info`), 스트리밍
  - 대화 ID 헤더 넘기기(`forward_client_headers_to_llm_api`), 마스터 키 검사
  - SSO는 게이트웨이의 `/login`에서 하므로 LiteLLM의 SSO는 쓰지 않습니다.
- **지웠는지 확인합니다.** `.venv/bin/pip show litellm-enterprise`가 패키지를 찾지 못하면 됩니다.
- **버전을 올릴 때 다시 봅니다.** LiteLLM 1.114.2에서 확인한 내용입니다.
  - 패키지의 `LICENSE`와 의존 목록이 바뀌었는지 봅니다.
  - 공식 Docker 이미지를 쓰면 이미지 안에 든 패키지도 따로 확인합니다.

## 기록

- **게이트웨이**는 모델 요청마다 `state/audit.jsonl`에 한 줄을 남깁니다.
  - 누가(사용자, 팀), 어느 대화(대화 ID 헤더), 어떤 모델과 툴, 결과 상태, 막은 툴, 토큰 사용량
  - 모델이 부른 툴(`calls`)과, 답에서 막은 툴(`blocked_response`)
  - 요청 본문(코드)은 남기지 않습니다.
- **LiteLLM**은 요청의 `user`(게이트웨이가 넣은 사용자 ID)를 받습니다. LiteLLM에 DB를 붙이면 사용자별 사용량을 LiteLLM 화면에서 봅니다.

## 시험

- 게이트웨이 시험: `python3 -m unittest -v test_gateway.py`
  - 가짜 LiteLLM을 띄워 확인합니다.
  - 인증, 원격 설정, 모델 목록, 정책 차단(요청과 모델의 답), 스킬, 토큰 거두기·만료, 로그인(SSO 헤더, 시험용 화면)을 봅니다.
  - 모델의 답 검사는 가짜 LiteLLM이 질문 글에 따라 정해 둔 툴 호출을 돌려주게 해서 봅니다(`SCRIPTS`).
- 저장소의 `npm test`는 `data/`의 원격 설정이 확장의 검사를 통과하는지 봅니다(`test/serverSample.test.ts`).
- 띄운 서버는 [API 명세 9장](../docs/server-api.md#9-서버-시험하기)의 점검표로 확인합니다. `BASE=http://127.0.0.1:8080`으로 두고, `TOKEN`에는 발급받은 토큰을 넣습니다.
- **실제 VS Code로 끝까지**: 위 순서로 Go까지 띄운 뒤, 저장소 폴더에서 라이브 테스트를 게이트웨이로 돌립니다.
  - 설치된 VS Code가 `sample-workspace` 복사본을 고쳐 봅니다.
  - 원격 설정, 모델 크기, 스킬, 대화 ID, 툴 정책 검사를 모두 거칩니다.
  - 토큰은 `state/`에 두면 커밋에 섞이지 않습니다.

  ```bash
  mkdir -p server-sample/state && python3 server-sample/gateway.py issue dev-user > server-sample/state/live-token.txt
  ```

  ```bash
  CODE_AGENT_SERVER=http://127.0.0.1:8080 CODE_AGENT_MODEL=coder CODE_AGENT_CONFIG_URL=http://127.0.0.1:8080/config CODE_AGENT_SKILLS_URL=http://127.0.0.1:8080/skills CODE_AGENT_TOKEN_FILE=server-sample/state/live-token.txt npm run test:live
  ```

## 샘플이 하지 않는 것

운영에 쓰기 전에 아래를 채우세요.

- **HTTPS**: 앞에 둔 프록시에서 맡깁니다.
- **저장소**: 정책과 토큰이 파일입니다. 게이트웨이를 여러 대로 늘리면 DB로 옮겨야 합니다.
- **MCP 게이트웨이(`/mcp`)**: 없습니다. 확장의 `mcpUrl`은 비워 둡니다.
- **관리 페이지(`/manage/*`)**: 파일 편집으로 대신합니다.
- **사용량 한도**: 넘으면 429와 `Retry-After`로 돌려주는 일은 LiteLLM의 예산·한도 기능이나 게이트웨이에서 더합니다. LiteLLM이 준 429는 게이트웨이가 `Retry-After`와 함께 그대로 넘깁니다.
- **비밀값 거르기, 툴 인자 검사, 기록 보관 기간**: [서버 규격 7장](../docs/server-spec.md#7-llm-프록시가-막는-법)의 "하면 좋은 것"을 보세요.
