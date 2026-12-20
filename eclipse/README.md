# 이클립스 플러그인

## 요약

- **VS Code 확장과 같은 에이전트를 이클립스에서 씁니다.** 채팅 화면(`media/`)과 채팅 호스트(`src/host`, 정책 검사 포함)를 두 IDE가 한 벌로 함께 씁니다.
- **호스트는 Node 프로세스(사이드카)로 돕니다.** 플러그인이 채팅 뷰를 열 때 Node를 띄우고, stdio JSON-RPC로 잇습니다.
  - 화면 메시지는 이클립스가 사이드카에 그대로 넘깁니다.
  - 사이드카는 파일 읽기·고치기, 편집기 열기, 비교, 알림, 설정, 토큰, 문제 목록을 이클립스에 묻습니다.
  - 주고받는 규격은 [사이드카 규격](../docs/sidecar-protocol.md)에 있습니다.
- **이클립스 4.19(2021-03) 이상, Java 17 이상에서 돕니다.** Windows는 WebView2 런타임(Chromium 111 이상)이 있어야 합니다. 자세한 조건과 확인할 것은 아래 "지원 버전과 환경", "걱정되는 사항"에 있습니다.
- **PC에 Node 18 이상이 있어야 합니다.** 찾지 못하면 채팅 화면에 이유를 알립니다. 경로를 직접 정하려면 환경설정의 **Node 실행 파일**에 넣습니다.
- **플러그인 안의 `media/`와 `node/`는 복사본입니다.** git에 넣지 않고 `npm run eclipse:prepare`로 만듭니다. 원본은 저장소의 `media/`와 `src/`입니다.

```
이클립스(Java)                                   Node 사이드카(src/sidecar + src/host + src/core)
 ChatView ── SWT Browser(media/) ── 화면 메시지 ──▶ panel/message ──▶ ChatHost(VS Code와 같은 코드)
                                   ◀── panel/post ◀─────────────────┘
 Docs·Workbench·Problems·Token  ◀── doc/*, workbench/*, problems/*, token/*  (사이드카가 묻는 일)
 EditorTracker·Settings         ──▶ editor/changed, folder/changed, settings/changed  (이클립스가 알리는 일)
```

## 개발 환경 준비

1. **Eclipse IDE for RCP and RAP Developers**를 깝니다. 플러그인 개발 도구(PDE)가 들어 있습니다.
   - 맥: `brew install --cask eclipse-rcp`
   - 작업 폴더(workspace)는 저장소 밖에 둡니다. 예: `~/dev/eclipse-ws`
2. 저장소 루트에서 컴파일하고, 화면 파일과 사이드카를 플러그인 안으로 복사합니다.

   ```bash
   npm install
   npm run eclipse:prepare
   ```

3. 이클립스에서 **File → Import → Existing Projects into Workspace**를 고르고, 저장소의 `eclipse/` 폴더에서 `io.github.doongchoong.codeagent`를 고릅니다.
   - **Copy projects into workspace**는 체크하지 않습니다. 그래야 고친 내용이 바로 저장소에 남습니다.
4. 프로젝트를 오른쪽 클릭하고 **Run As → Eclipse Application**을 고릅니다. 새로 뜬 이클립스의 Java·PDE·Resource 퍼스펙티브에서 편집기 오른쪽에 뷰가 보입니다.
   - 보이지 않으면 **Window → Show View → Other… → 정책 기반 코드 에이전트**를 고릅니다.
   - 퍼스펙티브를 이미 연 적이 있으면 그 배치가 남아 있어서 뷰가 보이지 않습니다. **Window → Perspective → Reset Perspective**로 처음 배치로 되돌립니다.
5. `media/`나 `src/`를 고쳤으면 2번을 다시 하고, 이클립스에서 프로젝트를 새로 고칩니다(F5). 띄운 이클립스를 다시 시작하면 새 사이드카가 뜹니다.

## 쓰는 법

