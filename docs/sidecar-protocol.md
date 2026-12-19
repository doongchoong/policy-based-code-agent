# 사이드카 규격 (이클립스 ↔ 에이전트 코어)

이클립스에서는 채팅 호스트를 Node 프로세스(사이드카)로 따로 띄웁니다. VS Code 확장과 **같은 코드**(`src/host`, `src/core`)가 돌기 때문에 정책 검사·툴·변경 세트·대화 저장이 두 IDE에서 똑같이 동작합니다.

- 이클립스 플러그인이 `node node/sidecar/main.js`로 띄우고, stdin·stdout으로 JSON-RPC 2.0 메시지를 주고받습니다.
- 사이드카는 화면이 무엇을 할지 정하고, IDE에만 있는 일(문서 고치기, 비교 화면 열기, 토큰 읽기 등)은 이클립스에 요청합니다.
- 이클립스는 화면(SWT `Browser`)과 사이드카 사이에서 메시지를 나르고, 사이드카의 요청에 답합니다.

```
채팅 화면(media/*.js) ──화면 메시지──▶ 이클립스 플러그인 ──panel/message──▶ 사이드카(src/host)
                    ◀─────────────────               ◀────panel/post─────
                                                     ◀──doc/*, workbench/* 요청──
                                                     ───editor/changed 등 알림──▶
```

다른 IDE를 붙일 때도 이 규격만 따르면 됩니다. 화면 메시지의 모양은 [webview-protocol.md](webview-protocol.md)에 있습니다.

## 1. 주고받는 방법

메시지 하나를 JSON 한 줄로 씁니다(UTF-8, 끝에 `\n`).

- JSON은 글 안의 줄바꿈을 `\n`으로 쓰므로 메시지 하나가 여러 줄로 나뉘지 않습니다.
- 양쪽 모두 요청(`id` 있음)과 알림(`id` 없음)을 보냅니다. 요청에는 반드시 응답(`result` 또는 `error`)이 돌아옵니다.
- 사이드카는 **stdout에 프로토콜만** 씁니다. 사이드카 안의 `console.log`는 stderr로 돌리고, 기록은 `log` 알림으로 보냅니다.
- 받은 순서대로 처리합니다. `initialize` 요청 바로 뒤에 보낸 알림도 `initialize`가 끝난 뒤에 처리됩니다.
- 위치(`start`, `end`)는 글의 UTF-16 위치입니다(자바 `String`, JS 문자열과 같음).
- 경로(`abs`)는 절대 경로입니다. 작업 폴더 밖이나 막힌 경로를 거르는 일은 사이드카(`core/pathGuard`)가 합니다.

```json
{"jsonrpc":"2.0","id":7,"method":"doc/read","params":{"abs":"/work/app/src/Main.java"}}
{"jsonrpc":"2.0","id":7,"result":{"text":"public class Main {}\n"}}
{"jsonrpc":"2.0","method":"panel/post","params":{"message":{"type":"busy","busy":false}}}
```

## 2. 시작과 끝

1. 이클립스가 사이드카를 띄우고 `initialize`를 보냅니다.
2. 사이드카가 채팅 호스트를 만들고 `{protocol, node}`로 답합니다.
3. 이클립스가 화면 메시지를 `panel/message`로 넘깁니다. 화면이 보낸 첫 메시지 `ready`를 받으면 사이드카가 지금 상태를 모두 그립니다.
4. 이클립스를 닫을 때 `shutdown`을 보냅니다. 답이 없으면 프로세스를 끝냅니다. stdin이 닫히면 사이드카도 스스로 끝납니다.

### `initialize` (이클립스 → 사이드카, 요청)

| 키 | 뜻 |
| --- | --- |
| `ide` | IDE 이름과 버전. User-Agent에 붙습니다(예: `Eclipse Platform 4.42`). |
| `version` | 플러그인 버전 |
| `folder` | 작업 폴더 `{name, root}`. 없으면 `null` |
| `storageDir` | 대화를 저장할 폴더(이클립스는 플러그인 상태 폴더). 없으면 저장하지 않습니다. |
| `settings` | 설정 값(§5). 값이 있는 키만 넣습니다. |
| `auth` | 인증 방식의 화면 이름 `{name, signInLabel}`. 오류 카드의 버튼 글에 씁니다. |
| `network` | 연결 확인 결과 끝에 붙일 IDE 네트워크 정보(글 목록) |

답: `{"protocol": 1, "node": "v22.11.0"}`. `protocol`이 다르면 플러그인과 사이드카가 맞지 않는 것입니다.

### `shutdown` (이클립스 → 사이드카, 요청)

호스트를 정리하고 답한 뒤 프로세스를 끝냅니다.

## 3. 화면 메시지 나르기

