// 채팅 호스트(src/host)가 IDE에 바라는 것. 호스트는 이 인터페이스만 알고 IDE를 모른다.
//   - VS Code: src/vsc/ide.ts가 VS Code API로 채운다(같은 프로세스).
//   - 이클립스: 사이드카(src/sidecar)가 JSON-RPC로 이클립스에 물어 채운다(Node 프로세스).
// 동기 메서드(isDirty, current, read)는 IDE가 알려 준 값을 들고 있다가 돌려준다. 사이드카는 이클립스가 보낸 알림으로 채운다.

import type { CodeNavigator } from '../core/codeNav';
import type { PathGuard } from '../core/pathGuard';
import type { ProblemSeverity } from '../core/problems';
import type { RawSettings, SettingKey } from '../core/settings';
import type { HostTokenSource } from './auth';
import type { Event } from './event';

export interface Log {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** 작업 폴더(워크스페이스의 첫 폴더) */
export interface Folder {
  readonly name: string;
  /** 절대 경로 */
  readonly root: string;
}

/** 편집기 문서. 경로는 모두 절대 경로다. */
export interface Documents {
  /** 편집기에 저장하지 않은 변경이 있는지(열려 있지 않으면 false) */
  isDirty(abs: string): boolean;
  /** 편집기에 열린 문서의 내용(저장 전 내용 포함). 열려 있지 않으면 undefined(디스크를 읽지 않는다) */
  openText(abs: string): Promise<string | undefined>;
  /** 문서 내용. 열려 있으면 저장 전 내용, 아니면 IDE 인코딩 설정으로 디스크에서 읽는다. */
  read(abs: string): Promise<string>;
  /** start~end(UTF-16 위치)를 text로 바꾼다. 편집기에 반영하고 저장은 하지 않는다. 편집기가 거부하면 false */
  replace(abs: string, start: number, end: number, text: string): Promise<boolean>;
  /** 새 파일을 만든다. 이미 있거나 거부되면 false */
  create(abs: string, text: string): Promise<boolean>;
  /** 저장한다. 못 하면 false */
  save(abs: string): Promise<boolean>;
  /** 지운다(IDE 설정에 따라 휴지통이나 로컬 기록으로). 거부되면 false. 없으면 true */
  delete(abs: string): Promise<boolean>;
  /** 이름을 바꾼다(옮긴다). to에 파일이 있거나 거부되면 false */
  rename(from: string, to: string): Promise<boolean>;
  /** 문서의 저장 상태가 바뀌었을 수 있을 때(저장·고침·닫음). saved: 저장해서 생긴 알림 */
  readonly onDidChangeState: Event<{ abs: string; saved: boolean }>;
}

/** 비교 화면·편집기에 띄울 문서: 파일, 또는 변경 세트가 가진 글(원본·제안) */
export type DocTarget =
  | { readonly file: string }
  | {
      readonly change: string;
      readonly kind: 'original' | 'proposed';
      /** 지금 글. VS Code는 가상 문서로 열어 바뀌면 따라가고, 이클립스는 이 글을 그대로 보인다 */
      readonly text: string;
    };

export interface Workbench {
  showDiff(left: DocTarget, right: DocTarget, title: string): Promise<void>;
  /** 편집기에 연다. line(1부터)이 있으면 그 줄로 옮긴다. preserveFocus면 채팅 입력창의 포커스를 두고 보여만 준다 */
  open(target: DocTarget, opts: { line?: number; preview: boolean; preserveFocus?: boolean }): Promise<void>;
  info(message: string): void;
  warn(message: string): void;
  /** 버튼이 있는 알림(모달이 아님). 누른 버튼 글, 닫기만 하면 undefined */
  ask(message: string, buttons: string[]): Promise<string | undefined>;
  /** 취소할 수 있는 진행 알림. 돌려준 함수를 부르면 닫힌다 */
  progress(title: string, onCancel: () => void): () => void;
  copy(text: string): Promise<void>;
  /** 브라우저로 연다(http·https·mailto만 넘어온다) */
  openExternal(url: string): Promise<void>;
  /** 설정 화면. query는 codeAgent 또는 codeAgent.<키> */
  openSettings(query: string): Promise<void>;
  /** 채팅 패널을 보이게 한다 */
  focusPanel(): Promise<void>;
}

/** 지금 보고 있는 파일 편집기 */
export interface EditorInfo {
  abs: string;
  languageId: string;
  /** 커서 줄(1부터) */
  line: number;
  dirty: boolean;
  /** 주 선택(비어 있지 않을 때만). 줄은 1부터, 끝 줄 포함. 줄 전체를 고르면 끝이 다음 줄 첫 칸에 걸리는데 그 줄은 넣지 않는다 */
  selection?: { start: number; end: number; text: string };
  /** 비어 있지 않은 선택 모두(여러 커서). 줄 범위만 */
  selections: Array<{ start: number; end: number }>;
}

export interface Editors {
  /** 지금 보고 있는 파일 편집기. 채팅 패널에 포커스가 있어도 마지막 편집기를 가리킨다. 파일 편집기가 없으면 undefined */
  current(): EditorInfo | undefined;
  /** 열려 있는 탭의 파일(@첨부를 고를 때 먼저 보인다) */
  openFiles(): string[];
  /** 편집기·선택·탭이 바뀜 */
  readonly onDidChange: Event<void>;
}

export interface SettingsStore {
  /** 지금 값(core/settings의 키만). 없는 값은 undefined */
  read(): RawSettings;
  /** 패널에서 바꾼 값(작업 모드·대화 압축). 워크스페이스 설정에 있으면 거기를, 아니면 사용자 설정을 바꾼다 */
  update(key: SettingKey, value: unknown): Promise<void>;
  /** 바뀐 키 */
  readonly onDidChange: Event<SettingKey[]>;
}

/** IDE의 문제 목록 항목. 경로는 절대 경로(호스트가 경로 검사로 거른다) */
export interface IdeProblem {
  abs: string;
  line: number;
  column: number;
  severity: ProblemSeverity;
  message: string;
  source?: string;
  code?: string;
}

export interface ProblemSource {
  list(): Promise<IdeProblem[]>;
  /** 고친 직후 분석이 끝나기를 잠깐 기다린다(문제 목록이 잠잠해질 때까지, 길어도 몇 초) */
  settle(signal: AbortSignal): Promise<void>;
}

export interface FileSearch {
  /** base(절대 경로) 아래에서 include(glob)에 맞는 파일의 절대 경로. exclude(glob)는 빼고, 많아야 max개 */
  find(base: string, include: string, exclude: string | undefined, max: number): Promise<string[]>;
}

export interface Ide {
  readonly log: Log;
  /** User-Agent 머리 */
  readonly userAgent: string;
  /** 작업 폴더. 없으면 질문을 받지 않는다 */
  folder(): Folder | undefined;
  /** 대화 저장 폴더. 없으면 대화를 저장하지 않는다 */
  readonly storageDir: string | undefined;
  readonly settings: SettingsStore;
  readonly tokens: HostTokenSource;
  readonly docs: Documents;
  readonly editors: Editors;
  readonly workbench: Workbench;
  readonly files: FileSearch;
  readonly problems: ProblemSource;
  /** 코드 탐색(정의·참조·심볼). IDE가 못 하면 undefined(코드 탐색 툴을 주지 않는다) */
  navigator(guard: PathGuard): CodeNavigator | undefined;
  /** 연결 확인 결과 끝에 붙일 IDE의 네트워크 설정(프록시 등) */
  networkNotes(): string[];
}