- **설정**: **환경설정 → 정책 기반 코드 에이전트**. 항목과 설명은 VS Code 설정(`codeAgent.*`)과 같습니다.
  - 목록 설정(`blockedPaths` 등)은 한 줄에 하나씩 씁니다.
  - **API 토큰 설정…** 버튼으로 토큰을 넣습니다. 토큰은 이클립스 보안 저장소(Secure Storage)에 암호화해 둡니다.
  - 채팅 화면의 설정 열기·작업 모드 바꾸기도 같은 값을 읽고 씁니다.
  - **Node 실행 파일**을 바꾸면 이클립스를 다시 시작해야 적용됩니다.
- **기본값을 정해서 배포하기**: 이클립스를 `-pluginCustomization <파일>`로 띄우면 그 파일의 값이 기본값이 됩니다. 사용자가 고치지 않은 항목은 이 값을 씁니다. 목록은 `\n`으로 나눕니다.

  ```properties
  io.github.doongchoong.codeagent/llmUrl=https://llm.example.com
  io.github.doongchoong.codeagent/configUrl=https://config.example.com/agent
  io.github.doongchoong.codeagent/blockedPaths=**/.git\n**/.git/**\n**/.env
  ```

- **명령**
  - **새 대화**: 채팅 뷰 툴바의 버튼
  - **선택한 줄을 에이전트에 첨부**: 편집기 오른쪽 클릭, ⌘⌥K(맥)·Ctrl+Alt+K. 선택이 없으면 파일 전체를 붙입니다.
- **작업 폴더**: 에이전트가 보는 폴더는 프로젝트 하나입니다. 이 순서로 고릅니다.
  1. 지금 편집기의 프로젝트
  2. Project Explorer에서 고른 프로젝트
  3. 열린 프로젝트 중 이름순 첫째
- **저장하지 않은 수정**: 에이전트가 고친 내용은 편집기와 같은 문서 버퍼에 저장 전 상태로 들어갑니다(검토 모드).
  - 편집기에 열지 않은 파일도 버퍼를 잡아 둡니다. 이클립스를 닫을 때 그 파일들을 저장할지 묻습니다.
  - 편집기에 열린 파일은 이클립스가 평소처럼 따로 묻습니다.
- **사이드카가 끝났을 때**: 채팅 화면에 종료 코드와 Node 오류 마지막 몇 줄을 보여 줍니다. 채팅 뷰를 닫았다 다시 열면 새로 띄웁니다.

## Node 찾기

환경설정의 **Node 실행 파일**이 비어 있으면 이 순서로 찾습니다.

1. `PATH`
2. 맥·리눅스: `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`, `~/.volta/bin`
3. Windows: `%ProgramFiles%\nodejs`, `%ProgramFiles(x86)%\nodejs`

맥에서 Dock으로 띄운 이클립스는 셸의 `PATH`를 받지 않으므로 2번 경로가 필요합니다. nvm처럼 사용자 폴더에 깐 Node는 경로를 직접 넣습니다.

실행 권한(`run_task`)의 도구(`mvn`, `make` 등)도 사이드카가 받은 `PATH`에서 찾습니다. 맥에서 Dock으로 띄우면 셸의 `PATH`가 없어 도구가 없다고 나올 수 있습니다. 이때는 터미널에서 이클립스를 띄우거나, 원격 설정의 작업 명령과 `requires`에 도구의 전체 경로를 씁니다. 윈도는 시스템 `PATH`를 그대로 받습니다.

## 구조