| 메시지 | 방향 | 하는 일 |
| --- | --- | --- |
| `panel/message` | 이클립스 → 사이드카, 알림 | 화면이 보낸 메시지 `{message}`를 그대로 넘깁니다. |
| `panel/post` | 사이드카 → 이클립스, 알림 | 화면에 넣을 메시지 `{message}`. 이클립스는 화면이 `ready`를 보내기 전에 온 것을 모아 두었다가 넣습니다. |
| `panel/reset` | 이클립스 → 사이드카, 알림 | 화면을 새로 만들었습니다(뷰를 닫았다 열기). 사이드카는 새 화면의 `ready`를 기다립니다. |
| `host/newChat` | 이클립스 → 사이드카, 요청 | 새 대화(뷰 도구 막대 버튼) |
| `host/attachFromEditor` | 이클립스 → 사이드카, 요청 | 편집기에서 고른 줄을 입력창에 첨부(오른쪽 클릭 메뉴, 단축키) |

화면 테마(`theme` 메시지)는 이클립스가 직접 화면에 보냅니다. 뷰 배경의 밝기로 정하므로 사이드카는 테마를 모릅니다.

뷰를 닫아도 사이드카와 대화는 남습니다. 다시 열면 `panel/reset` 뒤에 새 화면이 `ready`를 보내고, 사이드카가 대화를 다시 그립니다.

## 4. 사이드카가 이클립스에 묻는 일

사이드카는 이클립스에 요청을 보내고 답을 기다립니다. 실패하면 이클립스는 `error`로 답하고, 사이드카는 그 문구를 오류로 보여 줍니다.

### 문서 (`doc/*`)

문서는 편집기와 같은 버퍼를 씁니다. 그래서 편집기에 열린 파일은 저장하지 않은 내용까지 그대로 읽고 고칩니다.

| 요청 | params | 답 | 하는 일 |
| --- | --- | --- | --- |
| `doc/read` | `abs` | `{text}` | 편집기 내용, 없으면 디스크 내용(파일 인코딩대로). 파일이 없으면 오류 |
| `doc/openText` | `abs` | `{text}` 또는 `{text: null}` | 열려 있는 문서만 읽습니다. 없으면 사이드카가 디스크에서 직접 읽습니다(grep). |
| `doc/replace` | `abs, start, end, text` | `{ok}` | `[start, end)`를 바꿉니다. 저장하지 않습니다. 범위가 틀리면 `ok: false` |
| `doc/create` | `abs, text` | `{ok}` | 빈 파일을 만들고 내용은 저장하지 않은 채 둡니다. 이미 있으면 `ok: false` |
| `doc/save` | `abs` | `{ok}` | 저장합니다. |
| `doc/delete` | `abs` | `{ok}` | 지웁니다. 워크스페이스 파일은 로컬 기록에 남아 되살릴 수 있습니다. 없으면 `ok: true` |
| `doc/rename` | `from, to` | `{ok}` | 옮깁니다. 대상이 있거나 원본에 저장하지 않은 변경이 있으면 `ok: false` |

에이전트가 고치고 저장하지 않은 파일은 편집기가 열려 있지 않아도 사라지지 않습니다. 이클립스가 버퍼를 붙잡아 두고, 이클립스를 닫을 때 저장할지 묻습니다(편집기에 열린 파일은 이클립스가 평소처럼 따로 묻으므로 뺍니다).

### 화면·알림 (`workbench/*`)

| 메시지 | 종류 | params | 하는 일 |
| --- | --- | --- | --- |
| `workbench/showDiff` | 요청 | `left, right, title` | 비교 화면(Compare)을 엽니다. 양쪽은 `{file}` 또는 `{change, kind, text}`(§4.1) |
| `workbench/open` | 요청 | `target, line?, preview, preserveFocus?` | 편집기로 엽니다. `line`(1부터)으로 커서를 옮깁니다. 변경 세트의 글은 읽기 전용으로 엽니다. |
| `workbench/ask` | 요청 | `message, buttons` | 버튼 중 하나를 고르게 합니다. 답 `{choice}`(닫으면 `null`) |
| `workbench/copy` | 요청 | `text` | 클립보드에 넣습니다. |
| `workbench/openExternal` | 요청 | `url` | 바깥 브라우저로 엽니다. http(s)만 엽니다. |
| `workbench/openSettings` | 요청 | `query` | 설정 화면을 엽니다. `codeAgent.<키>`면 그 칸으로 갑니다. |
| `workbench/focusPanel` | 요청 | | 채팅 뷰를 앞으로 가져옵니다. |
| `workbench/message` | 알림 | `level, message` | 잠깐 떴다 사라지는 알림(`info`, `warn`) |
| `workbench/progress` | 알림 | `id, title` | 취소할 수 있는 진행 표시를 띄웁니다(체크아웃 기다리기). |
| `workbench/progressDone` | 알림 | `id` | 진행 표시를 닫습니다. |
| `workbench/progressCanceled` | 이클립스 → 사이드카, 알림 | `id` | 사용자가 진행 표시를 취소했습니다. |

#### 4.1 변경 세트의 글

