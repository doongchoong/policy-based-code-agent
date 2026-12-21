# 채팅 화면 메시지 규격 (VS Code · 이클립스 공용)

채팅 화면은 IDE에 의존하지 않는 웹 페이지입니다. VS Code는 웹뷰에, 이클립스는 SWT `Browser`에 같은 파일을 싣고, 호스트와는 JSON 메시지만 주고받습니다.

- **호스트도 한 벌입니다.** 이 문서의 메시지를 처리하는 코드는 `src/host`에 있고 두 IDE가 함께 씁니다.
  - VS Code는 확장 안에서 바로 돌립니다.
  - 이클립스는 같은 코드를 Node 프로세스(사이드카)로 띄우고, 화면 메시지를 그대로 넘깁니다. 사이드카는 파일·편집기 일을 이클립스에 되묻습니다([사이드카 규격](sidecar-protocol.md)).
- 아래 "이클립스:"로 시작하는 항목은 그 기능에서 이클립스가 맡는 부분(사이드카 요청을 어떤 API로 처리하는지)입니다.

```
media/chat.css      색·글꼴은 --ca-* 토큰으로만 씀
media/markdown.js   모델 답변 마크다운 → DOM (HTML 문자열을 끼워 넣지 않음)
media/highlight.js  코드 색 칠하기, 언어 추정
media/panel-kit.js  공용 조각: 호스트 연결, 아이콘·답변 머리 그림, DOM 도우미
media/diff-view.js  수정 내용(diff) 카드
media/run-log.js    실행 기록 탭
media/chat.js       화면 전체를 #app 안에 만들고, 메시지를 처리(위 조각들을 만들어 씀)
```

`chat.js`를 뺀 스크립트는 실리기만 해서는 아무 일도 하지 않고 전역 이름 하나(`CodeAgentMarkdown`, `CodeAgentHighlight`, `CodeAgentPanelKit`, `CodeAgentDiffView`, `CodeAgentRunLog`)만 남깁니다. `chat.js`가 그것들을 만들어 씁니다.

호스트가 주는 HTML은 껍데기뿐입니다.

```html
<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src <자원 출처>; script-src <자원 출처>;">
<link rel="stylesheet" href="chat.css">
</head>
<body>
<div id="app"></div>
<script src="markdown.js"></script>
<script src="highlight.js"></script>
<script src="panel-kit.js"></script>
<script src="diff-view.js"></script>
<script src="run-log.js"></script>
<script src="chat.js"></script>
</body>
</html>
```

스크립트는 위 순서대로 싣습니다(`chat.js`가 마지막). `highlight.js`가 없으면 코드를 칠하지 않을 뿐 나머지는 그대로 동작합니다. 인라인 `<script>`와 `style` 속성은 쓰지 않으므로 CSP에 `unsafe-inline`이 필요 없습니다.

## 호스트 연결

`chat.js`가 실행될 때(`panel-kit.js`의 `create()`) 호스트를 찾습니다.

| 호스트 | 화면 → 호스트 | 호스트 → 화면 |
| --- | --- | --- |
| VS Code | `acquireVsCodeApi().postMessage(msg)` | `webview.postMessage(msg)` → `window` `message` 이벤트 |
| 이클립스 | 전역 함수 `codeAgentHostPost(json문자열)` (`BrowserFunction`) | `browser.execute("codeAgent.receive(" + json + ")")` |
| 그 밖 | 콘솔에 찍음 | `codeAgent.receive(msg)` |

`codeAgent.receive`는 어느 호스트에서나 쓸 수 있습니다. 메시지 하나를 처리하다 오류가 나도 콘솔에 찍고 넘어갑니다. `codeAgent.version`은 규격 버전(지금 `1`)입니다.

### 이클립스 예시

실제 코드는 `eclipse/io.github.doongchoong.codeagent`(`ChatView`, `PanelBridge`, `Sidecar`)에 있습니다. 화면에서 받은 메시지는 사이드카에 `panel/message`로 넘기고, 사이드카가 보낸 `panel/post`를 화면으로 보냅니다. 화면 쪽만 줄이면 이렇습니다.

```java
// Windows만 Edge(WebView2). 맥은 WebKit, 리눅스는 WebKitGTK가 기본이다.
Browser browser = new Browser(parent, "win32".equals(SWT.getPlatform()) ? SWT.EDGE : SWT.NONE);

// 화면 → 호스트. 페이지를 열기 전에 만든다.
new BrowserFunction(browser, "codeAgentHostPost") {
  @Override
  public Object function(Object[] args) {
    String json = (String) args[0];
    // 콜백 안에서 browser.execute를 부르지 않도록 한 박자 늦춰 처리한다. 오래 걸리는 일은 Job으로.
    display.asyncExec(() -> sidecar.fromPanel(json));
    return null;
  }
};

// media/ 폴더를 통째로 파일로 풀어 연다. 파일 하나만 풀면 옆의 스크립트가 따라오지 않는다.
// toFileURL은 공백을 인코딩하지 않으므로 File을 거쳐 URI로 만든다.
File media = new File(FileLocator.toFileURL(bundle.getEntry("media/")).getPath());
browser.setUrl(new File(media, "eclipse.html").toURI().toString());

// 호스트 → 화면. 다른 스레드에서 보낼 때는 asyncExec로.
void post(String json) {
  String safe = json.replace("\u2028", "\\u2028").replace("\u2029", "\\u2029");
  display.asyncExec(() -> {
    if (!browser.isDisposed()) browser.execute("codeAgent.receive(" + safe + ")");
  });
}
```

- **껍데기 파일**: `npm run eclipse:prepare`가 `media/`의 화면 파일과 함께 `eclipse.html`을 플러그인 안에 만듭니다. 스크립트 순서는 VS Code 웹뷰와 같고, CSP의 자원 출처는 `file:`입니다(`default-src 'none'; style-src file:; script-src file:;`).
- **`ready` 전에는 보내지 않습니다.** 화면이 준비되면 `{type:'ready'}`를 보내니, 그 전에 보낸 메시지는 버려질 수 있습니다. `PanelBridge`처럼 모아 두었다가 `ready`를 받은 뒤 보냅니다. 상태(변경 세트, 연결 정보, 진행 중 여부)도 `ready`를 받은 뒤에 보냅니다.
- **`BrowserFunction`은 페이지를 열기 전에 만듭니다.** 늦게 붙어도 보낼 때마다 찾으므로 동작하지만, 화면 모양을 정할 때 이클립스 호스트로 알아보려면 먼저 있어야 합니다.

엔진 요구 사항: `color-mix()`, 유니코드 정규식 등 최신 기능을 씁니다. Chromium 111 / Safari 16.2 수준 이상이 필요합니다. Windows의 SWT 기본 엔진(IE11)에서는 동작하지 않으므로 `SWT.EDGE`를 씁니다. 폐쇄망에서는 WebView2 런타임을 오프라인 설치 파일로 미리 깔아 둡니다(Windows 11은 기본으로 들어 있음). 패널 자체는 밖에서 받는 것이 없습니다(폰트·아이콘 포함).

## 화면 → 호스트