```
META-INF/MANIFEST.MF   번들 이름·버전, Java 17 이상, 필요한 이클립스 번들
plugin.xml             채팅 뷰, 환경설정 페이지, 명령(새 대화, 선택한 줄 첨부)과 단축키
build.properties       빌드에 넣을 것(media/, node/ 포함)
media/                 화면 복사본과 eclipse.html (npm run eclipse:prepare가 만듦, git에 없음)
node/                  사이드카 JS와 settings.json (npm run eclipse:prepare가 만듦, git에 없음)
src/io/github/doongchoong/codeagent/
  ChatView.java        뷰. SWT 브라우저(Windows는 Edge)에 media/eclipse.html을 연다
  PanelBridge.java     화면 ↔ 호스트 메시지 길. ready 전 메시지는 모았다가 보낸다
  Sidecar.java         Node를 띄우고 잇기, 화면 메시지 넘기기, 끝날 때 정리
  Rpc.java             JSON-RPC 2.0(한 줄에 메시지 하나)
  NodeLocator.java     Node 실행 파일 찾기
  Docs.java            문서 읽기·고치기·만들기·저장·지우기·이름 바꾸기(편집기와 같은 버퍼)
  Workbench.java       비교 편집기, 편집기 열기, 알림, 묻기, 진행 표시, 복사, 설정 열기
  TextContent.java     비교 편집기에 넣는 읽기 전용 글
  EditorTracker.java   지금 편집기·선택·열린 파일·작업 폴더를 사이드카에 알리기
  MultiSelection.java  여러 곳 선택(4.22에 생긴 API)을 감쌈. 없는 버전에서는 선택 하나만
  Problems.java        문제 목록(마커)과 빌드 기다리기
  Settings.java        설정 읽기·쓰기(node/settings.json의 항목)
  SettingsPage.java    환경설정 페이지
  Token.java           API 토큰(Secure Storage)
  Notifications.java   이클립스 알림 팝업(4.22 무렵에 생긴 API)을 감쌈. 없는 버전에서는 작은 창으로 대신
  Ui.java              UI 스레드 도우미
  NewChatHandler.java, AttachSelectionHandler.java  명령
  MiniJson.java        JSON 읽기·쓰기(이클립스마다 JSON 라이브러리가 있다고 기대지 않음)
```

- 화면과 호스트가 주고받는 메시지는 [채팅 화면 메시지 규격](../docs/webview-protocol.md)을 따릅니다. VS Code 호스트와 같은 규격입니다.
- 사이드카와 이클립스가 주고받는 메시지는 [사이드카 규격](../docs/sidecar-protocol.md)을 따릅니다. 양쪽이 같은 이름을 쓰는지 단위 테스트(`test/structure.test.ts`)가 확인합니다.

## 확인한 것

맥(Apple Silicon)의 Eclipse 2026-12(4.42), Node 26에서 모의 서버(`scripts/mock-llm.mjs`)로 확인했습니다.

- **화면**: 밝은 테마로 뜨고, 현재 파일 칩과 작업 모드가 보입니다. `-pluginCustomization`의 `llmUrl`이 기본값으로 들어갑니다.
- **질문 하나**: 파일 찾기 → 읽기 → 수정 계획 → 고치기가 돌고, 변경 세트에 들어갑니다.
  - 검토 모드: 디스크는 그대로이고 "저장 전"입니다. 이클립스에서 저장하면 "저장함"으로 바뀝니다.
  - 자동 모드: 고친 즉시 디스크에 저장합니다.
  - 제안만 모드: 변경 세트의 "모두 적용"으로 반영합니다(저장 전 상태).
- **비교**: 이클립스 비교 편집기가 왼쪽에 원본, 오른쪽에 수정을 보여 줍니다.
- **변경 이름 누르기**: 편집기가 열리고, 저장 전 표시와 에이전트가 넣은 줄이 보입니다.
- **작업 모드 바꾸기**: 이클립스 설정 파일에 `editMode`가 저장됩니다.
- **설정 열기·토큰 입력·연결 확인**: 환경설정 페이지가 그 항목에 포커스를 두고 열리고, 토큰 입력 창이 뜨고, 연결 확인 결과에 Node 경로가 붙습니다.
- **새 대화 버튼, 선택한 줄 첨부**: 선택한 1–2줄이 `greet.ts:1–2` 칩으로 붙습니다.
- **채팅 뷰 닫았다 열기**: 같은 사이드카가 지난 대화를 다시 그립니다.
- **사이드카 강제 종료**: 화면에 종료 코드가 보이고, 뷰를 다시 열면 새로 뜹니다.
- **이클립스 닫기**: 편집기에 열지 않은 저장 전 수정이 있으면 묻습니다. "취소"는 닫기를 멈추고, "저장"은 디스크에 씁니다. 닫히면 사이드카도 끝납니다.
- **오래된 버전 흉내**: 4.22에 생긴 두 API(여러 곳 선택, 알림 팝업)가 없는 것처럼 만든 시험 빌드로 확인했습니다.
  - 줄 선택 칩과 선택 첨부가 그대로 됩니다(선택은 하나만 보냄).
  - 알림이 "닫기" 버튼 하나인 작은 창으로 뜨고, 창이 떠 있어도 이클립스 본 창을 쓸 수 있습니다.