비교 화면의 한쪽이 디스크 파일이 아니라 에이전트가 기억한 글(원본·제안)이면 `{change: "src/a.ts", kind: "original" | "proposed", text: "…"}`로 보냅니다. 글을 함께 보내므로 이클립스가 다시 물을 필요가 없습니다.

### 설정·토큰·문제 목록

| 요청 | params | 답 | 하는 일 |
| --- | --- | --- | --- |
| `settings/update` | `key, value` | | 사용자 설정을 바꿉니다(화면의 작업 모드·대화 압축 버튼). |
| `token/get` | | `{token}` 또는 `{token: null}` | 저장한 API 토큰. 없으면 토큰 없이 보냅니다(인증 없는 서버). |
| `token/signIn` | | | 토큰을 묻고 저장합니다(오류 카드의 "API 토큰 설정" 버튼). |
| `problems/list` | | `{problems}` | 문제 목록 `[{abs, line, column, severity, message, source?, code?}]`. `severity`는 `error`, `warning`, `info` |
| `problems/settle` | | | 고친 직후 문제 목록이 갱신될 때까지 잠깐(최대 3초) 기다립니다. |

토큰은 사이드카가 LLM API와 같은 출처인 주소에만 보냅니다. 이클립스는 토큰을 보안 저장소(Secure Storage)에 암호화해 둡니다.

이클립스의 문제 목록은 저장하고 빌드한 뒤의 마커입니다. 저장하지 않은 편집기 내용의 오류는 아직 들어가지 않습니다.

### 기록

`log` 알림 `{level, text}`(`info`, `warn`, `error`). 이클립스는 오류 로그(Error Log)에 남깁니다. 토큰 값은 남기지 않습니다.

## 5. 이클립스가 사이드카에 알리는 일

사이드카는 설정·현재 편집기·저장 상태를 바로 답해야 할 때가 있어(동기 호출), 이클립스가 바뀔 때마다 알려 준 값을 들고 있습니다.

| 알림 | params | 언제 |
| --- | --- | --- |
| `settings/changed` | `settings` | 설정이 바뀌면 전체 값을 다시 보냅니다. |
| `editor/changed` | `editor, openFiles` | 보고 있는 편집기·커서·선택이 바뀌면(100ms 묶음) |
| `folder/changed` | `folder` | 작업 폴더가 바뀌면 |
| `doc/state` | `abs, dirty, saved` | 파일의 저장 상태가 바뀌면. 저장했으면 `saved: true`, 되돌렸거나 닫았으면 `false` |

### 설정 값

- 키는 VS Code 설정과 같습니다(`codeAgent.` 없이). 목록은 `node/settings.json`에 있고, `scripts/eclipse-node.mjs`가 package.json에서 만듭니다.
- 값은 글로 보내도 됩니다. 사이드카가 기본값의 종류에 맞춰 바꿉니다: 숫자, `true`·`false`, 목록은 한 줄에 하나씩.
- 값이 없는 키는 빼고 보냅니다. 사이드카가 core 기본값을 씁니다.
- 원격 설정(`configUrl`)이 준 값이 로컬 값보다 앞섭니다. 이 판단은 사이드카(core)가 합니다.

### 편집기 정보 (`editor`)

보고 있는 파일 편집기. 채팅 뷰에 포커스가 가도 마지막 파일 편집기를 보냅니다. 없으면 `null`.

| 키 | 뜻 |
| --- | --- |
| `abs` | 파일 경로 |
| `languageId` | VS Code 언어 ID(`java`, `typescript` …) |
| `line` | 커서 줄(1부터) |
| `dirty` | 저장하지 않은 변경이 있는지 |
| `selection` | 고른 영역 `{start, end, text}`(줄, 1부터, 끝 포함). 없으면 뺍니다. |
| `selections` | 고른 영역 모두의 줄 범위 `[{start, end}]` |

줄 전체를 고르면 끝이 다음 줄 첫 칸에 걸리는데, 그 줄은 넣지 않습니다(VS Code와 같음).

### 작업 폴더 (`folder`)

이클립스에는 폴더 하나가 아니라 프로젝트가 여럿 있습니다. 작업 폴더는 이렇게 정합니다.

1. 보고 있는 편집기 파일의 프로젝트
2. 없으면 탐색기에서 고른 프로젝트
3. 없으면 열린 첫 프로젝트(이름 순)

대화는 시작할 때의 폴더를 끝까지 씁니다. 다른 프로젝트 파일을 보면 다음 대화부터 그 프로젝트가 작업 폴더가 됩니다.

## 6. 아직 하지 않은 것

- **코드 탐색**: 정의로 가기·참조 찾기 툴을 주지 않습니다(이클립스 JDT 연결 전).
- **프록시**: 사이드카는 이클립스 네트워크 설정을 쓰지 않고 바로 연결합니다.
- **문제 목록**: 저장하지 않은 편집기 내용의 오류는 들어가지 않습니다(§4).