| type | 필드 | 호스트가 할 일 |
| --- | --- | --- |
| `ready` | | 현재 상태를 다시 보냄(`session`, `changes`, `status`, `busy`, `compression`, `agent`, `editMode`, `profiles`, `contextUsage`(있으면), `context`). 지금 대화에 기록이 있으면 `sessionOpened`(`past: false`)로 다시 그리게 함(웹뷰를 새로 만든 경우) |
| `send` | `text`, `context?: boolean`, `attachments?: (string \| {path, from, to})[]` | 질문 처리 시작. `context`가 `false`가 아니면 지금 보고 있는 파일을 질문에 붙임(아래 "현재 파일"). `attachments`는 @로 붙인 파일: 경로 글은 파일 전체, `{path, from, to}`는 그 줄만(아래 "파일 첨부"). **경로 검사는 호스트가 반드시 함** |
| `fileSearch` | `query`, `id` | @ 고르기 목록. 호스트는 경로에 `query`가 들어간 파일을 찾아 `fileResults`로 보냄(빈 `query`면 열린 탭의 파일) |
| `stop` | | 진행 중인 요청 중단 |
| `newChat` | | 머리줄 +, 권유 카드의 버튼. 답변 중이면 멈추고 그 질문을 저장한 뒤 `cleared`, `session` 보냄. VS Code 명령 팔레트의 "새 대화"도 같은 일을 함 |
| `listSessions` | | 머리줄 제목을 눌러 목록을 열 때. `sessionList` 보냄(보낼 때 보관 기준을 넘은 대화를 지움) |
| `openSession` | `id` | 목록에서 고른 대화 열기. 답변 중이면 멈추고 끝나기를 기다린 뒤 `cleared`, `session`, `sessionOpened`(`past: true`). 없으면 `notice`. **ID 글자 검사(파일 이름이 되므로)는 호스트가 반드시 함** |
| `rewind` | `turn` | 말풍선의 "이 질문 전으로 되돌리기"(화면이 한 번 더 확인). 그 질문부터 파일·대화를 되돌리고 `cleared`, `session`, `sessionOpened`(남은 기록), `notice`(결과), `restoreInput`을 보냄. 답변 중이면 `notice`만. **`turn`이 0 이상 정수인지 호스트가 검사** |
| `deleteSession` | `id` | 대화 삭제(되돌릴 수 없음, 화면이 줄 안에서 한 번 더 확인). 지금 대화면 멈추고 새 대화로 바꿈. 끝나면 `sessionList` |
| `diagnose` | | 연결 확인 후 `diag` 보냄 |
| `checkout` | `id`, `answer: 'continue' \| 'suggest'` | 체크아웃 카드 응답 |
| `runConfirm` | `id`, `answer: 'run' \| 'skip'` | 실행 확인 카드 응답. 이미 끝난 요청(시간 초과·멈춤)의 `id`면 무시 |
| `open` | `rel` | 변경 세트 파일 열기. 지운 파일은 지우기 전 내용(읽기 전용), 옮긴 파일은 새 경로를 엶 |
| `diff` | `rel` | 변경 세트 비교 열기. 변경 세트에 없으면 `notice`로 알림 |
| `apply` / `discard` | `rel` | 변경 세트 적용 / 버리기 |
| `applyAll` | | 체크아웃 대기 중인 수정 제안 모두 적용(삭제·이름 바꾸기 제안은 빼고, 하나씩 `apply`) |
| `openFile` | `path`, `line?` | 답변 속 파일 참조 열기. **경로 검사(워크스페이스 안, 막힌 경로 아님)는 호스트가 반드시 함** |
| `openLink` | `url` | 외부 브라우저로 열기. **http/https/mailto만 허용하도록 호스트가 다시 검사** |
| `copy` | `text` | 클립보드에 넣기 |
| `setToken` / `openSettings` | `query?`(openSettings) | 오류 카드의 버튼. `setToken`은 인증 방식의 로그인(지금은 API 토큰 넣기). `query`가 `codeAgent.xxx`면 그 설정을 엶 |
| `setCompression` | `on: boolean` | 머리줄 더 보기(⋯) 메뉴의 "대화 압축" 스위치·권유 카드 버튼. 호스트는 설정에 저장하고 `compression`을 다시 보냄 |
| `setEditMode` | `mode: 'suggest' \| 'review' \| 'auto'` | 입력창 아래 작업 모드 목록에서 고름. 호스트는 설정에 저장하고 `editMode`를 다시 보냄(정책이 막은 모드면 정책을 따른 모드로) |
| `setProfile` | `name: string` | 탭 줄의 업무 프로필 목록에서 고름. `''`는 프로필 없음. 호스트는 워크스페이스마다 기억하고(대화 저장 폴더의 `profile.json`), 질문한 대화에서 다른 프로필을 골랐으면 새 대화를 열고(`cleared` 등, 대화를 바꿀 때와 같음), 아니면 `profiles`를 다시 보냄. 목록에 없는 이름은 무시, 답변 중이면 바꾸지 않고 `profiles`만 다시 보냄 |
| `runLog` | | "실행 기록" 탭을 열었음. 호스트는 지금 대화의 `runLog`를 보내고, 탭이 열린 동안 새 기록을 `runEvent`로 바로 보냄 |
| `runLogClose` | | "채팅" 탭으로 돌아옴. `runEvent`를 그만 보냄 |
| `runLogRequest` | `id`, `n` | 실행 기록에서 요청 #n을 펼침. 호스트는 그 요청에 실제로 보낸 프롬프트를 `runLogRequest`로 보냄 |

## 호스트 → 화면