- **오래된 API 점검**: 컴파일한 클래스가 부르는 이클립스 메서드를 모두 뽑아 봤습니다. 위 두 API 말고는 모두 4.19보다 훨씬 전부터 있던 것입니다. 다만 실제 4.19에서 띄워 보지는 않았습니다.

## 지원 버전과 환경

| 이클립스 | 동작 |
| --- | --- |
| 4.18 이하 | **채팅 화면이 뜨지 않습니다.** Windows의 SWT 브라우저가 IE11밖에 못 쓰고, 화면은 IE11에서 돌지 않습니다. |
| 4.19 ~ 4.21 | 됩니다. 여러 곳을 선택하면 첫 선택만 보내고, 알림은 오른쪽 아래 팝업 대신 작은 창으로 뜹니다. |
| 4.22 이상 | 모두 됩니다. |

- **Java 17로 도는 이클립스여야 합니다.** 이 조건은 이클립스 버전과 따로 봅니다(아래 "걱정되는 사항" 2번).
- **4.19를 지키는 방법**: 4.19 뒤에 생긴 API는 감싼 클래스(`MultiSelection`, `Notifications`) 안에서만 쓰고, 없으면 대신할 길로 갑니다. 다른 파일에서 그 이름을 쓰면 단위 테스트(`test/structure.test.ts`)가 실패합니다.
  - 최근 버전에만 기본 메서드가 있는 리스너(`IPartListener2`)는 메서드를 모두 직접 둡니다. 이것도 시험이 봅니다.
  - 새 이클립스 API를 쓸 때는 소스의 `@since`를 보고, 4.19(2021-03) 뒤에 생긴 것이면 같은 방식으로 감쌉니다.

## 걱정되는 사항

실제 회사 PC(Windows 11, 오래된 이클립스)에 깔기 전에 확인할 것들입니다. 위에서부터 막힐 가능성이 큰 순서입니다.

### 1. WebView2 버전 (폐쇄망)

- Windows 11에는 WebView2 런타임이 들어 있지만, 업데이트를 받지 못하는 폐쇄망이면 설치 당시 버전에 멈춰 있을 수 있습니다.
- 채팅 화면은 Chromium 111(2023년 3월) 이상의 기능(`color-mix()` 등)을 씁니다. 그보다 낮으면 화면이 뜨더라도 색과 배치가 깨집니다.
- 버전 확인(PowerShell, `pv`가 버전):

  ```powershell
  Get-ItemProperty 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}' | Select-Object pv
  ```

- 낮으면 WebView2 런타임 오프라인 설치 파일(Evergreen Standalone)을 받아 반입해 깝니다.

### 2. 이클립스가 쓰는 Java

- 플러그인을 Java 17용으로 만들었습니다. 이클립스가 그보다 낮은 Java로 돌면 **오류 창 없이 뷰 목록에 아예 나오지 않습니다.**
- 4.25(2022-09)부터는 이클립스 자체가 Java 17 이상을 요구해서 문제없습니다. 그 전 버전은 함께 묶인 Java가 17보다 낮을 수 있습니다(Java 17은 2021년 9월에 나옴).
- 확인: **Help → About → Installation Details → Configuration**에서 `java.version`을 봅니다.
- 풀기: `eclipse.ini`의 `-vmargs` 줄 **앞에** Java 17을 가리키는 `-vm`을 두 줄로 넣습니다.

  ```
  -vm
  C:\Program Files\Java\jdk-17\bin\javaw.exe
  ```

- 4.19·4.20을 Java 17로 띄우는 조합은 직접 확인하지 못했습니다. 그 버전대면 이클립스 자체가 Java 17에서 문제없이 도는지부터 봅니다.
- 그래도 안 되면 플러그인을 Java 11용으로 낮추는 길이 있습니다. 문법만 21곳(record, switch 화살표, instanceof 패턴)을 바꾸고, 그 뒤에 드러나는 API 몇 곳을 더 고치면 됩니다. 지금은 하지 않았습니다.

### 3. 초기 Edge 구현 (4.19 ~ 4.2x)

- SWT의 Edge 지원은 4.19에 처음 들어왔고, 4.19 릴리스 노트에 알려진 문제가 있다고 적혀 있습니다. 4.35(2025-03)에야 Windows 기본 브라우저가 되었습니다.
- 이 버전대에서는 채팅 뷰 안에서 이것들을 직접 확인해야 합니다.
  - 한글 입력: 글자를 조합하는 중에 Enter를 누르면 보내기가 아니라 조합 완료로 처리되는지
  - 포커스: 뷰를 눌렀을 때 입력창으로 커서가 가는지, 편집기로 돌아갈 때 문제가 없는지
  - 단축키: 뷰 안의 복사·붙여넣기·Enter를 이클립스 명령이 먼저 가져가지 않는지

### 4. Node 실행

- Node 18 이상을 깔아야 합니다. 회사 보안 정책(프로그램 실행 제한, 백신)이 `node.exe` 실행이나 표준 입출력 연결을 막지 않는지 봅니다.
- 이클립스가 Node를 찾지 못하면 환경설정의 **Node 실행 파일**에 경로를 넣고 이클립스를 다시 시작합니다.
- **서버 인증서**: 사이드카(Node)는 Node에 들어 있는 공인 인증 기관만 믿고, Windows 인증서 저장소를 보지 않습니다.
  - 서버가 사설 인증 기관이 발급한 인증서를 쓰면 연결이 인증서 오류로 실패합니다. 브라우저와 VS Code에서는 잘 열려도 그렇습니다.
  - 이럴 때는 PC 환경변수 `NODE_EXTRA_CA_CERTS`에 그 인증 기관의 인증서 파일(PEM) 경로를 넣고 이클립스를 다시 띄웁니다. 사이드카는 이클립스의 환경변수를 물려받습니다.
  - 패널의 "연결 확인"을 누르면 어느 단계(DNS, TCP, https)에서 실패하는지 보입니다.

### 5. 한글 인코딩

- 이클립스와 사이드카 사이는 양쪽 모두 UTF-8로 고정했습니다. 한글 Windows의 기본 인코딩(MS949)과 상관없습니다.
- 파일 읽기·고치기는 이클립스 문서 버퍼를 거쳐서 파일마다 정한 인코딩을 따릅니다.
- **`grep`은 디스크 파일을 UTF-8로 읽습니다.** 새 워크스페이스의 기본 인코딩은 4.24(2022-06)부터 UTF-8이고, 그 전에 만든 워크스페이스는 OS 기본값(한글 Windows는 MS949)인 경우가 많습니다.
  - MS949 파일 속 한글은 `grep`으로 찾지 못합니다.
  - 오류 없이 "찾지 못함"으로 답하므로, 모델이 그런 코드가 없다고 잘못 판단할 수 있습니다. 영문 이름(클래스·메서드)으로 찾는 것은 괜찮습니다.

### 6. 그 밖

- **Windows 경로**: 이 플러그인을 Windows에서 아직 돌려 보지 않았습니다. 드라이브 문자, 역슬래시, 대소문자가 다른 경로를 처음 돌려 볼 때 확인합니다.
- **이클립스 테마를 바꿀 때**: 지금은 화면이 뜰 때 뷰 배경의 밝기로 테마를 한 번만 고릅니다.
- **실제 LLM**: 모의 서버로만 돌려 봤습니다.

## 아직 없는 것

- **코드 탐색 툴**: 정의로 가기·참조 찾기 등 4개를 모델에게 주지 않습니다. JDT로 붙일 수 있습니다([채팅 화면 메시지 규격](../docs/webview-protocol.md)의 "코드 탐색").
- **프록시**: 사이드카는 이클립스 네트워크·프록시 설정을 쓰지 않고 바로 연결합니다.
- **문제 목록**: 저장하지 않은 편집기 내용의 오류는 들어가지 않습니다(마커는 저장·빌드 때 바뀜).
- **배포 묶음**: Maven Tycho로 업데이트 사이트(zip)를 만들 예정입니다. 폐쇄망에서는 그 zip 파일이나 내부 업데이트 사이트 주소로 설치합니다. Node를 함께 묶을지는 정하지 않았습니다.