| type | 필드 | 화면 |
| --- | --- | --- |
| `init` | `suggestions?: string[]`, `title?`, `text?`, `placeholder?`, `newChatButton?: boolean` | 빈 화면 문구·추천 질문·새 대화 버튼 바꾸기 |
| `theme` | `theme?: 'light' \| 'dark'`, `vars?: {'--ca-…': 값}` | 기본 팔레트 고르기, 토큰 덮어쓰기 |
| `busy` | `busy` | 보내기 ↔ 중단 버튼, 끝나면 응답 아래에 복사·시간·토큰 |
| `session` | `id`, `title` | 머리줄 대화 제목(빈 값이면 "새 대화"). 이 메시지를 받아야 제목 버튼(대화 목록)이 나타남 |
| `sessionList` | `items: {id, title, updatedAt, turns}[]`, `current`, `enabled`, `keep?: {maxCount, maxDays}` | 대화 목록(최근 순, 오늘·어제·지난 7일·이전으로 묶음). `enabled`가 `false`면 저장이 꺼졌다고 알림 |
| `sessionOpened` | `id`, `title`, `transcript: 메시지[]`, `past` | 화면을 비우고 `transcript`의 메시지를 차례로 다시 처리해 그대로 그림. `past`면 답하지 않은 체크아웃·실행 확인 카드를 끝난 것으로 표시 |
| `turnEnd` | `ms` | 응답 마무리(복사·걸린 시간·토큰). 다시 그릴 때도 걸린 시간이 그대로 나오도록 호스트가 잰 값 |
| `user` | `text`, `turn?`, `context?: {path, line, endLine?, selected}`, `attachments?: (string \| {path, from, to})[]` | 사용자 말풍선, 새 응답 묶음 시작. `context`·`attachments`가 있으면 말풍선 아래에 함께 보낸 파일(누르면 열기). `turn`(대화 기록에서 몇 번째 질문인지, 0부터)이 있으면 마우스를 올릴 때 되돌리기 버튼 |
| `restoreInput` | `text` | 입력창에 글을 넣고 포커스(되돌린 질문을 고쳐 다시 보내게) |
| `fileResults` | `id`, `query`, `items: {path}[]` | @ 고르기 목록. 화면이 마지막으로 보낸 `fileSearch`의 `id`와 같을 때만 그림 |
| `attach` | `items: (string \| {path, from, to})[]` | 편집기에서 붙인 첨부를 입력창 위 칩으로 더함(같은 것은 한 번, 10개까지). 입력창으로 포커스. 대화 기록에 남지 않음(아래 "파일 첨부") |
| `todos` | `items: {text, status: 'pending' \| 'in_progress' \| 'done'}[]` | 입력창 위 "할 일" 카드(진행 n/m, 접기). 빈 목록이면 숨김. 다 끝난 목록은 다음 질문 때 치움 |
| `context` | `file: {path, line, endLine?, selected} \| null` | 입력창 위 "현재 파일" 칩. `null`이면 숨김. 선택한 글은 보내지 않음 |
| `phase` | `text`, `subTool?`, `subArgs?` | 입력 중 표시(`…` 세 점과 문구). 빈 문자열이면 숨김. `○○ 실행 중…`은 단계 줄이 대신 보여 줌. `subTool`이 있으면 하위 에이전트가 쓰는 툴이라 "하위 에이전트 · 읽기 a.java"처럼 보임 |
| `assistantStart` | | (글은 첫 `delta`에서 만듦) |
| `delta` | `text` | 글 이어 붙이기. 프레임마다 마크다운으로 다시 그림 |
| `assistantEnd` | `usage?: {total_tokens}` | 글 마무리, 토큰 합산 |
| `toolStart` | `id`, `name`, `args`(JSON 문자열) | 단계 줄 추가(도는 표시) |
| `toolEnd` | `id`, `result`, `isError`, `diff?` | 단계 줄 ✓ / ✗, 펼치면 입력·결과. `diff`가 있으면 단계 줄에 +N −M, 아래에 수정 내용 카드. `diff.deleted`면 지워질 내용과 "삭제 제안" 표시 |
| `checkout` | `id`, `paths`, `retry`, `watching?` | 체크아웃 카드. `watching`이면(자동 모드) 체크아웃을 알아채고 스스로 이어 간다고 안내 |
| `runConfirm` | `id`, `title`, `command`, `cwd?`, `reason`, `save?: string[]` | 실행 확인 카드(아래 "실행 권한"). `title`은 "작업 test"·"명령"·MCP 툴 이름, `command`는 돌릴 명령(MCP 툴이면 인자 JSON), `reason`은 묻는 까닭. 버튼은 실행·건너뛰기. `save`가 있으면 모델이 고치고 저장하지 않은 파일 목록을 보이고(누르면 `diff`), 버튼은 저장하고 실행·건너뛰기 |
| `runConfirmResolved` | `id`, `answer: 'run' \| 'skip' \| 'timeout'` | 실행 확인 카드의 버튼을 결과 줄로 바꿈. `timeout`은 답이 없어 돌리지 않은 경우. 개발자가 답변을 멈추면 `skip` |
| `checkoutResolved` | `id`, `answer: 'continue' \| 'suggest' \| 'timeout' \| 'detected'` | 카드 버튼을 결과 줄로 바꿈. `detected`는 자동 모드가 체크아웃을 알아채고 이어 간 경우(기다리는 중에 자동으로 바꾼 경우도). 기다리는 중에 '제안만'으로 바꾸면 `suggest` |
| `notice` | `text` | 회색 알림 줄 |
| `error` | `text`, `action?: 'setToken' \| 'openSettings' \| 'newChat'`, `label?`, `query?` | 오류 상자(+버튼). `label`이 있으면 버튼 글(없으면 action마다 기본 글). `query`는 열 설정 이름(예: `codeAgent.llmUrl`). 버튼을 누르면 그대로 돌려줌. `newChat`은 서버가 권한 밖 요청이라고 막았을 때 |
| `diag` | `text` (첫 줄 제목, `✓`/`✗`로 시작하는 줄) | 연결 확인 결과 카드 |
| `status` | `model`, `source`, `harnessVersion?`, `toolLabels?` | 머리줄 모델 이름, 연결 표시. `toolLabels`는 MCP 툴 이름 → 화면에 보일 이름(`title`) |
| `runLog` | `id`, `title`, `events: 기록[]` | 실행 기록 전체(아래 "실행 기록"). 요청은 메시지 대신 개수만 |
| `runEvent` | `id`, `event: 기록` | 실행 기록 탭이 열린 동안 새로 쌓인 기록 하나 |
| `runLogRequest` | `id`, `n`, `messages`, `tools`, `fresh: boolean[]` 또는 `missing` | 요청 #n에 보낸 messages·tools 그대로. `fresh[i]`는 이전 요청의 같은 자리와 다른(이번에 새로 실린) 메시지인지 |
| `compression` | `on: boolean` | 머리줄 더 보기(⋯) 메뉴의 "대화 압축" 스위치 상태. 이 메시지를 받아야 더 보기 단추가 나타남(`ready` 때와 설정이 바뀔 때 보냄) |
| `editMode` | `mode`, `chosen`, `forced?`, `max?`, `editable?` | 작업 모드 칩. `mode`는 실제로 따르는 모드, `chosen`은 개발자가 고른 모드, `forced`·`max`는 정책의 고정·상한(그 밖의 모드는 목록에서 고를 수 없음). `editable: false`면 정책이 파일 고치기(`edit_file`·`write_file`)를 허용하지 않은 것이라 칩을 숨김. 이 메시지를 받아야 칩이 나타남(`ready`, 설정이 바뀔 때, 대화를 시작해 정책을 받았을 때 보냄) |
| `profiles` | `profiles: {name, title, description?, default?}[]`, `current: string`, `why`, `started: boolean` | 업무 프로필 칩(탭 줄 오른쪽). `profiles`가 비면 칩을 숨김. `current`는 화면의 대화가 쓰는(질문 전이면 쓸) 프로필 이름(`''`는 없음), `why`는 그 까닭(`kept` 그 대화가 시작할 때 쓴 것, `chosen` 고름, `default` 기본 프로필, `only` 하나뿐, `none` 프로필 없음, `unchosen` 둘 이상인데 고르지 않음), `started`는 그 대화에서 질문했는지(그러면 다른 것을 고를 때 새 대화가 열림). 지침은 보내지 않음. `ready`, 고를 때, 대화를 바꿀 때, 대화를 시작해 원격 설정을 받았을 때, 원격 설정 주소·토큰이 바뀌어 목록을 버리고(빈 목록) 다시 받았을 때 보냄. 패널은 답변 중(`busy`)에 칩을 막아 둠 |
| `agent` | `name: string`, `avatar: 'robot' \| 'glasses'` | 답변 머리의 이름과 그림. `name`이 빈 값이면 화면의 기본 이름("정책 기반 코드 에이전트"), 40자에서 자름. 모르는 `avatar`면 `robot`. 이미 그린 답변도 바꿈(`ready` 때와 설정이 바뀔 때 보냄) |
| `contextUsage` | `tokens: number`, `window: number`, `source: 'policy' \| 'setting' \| 'model' \| 'none'` | 입력창 아래 "컨텍스트 N%"(원 그래프). `tokens`는 지금 대화의 크기(마지막 모델 요청의 입력 + 출력 토큰), `window`는 세션 한도(0이면 모름 → % 대신 토큰 수만), `source`는 한도의 출처(정책 > 로컬 설정 > 모델 크기, 툴팁에 표시). 한도에 닿으면 호스트는 다음 요청을 하지 않고 `error`(`action: 'newChat'`)를 보냄. 모델 응답마다 보냄. 저장해 둔 대화를 다시 열면 마지막 크기와 저장할 때의 한도를 보냄(질문하면 지금 한도로 다시 보냄). `cleared` 때 숨김. 80% 이상이면 경고색 |
| `memory` | `input`, `output`, `generated` | 대화 압축: 다음 턴부터 이 턴을 기억할 내용. 답변 아래 "기억할 내용"(접힘). `generated`면 "자동 요약" |
| `suggestNewChat` | `tokens`, `compression` | 대화가 길어졌다는 카드와 새 대화 시작 버튼, 압축이 꺼져 있으면 "대화 압축 켜기" 버튼 |
| `rateLimit` | `info: {remainingRequests?, limitRequests?, remainingTokens?}` | 머리줄 남은 한도 |
| `changes` | `items: {rel, status: 'applied' \| 'pending' \| 'conflict', isNew, kind: 'edit' \| 'delete' \| 'rename', to?, suggested?, saved?, discarded?}[]` | 변경 세트 목록. `kind`가 `delete`·`rename`이면 상태 이름이 삭제 제안·지움, 이름 바꾸기 제안·옮김. `to`는 이름 바꾸기의 새 경로. `suggested`는 '제안만' 모드라 쌓인 제안(체크아웃 대기가 아님), `saved`는 반영한 수정이 지금 저장된 상태인지(개발자가 저장하거나 다시 고치면 바뀌어 다시 보냄), `discarded`는 반영한 수정을 저장하지 않고 닫았거나 되돌려 파일에 없는 것 |
| `cleared` | | 빈 화면으로 |

### 설정

설정의 키 목록·기본값·검사·원격 설정 합치기는 코어(`src/core/settings.ts`)에 있습니다. IDE는 자기 설정 저장소에서 값을 읽어 `{ llmUrl: …, mcpUrl: …, … }` 같은 "키 → 값" 객체로 넘기기만 합니다.

- `normalizeSettings(raw)`: 빠진 키·타입이 틀린 값을 기본값(`SETTING_DEFAULTS`)으로 바꾼 로컬 설정
- `readEndpoints(raw, label)`: 기능별 주소. `http(s)://`가 아니면 `SettingsError`(`key`에 문제 된 설정 키)
- `resolveConfig(raw, token, { label, signal, log })`: 대화를 시작할 때 원격 설정을 덮고 모델을 정한 `AgentConfig`. LLM 주소나 모델을 정하지 못하면 `SettingsError`
- `label`은 오류 문구에 쓸 설정 이름입니다. 호스트는 `SettingsError.key`로 그 설정 칸을 여는 `error` 메시지(`action: 'openSettings'`, `query`)를 보냅니다.
- 토큰은 IDE의 보안 저장소에 두고 설정 객체에 넣지 않습니다. 코어는 LLM API와 같은 출처인 주소에만 토큰을 보냅니다.
- VS Code: `codeAgent.*` 설정을 읽어 넘기고(`src/host/config.ts`), 설정 화면은 package.json에 선언합니다. package.json의 기본값이 `SETTING_DEFAULTS`와 같은지 단위 테스트가 확인합니다.
- 이클립스: 환경설정 페이지(**정책 기반 코드 에이전트**)가 같은 키를 글로 저장하고, 사이드카가 `SETTING_DEFAULTS`의 타입으로 바꿉니다(목록은 한 줄에 하나). 기본값을 바꿔 배포하려면 `-pluginCustomization` 파일을 씁니다. 토큰은 Secure Storage에 둡니다.

### 문제 목록 (`get_problems`)

모델이 고친 뒤 컴파일 오류·경고가 생겼는지 IDE에 묻는 툴입니다. 셸을 실행하지 않고 고친 결과를 확인하는 수단입니다.

- 코어(`src/core/problems.ts`)가 `Problem[]`을 등급·경로·줄 순서의 글로 만들고(200개까지), IDE는 문제를 모으기만 합니다.
- VS Code: `languages.getDiagnostics()`. 고친 직후에는 언어 서버가 분석 중일 수 있어, 진단이 0.5초 동안 바뀌지 않을 때까지(최대 3초) 기다립니다. 힌트(흐린 표시)는 넣지 않습니다.
- 이클립스: 사이드카가 `problems/list`로 묻고, 이클립스는 워크스페이스의 `IMarker.PROBLEM` 마커(`SEVERITY`·`LINE_NUMBER`·`MESSAGE`)로 채웁니다. 기다리기(`problems/settle`)는 0.5초 쉰 뒤 자동 빌드가 끝날 때까지(최대 3초)입니다.
- 워크스페이스 밖·막힌 경로의 문제는 경로도 넣지 않습니다.

### 실행 권한 (`run_task`)

원격 설정의 `exec`가 켤 때만 생기는 툴입니다(규칙은 [서버 규격 12장](server-spec.md#12-실행-권한)).

- 판단은 코어 `src/core/policy/exec.ts`(값 검사, 묻는 때, 명령 나누기, 허용 목록), 결과 글은 `src/core/runOutput.ts`(출력 정리, JUnit XML 요약, 자르기)가 맡습니다.
- 프로세스는 호스트 `src/host/exec.ts`가 띄웁니다. VS Code 확장 호스트와 이클립스 사이드카가 둘 다 Node라 같은 코드가 돕니다. POSIX는 프로세스 그룹으로, 윈도는 `taskkill /T`로 자식 프로세스까지 끕니다.
- 툴은 `src/host/runTask.ts`가 만들고, 묻는 일은 `RunConfirmPrompter`(`src/host/runConfirm.ts`)가 패널의 `runConfirm` 카드와 IDE 알림(`workbench.ask`)으로 합니다. 먼저 누른 쪽을 따릅니다.
- `readOnlyHint`가 `true`가 아닌 MCP 툴도 `withRunConfirm`으로 같은 확인을 거칩니다.
- 모델이 고치고 저장하지 않은 파일이 있으면 `runConfirm`에 `save`를 실어 묻고, '저장하고 실행'이면 `ChangeSet.saveApplied`로 그 파일들을 저장한 뒤 돌립니다.

### 삭제·이름 바꾸기 (`delete_file`, `rename_file`)

둘 다 바로 실행하지 않고 변경 세트에 제안(`kind: 'delete' | 'rename'`, `status: 'pending'`)으로만 쌓습니다. 개발자가 `apply`를 보내야 반영합니다.

- 읽기 전용 파일은 `apply`해도 지우거나 옮기지 않고 `notice`로 형상관리 도구를 쓰라고 알립니다. 파일이 이미 지워졌거나 옮겨져 있으면 끝난 것으로 표시합니다.
- VS Code는 `WorkspaceEdit.deleteFile`·`renameFile`로 반영합니다(파일 탐색기와 같은 길, 휴지통 설정을 따름).
- 이클립스: `doc/delete`·`doc/rename` 요청을 `IFile.delete(KEEP_HISTORY, …)`·`IFile.move(…)`로 처리해 팀 제공자(형상관리 플러그인)의 훅이 함께 돕니다. 읽기 전용 검사는 두 IDE 모두 공용 호스트가 디스크 쓰기 권한으로 합니다.
- `codeAgent.disabledTools`에 넣으면 툴 목록에서 빠져 모델이 제안하지 못합니다.

### 할 수 있는 일(`allowedTools`)과 툴 끄기(`disabledTools`)

코어 `pickTools(tools, {allowed, disabled})`가 로컬·스킬·MCP 툴을 모은 뒤, 원격 설정의 허용 목록에 없거나 끈 툴을 이름으로 뺍니다. 다른 툴의 설명·결과 글도 `toolAllowed`로 확인해 빠진 툴을 가리키지 않습니다. 툴 사용법은 하네스가 아닌 툴 설명에 두므로 함께 빠집니다. 원격 설정의 목록은 로컬 목록과 합칩니다. `load_skill`을 끄면 스킬 목록도 받지 않습니다.

### 코드 탐색 (`find_symbol`, `file_outline`, `go_to_definition`, `find_references`)

툴의 이름·설명·입력·결과 글은 코어(`src/core/codeNav.ts`)가 정하고, IDE는 `CodeNavigator`로 조회만 채웁니다. 돌려주는 경로는 워크스페이스 기준 상대 경로이고, 밖·막힌 경로의 위치는 IDE 쪽에서 빼고 돌려줍니다.

- 위치를 가리키는 툴은 `path`, `line`(1부터), `symbol`(그 줄의 이름)을 받습니다. 코어가 `lineAt`으로 그 줄을 받아 이름이 시작하는 칸을 찾고(`symbolColumn`), 없으면 줄 내용을 보여 주며 거절합니다.
- VS Code(`src/vsc/codeNav.ts`): `vscode.executeWorkspaceSymbolProvider`·`executeDocumentSymbolProvider`·`executeDefinitionProvider`·`executeReferenceProvider`. 언어 서버가 멈춰도 20초에 끝납니다.
- 이클립스: 아직 없습니다. 사이드카는 이 툴 4개를 모델에게 주지 않습니다. 붙일 때 쓸 JDT API: `symbols`는 `SearchEngine.searchAllTypeNames`·`SearchPattern.createPattern(이름, METHOD|TYPE|FIELD, DECLARATIONS, R_PATTERN_MATCH)`, `outline`은 `ICompilationUnit.getTypes()`·`IType.getChildren()`과 `ISourceRange`, `definition`은 `ICompilationUnit.codeSelect(offset, 0)`의 `IJavaElement` 위치, `references`는 그 요소로 `SearchPattern.createPattern(element, REFERENCES | DECLARATIONS)`. 결과의 `IResource`를 워크스페이스 기준 경로로 바꾸고 막힌 경로를 뺍니다.

### 편집기에 열기 (`open_file`)

코어 `createOpenFileTool(opener)`가 툴 형식과 결과 글을 정하고, IDE는 `EditorOpener.open(path, line)`만 채웁니다: 경로 검사(밖·막힌 경로, 없는 파일, 폴더, 바이너리 거절), 편집기 열기, 줄 이동(파일 줄 수 안으로 맞춤), 그 줄 내용 돌려주기. 채팅 입력창의 포커스는 빼앗지 않습니다.

- 경로 검사와 줄 맞추기는 공용 호스트(`src/host/openFile.ts`)가 하고, 편집기 열기만 IDE가 합니다.
- VS Code: `showTextDocument(doc, { preview: true, preserveFocus: true, selection })`
- 이클립스: `workbench/open` 요청을 `IDE.openEditor(page, file, false)`와 `ITextEditor.selectAndReveal(offset, 0)`로 처리합니다. `activate`를 `false`로 두어 포커스가 패널에 남습니다.
- 화면만 바꾸는 툴이라 `readOnly`가 아니고, 하위 에이전트에게는 주지 않습니다.

### 하위 에이전트 (`explore`)

코어 `createSubagentTool`이 새 `Agent`를 하위 에이전트용 시스템 프롬프트(`buildSubagentPrompt`)로 돌리고, 마지막 답만 툴 결과로 돌려줍니다. 툴은 `subagentTools(그 대화의 툴)`: `Tool.readOnly`가 `true`인 것만(MCP 툴은 `annotations.readOnlyHint`). 모델 요청 함수는 호스트가 넘깁니다(본 대화와 같은 함수를 쓰면 로그·실행 기록·인증이 같이 됨). 진행은 `onToolStart`로 받아 `phase`의 `subTool`로 보냅니다.

### 질문 전으로 되돌리기 (`rewind`)

- 대화 기록에서 질문 k는 k번째 `user` 메시지에서 시작합니다(툴 결과는 `tool`, 압축한 턴도 `user` 하나). 코어 `Agent.rewindTo(k)`·`cutAtTurn`·`Transcript.cutAtTurn(k)`이 그 자리부터 지웁니다. 호스트는 `user` 메시지에 `turn`을 붙여 보내고 화면 기록에도 남깁니다.
- 파일: 질문이 돌 때 코어 `TurnCheckpoints`에 "그 질문이 처음 손댄 파일의 손대기 전 상태"를 남깁니다. 되돌릴 때 질문 k 이후 기록의 첫 상태로 돌립니다. 에이전트가 마지막으로 써 둔 내용과 지금 내용이 다르면(사람이 고침) 건드리지 않고 알립니다.
- 공용 호스트의 `ChangeSet.beginTurn`·`endTurn`·`rewind`가 합니다. 내용은 문서 바꾸기, 새 파일은 지우기로 되돌립니다(저장 전 상태).
  - VS Code: `WorkspaceEdit.replace`·`deleteFile`
  - 이클립스: `doc/replace`·`doc/delete` 요청(편집기와 같은 문서 버퍼)

### 인증

코어는 `TokenSource`(`src/core/auth.ts`)만 압니다: `get()`은 요청마다 토큰, `refresh()`는 401일 때 한 번. 호스트는 여기에 로그인 버튼 글(`signInLabel`)과 로그인 동작을 더해 `error`의 `label`과 `setToken` 처리에 씁니다. VS Code는 `src/vsc/auth/`(지금은 API 토큰)가 채우고, 이클립스는 Secure Storage에 둔 토큰을 사이드카가 `token/get`·`token/signIn`으로 묻습니다.

### 할 일 (`todo_write`)

모델이 여러 단계 작업의 할 일을 적고 갱신하는 툴입니다(코어 `todoTool`). 목록은 매번 통째로 받고, 호스트는 받은 목록을 `todos`로 보냅니다. `todos`는 대화 기록에 남으므로 다시 열면 마지막 목록이 보입니다.

### 파일 첨부 (@)

첨부는 두 가지입니다: 파일 전체(경로 글)와 줄 범위(`{path, from, to}`, 1부터, 끝 포함). 둘 다 칩으로 붙었다가, 보낼 때 호스트가 내용을 읽어 질문 앞에 넣습니다.

- **고르기 목록**: 입력창에서 `@`를 치거나 `@` 버튼을 누르면 뜹니다(↑↓, Enter·Tab 고르기, Esc 닫기). 고르면 입력한 `@단어`는 지워지고 파일 전체 칩이 됩니다.
- **편집기에서 붙이기**: 명령 `codeAgent.attachSelection`(편집기 오른쪽 클릭, ⌘⌥K·Ctrl+Alt+K).
  - 호스트는 선택마다 줄 범위를, 선택이 없으면 파일 전체를 만들어 패널을 열고 `attach`로 보냅니다. 줄 범위는 현재 파일 정보의 선택과 같은 규칙으로 셉니다(줄 전체를 고르면 끝이 다음 줄 0번째 칸에 걸리는데, 그 줄은 넣지 않음).
  - 디스크 파일이 아니거나 워크스페이스 밖·막힌 경로면 보내지 않고 VS Code 알림으로만 알립니다(패널에 이름도 쓰지 않음).
  - 패널을 처음 여는 중이라 화면이 아직 `ready`를 보내지 않았으면, 다시 그리기가 끝난 뒤에 보냅니다(`PanelPort.postWhenReady`).
  - 이클립스: 편집기 오른쪽 클릭의 **선택한 줄을 에이전트에 첨부**(⌘⌥K·Ctrl+Alt+K)가 사이드카에 `host/attachFromEditor`를 보내고, 사이드카가 마지막으로 받은 편집기 정보로 같은 `attach`를 만듭니다. 막힌 파일은 이클립스 알림으로만 알립니다.
- **화면**: 같은 첨부(같은 경로, 같은 범위)는 한 번만, 모두 합쳐 10개까지 붙입니다. 넘친 것은 화면에 알림을 띄웁니다. 칩은 `이름:시작–끝`으로 보입니다.
- **호스트가 보낼 때**: `send`의 `attachments`에서 모양이 틀리거나 워크스페이스 밖·막힌 경로인 것을 먼저 빼고(이름도 화면에 쓰지 않음), 나머지를 읽어 질문 앞에 붙입니다(코어 `parseAttachRef`, `makeAttachment`, `formatAttachments`, `composeQuestion`).
  - 형식은 `read_file`과 같은 줄 번호입니다. 줄 범위는 그 줄만 원래 줄 번호로 넣고 머리줄에 `(85–92줄만 붙임)`을 적습니다. 파일이 그보다 짧아졌으면 있는 데까지, 범위가 통째로 없어졌으면 그렇다고 적습니다.
  - 내용은 보낼 때 읽습니다(저장하지 않은 편집기 내용 포함). 붙인 뒤에 파일을 고치면 줄 번호가 어긋날 수 있습니다.
  - 첨부 하나가 `maxToolResultChars`를 넘으면 앞부분만 붙입니다. 읽지 못한 파일은 `notice`로 알리고 뺍니다.
  - 현재 파일의 선택이 붙인 첨부 안에 들어 있으면, `[IDE 현재 정보]`에는 선택한 줄 범위만 적고 글은 넣지 않습니다(코어 `markAttachedSelection`). 같은 글을 두 번 보내지 않으려는 것입니다.
- 대화 압축 기록에는 파일 내용 없이 이름만 남깁니다(`attachmentsNote`, 줄 범위는 `경로:시작-끝`).

### 긴 대화 자동 정리

마지막 요청의 입력 토큰이 `contextTrimTokens`(기본 40000, 0이면 끔)를 넘으면, 다음 질문 전에 **바로 앞 턴을 뺀 지난 턴**의 툴 결과(400자 이상)를 짧은 안내로 바꿉니다(코어 `trimOldToolResults`). 질문·답변·툴 호출과 인자는 그대로라 모델은 무엇을 했는지 알고, 필요하면 다시 읽습니다. 서버 캐시는 줄인 지점부터 한 번 깨지므로 기준을 넘었을 때 한꺼번에 줄이고, 화면에는 `notice`로 알립니다. 대화 압축을 켠 대화는 지난 턴이 이미 요약이라 줄일 것이 없습니다.

### 대화 압축

`chat/completions`는 서버가 대화를 기억하지 않으므로 질문마다 지난 대화를 모두 다시 보냅니다(기본). 사용자가 패널 위쪽 더 보기(⋯) 메뉴의 **대화 압축** 스위치(VS Code 설정 `codeAgent.conversationCompression`과 같은 값)를 켜면 다음과 같이 바뀝니다. 대화 중에 바꾸면 **다음 질문부터** 적용되고, 이미 지난 턴은 그대로 둡니다(원문은 원문, 요약은 요약).

1. 호스트가 시스템 프롬프트 끝에 `COMPRESSION_RULES`를 붙입니다(대화 중에 켜면 `agent.setCompression(true, 새 프롬프트)`로 바꿈, 그 요청에서 서버 캐시가 한 번 깨짐). 원격 설정의 하네스를 써도 늘 붙입니다.
2. 모델은 최종 답변 끝에 요약을 덧붙입니다.
   ```
   <turn-summary>
   [입력 요약] 요청과 조건, 보고 있던 파일, 툴로 확인한 사실
   [응답 요약] 결론, 고친 파일과 상태, 번호 매긴 선택지, 남은 일
   </turn-summary>
   ```
   스트리밍 중 이 블록은 화면으로 흘려보내지 않습니다(`SummaryFilter`, 표시가 조각으로 쪼개져 와도 잡음).
3. 턴이 끝나면 그 턴의 원문(질문에 붙인 현재 파일 정보, 툴 호출과 결과, 답변)을 두 메시지로 바꿉니다: `user` = 질문 원문(1500자 넘으면 앞부분) + 보고 있던 파일 한 줄 + `[입력 요약]`, `assistant` = `[응답 요약]`.
4. 요약은 뒤에 덧붙기만 하고 다시 고치지 않으므로, 다음 요청의 앞부분이 직전 요청과 같아 서버의 앞부분 캐시가 계속 맞습니다.
5. 압축을 다시 끄면 요약 지시는 빼지만, 기록에 요약한 턴이 남아 있으면 그것이 줄인 기록이라는 안내(`COMPRESSED_HISTORY_NOTE`)를 시스템 프롬프트에 남깁니다. 켬 → 끔 → 다시 켬을 반복하면 기록은 턴마다 끝날 때의 모양(원문/요약)대로 섞여서 갑니다. 바꿀 때마다 시스템 프롬프트가 달라져 그 요청에서 서버 캐시가 한 번 깨집니다.
6. 모델이 요약을 빼먹거나 중단·오류로 끝난 턴은 확장이 대신 만듭니다(부른 툴 목록, 답변 앞부분). 툴 결과는 담지 않습니다.
7. 호스트는 바꾼 내용을 `memory`로 보내고, 화면은 답변 아래에 "기억할 내용"으로 접어 둡니다.

모두 코어(`src/core/compress.ts`, `Agent`의 `compress` 옵션)와 공용 호스트에 있어 이클립스도 그대로 씁니다.

### 대화 목록

머리줄의 대화 제목을 누르면 목록이 내려옵니다(검색, ↑↓ 이동, Enter 열기, Delete 삭제, Esc 닫기). 화면이 다 그리고, 호스트는 저장만 합니다.

- **저장**: 질문이 끝날 때마다(중단·오류로 끝나도) 저장합니다. 모델에 보낸 질문이 없는 대화(설정 오류로 시작도 못 한 대화)는 남기지 않습니다. 저장소는 코어의 `SessionStore`(대화 하나가 JSON 파일 하나, 목록은 `index.json`)이고 폴더만 IDE가 정합니다. VS Code는 워크스페이스별 확장 저장 폴더(`context.storageUri`)/`sessions`입니다.
- **저장하는 것**: 모델에 이어 보낼 기록(시스템 프롬프트는 빼고), 대화 압축으로 요약한 턴이 있는지, 화면 기록. 화면 기록은 호스트가 화면으로 보낸 메시지 중 그릴 것(`user`, `delta`(이어지는 조각은 합침), `assistantEnd`, `toolStart`, `toolEnd`, `checkout`, `checkoutResolved`, `notice`, `error`, `memory`, `turnEnd`)만 모은 것입니다(코어 `Transcript`).
- **다시 열기**: 화면은 기록대로 다시 그리고, 다음 질문 때 시스템 프롬프트를 지금 설정(하네스·AGENTS.md·대화 압축)으로 새로 만들어 저장한 기록 앞에 붙입니다. 대화 ID가 그대로라 서버에도 같은 대화 ID가 갑니다(대화 ID 헤더, `sessionHeader`).
- **변경 세트는 대화와 상관없이** 하나입니다. 대화를 바꾸거나 지워도 적용하지 않은 제안은 그대로 남습니다.
- **보관 기준**: `sessionKeepCount`(기본 50개), `sessionKeepDays`(기본 30일), 원격 설정(`codeAgent.configUrl`)으로 바꿀 수 있음. 개수가 0이면 저장하지 않고 저장해 둔 대화도 지웁니다(툴 결과에 코드가 들어 있으므로 정책에 맞춤). 저장한 대화는 이 PC에만 있고 어디로도 보내지 않습니다.
- 이클립스: 사이드카가 같은 코드를 쓰고, 폴더는 플러그인 상태 폴더(이클립스 워크스페이스마다 따로)/`sessions`입니다.

### 실행 기록

머리줄 아래 **채팅 / 실행 기록** 탭(호스트가 `session`을 보내면 나타남). 실행 기록은 모델에 무엇을 보내고 무엇을 받았는지를 순서대로 보여 줍니다. 디버깅용 화면이라 답변 글과 툴 인자·결과를 가공 없이 그대로 보입니다.

- **줄**: 턴 구분(번호·시각·걸린 시간·끝난 이유), `사용자`(펼치면 현재 파일 정보까지 붙여 보낸 질문), `요청 #n`(메시지 수·새로 실린 수·툴 정의 수, 오른쪽에 걸린 시간·입력/캐시/출력 토큰), `어시스턴트`(응답 글), `도구`(이름과 인자, 펼치면 결과), `오류`. 맨 위에 합계(요청 수, 입력 토큰과 캐시 적중률, 출력, 툴 횟수).
- **전체 프롬프트**: `요청 #n`을 펼치면 그때 화면이 `runLogRequest`로 받아 그립니다. 이전 요청과 같은 메시지는 "이전 요청과 같은 메시지 k개"로 접고, 새로 실린 것만 펼쳐 보입니다. "요청 JSON 복사"는 보낸 `messages`·`tools`를 그대로 복사합니다.
- **기록(코어 `RunEvent`)**: `turn`(text, sent, model, harnessVersion, skillsVersion, profile), `request`(n, total, 그리고 목록용으로 `added`, 바뀌었을 때만 `tools` 개수), `response`(n, ms, content, toolCalls, usage, error), `tool`(id, name, ms, isError, result), `end`(outcome, ms).
- **저장**: 대화를 저장할 때 같은 폴더의 `<대화 ID>.log.jsonl`에 새 기록만 덧붙입니다. 서버가 대화를 기억하지 않아 요청마다 지난 대화 전체를 다시 보내지만, 저장할 때는 내용을 한 번만 남기고 요청은 "이전 요청과 같은 자리 k개 / 그 턴의 질문 / n번 응답 / 그 툴 결과"를 가리키는 참조로 적습니다(`runlog.ts`). 볼 때 다시 만듭니다. 대화가 길수록 차이가 커집니다(요청마다 2개 정도만 새로 남음). 보관 기준과 삭제는 대화와 같이 갑니다. 대화 기록(JSON)과 별개 파일이라 목록·다시 열기는 실행 기록을 읽지 않습니다.

### 새 대화 권유

모델 요청에 실린 입력 토큰(`usage.prompt_tokens`, 없으면 `total_tokens`)이 `newChatSuggestTokens`(기본 60000, 원격 설정으로 바꿀 수 있음)를 넘으면, 턴이 끝난 뒤 `suggestNewChat`을 한 번 보냅니다(대화마다 한 번). 화면은 "새 대화 시작" 버튼과, 압축이 꺼져 있으면 "대화 압축 켜기" 버튼을 보여 줍니다.

호스트는 서버가 `usage.prompt_tokens_details.cached_tokens`를 주면 출력 로그에 `입력 N(캐시 M)`으로 남깁니다(앞부분 캐시가 맞는지 확인용).

### 현재 파일

호스트는 사용자가 지금 보고 있는 편집기를 `context`로 알려 줍니다. 화면은 입력창 위에 칩으로 보여 주고, 사용자는 ×로 이번 질문에서만 뺄 수 있습니다(보내고 나면, 또는 다른 파일로 옮기면 다시 켜짐). 화면은 `send`에 `context: true|false`만 실어 보내고, **실제 내용은 호스트가 보낼 때 다시 읽어서** 질문 앞에 붙입니다.

- 호스트가 지킬 것: 디스크 파일만, 경로 검사(워크스페이스 안, 막힌 경로 아님)를 통과한 파일만 알립니다. 걸리면 `file: null`로 칩을 숨기고 이름도 보내지 않습니다.
- 모델에게 가는 글은 코어 `withEditorContext(질문, ctx)`가 만듭니다(`src/core/editorContext.ts`). 경로, 언어, 커서 줄 또는 선택한 줄 범위, 저장 안 한 수정 여부, 선택한 글(50줄·4000자까지)을 `[IDE 현재 정보]` 문단으로 붙이고 그 뒤에 `[질문]`을 둡니다. 화면 말풍선에는 질문만 보입니다.
- 이클립스: 편집기 전환·선택 변경을 `IPartListener2`·`ISelectionListener`로 듣고 0.1초 모았다가 사이드카에 `editor/changed`로 알립니다(파일, 커서 줄, 선택, 저장 여부). 경로 검사와 `context` 보내기는 공용 호스트가 합니다.

### 수정 내용(diff)

`toolEnd`의 `diff`는 툴이 파일을 고쳤을 때만 옵니다(`edit_file`, `write_file`, `delete_file`). 모델에게는 보내지 않고 화면에만 보냅니다. 호스트가 고치기 전·후 글로 `src/core/diff.ts`의 `diffLines`를 불러 만듭니다(git을 쓰지 않음).

```ts
{
  path: string,          // 워크스페이스 기준 경로
  isNew?: true,          // 새 파일
  pending?: true,        // 파일에는 반영하지 않고 제안으로만 쌓음(체크아웃 전이거나 '제안만' 모드)
  saved?: true,          // 반영하고 저장까지 함(자동 모드)
  deleted?: true,        // 지우는 파일. pending이면 삭제 제안, 아니면 바로 지움(자동 모드)
  added: number, removed: number,
  truncated: boolean,    // 너무 커서 앞부분만 담음(줄 300개, 줄당 400자)
  hunks: {
    a: number, al: number, b: number, bl: number,   // 고치기 전/후 시작 줄과 줄 수
    lines: { k: ' ' | '-' | '+', s: string, a?: number, b?: number, m?: [시작, 끝] }[]
  }[]
}
```

- 묶음마다 앞뒤 3줄을 함께 담습니다. 한 묶음 안에서 지운 줄(`-`)이 더한 줄(`+`)보다 먼저 옵니다.
- `m`은 짝을 이룬 `-`/`+` 줄에서 실제로 바뀐 글자 범위입니다. 화면은 이 부분을 진하게 칠합니다.
- 화면은 단계 줄 아래에 카드로 그립니다. 파일 이름을 누르면 첫 변경 줄을 열고(`openFile`), **비교**는 `diff`를 보냅니다. 18줄이 넘으면 12줄만 보이고 접습니다. 머리줄 맨 앞 화살표는 코드 부분을 접어 머리줄(파일 이름, +N −M, 표시, 비교)만 남깁니다.

## 테마

색·글꼴은 모두 `--ca-*` 토큰으로 씁니다(`media/chat.css` 맨 위).

- VS Code: 토큰이 `--vscode-*` 테마 변수를 따르므로 따로 할 일이 없습니다.
- 이클립스: `<html data-theme="light|dark">`로 기본 팔레트를 고릅니다. 속성이 없으면 OS 설정(`prefers-color-scheme`)을 따릅니다. IDE 색에 맞추려면 `theme` 메시지로 토큰을 덮어씁니다.

```json
{ "type": "theme", "theme": "dark", "vars": { "--ca-accent": "#3d7cc9", "--ca-bg": "#2f2f2f", "--ca-font": "Segoe UI" } }
```

주로 쓰는 토큰: `--ca-bg`, `--ca-fg`, `--ca-muted`, `--ca-border`, `--ca-surface`, `--ca-accent`, `--ca-accent-fg`, `--ca-link`, `--ca-code-bg`, `--ca-user-bg`, `--ca-ok`, `--ca-warn`, `--ca-error`, `--ca-focus`, `--ca-font`, `--ca-font-size`, `--ca-mono`. 코드 색은 `--ca-syn-*`, diff 줄 바탕은 `--ca-diff-add-bg`·`--ca-diff-del-bg`(바뀐 글자는 `-mark`)이고, VS Code에서는 비교 편집기 색을 따릅니다.

## 마크다운

`markdown.js`는 모델 출력을 블록 트리로 읽은 뒤 요소를 하나씩 만들어 그립니다. 모델이 HTML을 내놓아도 글자 그대로 보입니다.

- 지원: 제목, 문단(줄바꿈 유지), 굵게·기울임·취소선, 인라인 코드, 코드 블록(언어 표시·복사), 목록(중첩·번호·체크), 인용, 구분선, 표, 링크(http/https/mailto), 맨 URL
- `javascript:` 같은 주소는 링크로 만들지 않고 글만 남깁니다.
- 인라인 코드가 `경로.확장자[:줄]` 모양이면 파일 참조 링크가 됩니다(`openFile`). 확장자 목록으로 제한해 `order.status` 같은 필드 접근은 링크가 되지 않습니다.
- 스트리밍 중 닫히지 않은 코드 블록은 끝까지 코드로 그립니다.
- `2024. 12. 18`처럼 숫자로 시작하는 날짜 줄은 번호 목록으로 보지 않습니다.
- 코드 블록은 `render(blocks, { highlight })`로 칠합니다(아래 "코드 색").

## 코드 색

`highlight.js`가 코드 블록과 diff 카드의 코드를 칠합니다. 의존성 없는 작은 토크나이저라 줄마다 원래 글을 그대로 보존하고, 반쯤 쓴 코드(스트리밍)에서도 깨지지 않습니다.

- 언어: java, kotlin, groovy, scala, javascript, typescript, python, go, rust, c, c++, c#, swift, php, ruby, sql(MyBatis `#{}`·`${}` 포함), shell, json, xml, html, vue, jsp, css, yaml, properties, diff, dockerfile
- 언어 고르기: 코드 블록은 펜스 이름(`java`, `ts`, `sh`, …), diff 카드는 파일 확장자·파일 이름(`Dockerfile`, `Jenkinsfile`, `.env`, …).
- 이름이 없거나 모르는 이름이면 **내용으로 추정**합니다. 언어마다 특징 패턴에 점수를 매겨 가장 높은 것을 고르고, 점수가 낮으면(일반 글) 칠하지 않습니다. 추정한 블록은 언어 표시 옆에 "추정"이 붙습니다.
- 색은 `--ca-syn-*` 토큰입니다(`kw` 키워드, `lit` true/null, `typ` 타입, `fn` 함수, `str` 문자열, `num` 숫자, `com` 주석, `ann` 애너테이션, `prop` 속성·키, `tag`, `attr`, `var` 변수, `meta` 지시자, `punc`, `ins`, `del`). 기본값은 VS Code Light+/Dark+ 색이며 `theme` 메시지로 덮어쓸 수 있습니다.
- VS Code 웹뷰에는 문법 색 테마 변수가 없어서, VS Code가 `body`에 붙이는 `vscode-light`/`vscode-dark` 클래스로 밝은 색·어두운 색을 고릅니다. 이클립스는 `data-theme`을 따릅니다.

## 미리보기

IDE 없이 브라우저로 확인합니다. 같은 패널을 VS Code 테마 두 가지, 이클립스 기본 팔레트 두 가지로 나란히 띄웁니다.

```bash
python3 -m http.server 5180   # 확장 폴더에서
```

<http://localhost:5180/scripts/webview-preview.html>을 엽니다. 대화·스트리밍·빈 화면 장면이 있고(대화 장면에 수정 내용 카드 3개와 언어 표시 없는 코드 블록이 들어 있음), 패널에서 보내기·중단·체크아웃·연결 확인을 누르면 정해 둔 가짜 응답이 옵니다. 이클립스 쪽 패널은 `codeAgentHostPost` / `codeAgent.receive` 경로로 메시지를 주고받습니다.
