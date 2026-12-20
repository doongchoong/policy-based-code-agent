import { abortError } from '../core/types';
import type { Workbench } from './ide';

export type RunAnswer = 'run' | 'skip' | 'timeout';

/** 확인 카드에 보일 것 */
export interface RunRequest {
  /** 무엇을 돌리는지: "작업 test", "명령", MCP 툴 이름 */
  title: string;
  /** 돌릴 명령(MCP 툴이면 인자) */
  command: string;
  /** 작업 폴더(워크스페이스 기준). 워크스페이스 맨 위면 없음 */
  cwd?: string;
  /** 왜 묻는지(자동 모드, 정책, 모델이 쓴 명령, 저장하지 않은 수정) */
  reason: string;
  /** 모델이 고치고 저장하지 않은 파일(워크스페이스 기준). 있으면 '저장하고 실행'으로 묻고, 실행을 고르면 이 파일들을 저장한다 */
  save?: string[];
}

/** 확인 요청을 화면에 띄우는 쪽(채팅 패널) */
export interface RunConfirmUi {
  show(id: string, req: RunRequest): void;
  resolved(id: string, answer: RunAnswer): void;
}

const RUN = '실행';
const SAVE_RUN = '저장하고 실행';
const SKIP = '건너뛰기';

/**
 * 돌리기 전에 개발자에게 묻고 답이 올 때까지 루프를 멈춘다. 패널 카드와 알림 가운데 먼저 누른 쪽을 따른다.
 * 정해 둔 시간 안에 답이 없으면 돌리지 않는다. 모달 대화상자는 쓰지 않는다(체크아웃 요청과 같은 이유).
 */
export class RunConfirmPrompter {
  private readonly pending = new Map<string, (answer: 'run' | 'skip') => void>();
  private seq = 0;

  constructor(
    private readonly ui: RunConfirmUi,
    private readonly workbench: Workbench,
    private readonly timeoutSec: () => number,
  ) {}

  ask(req: RunRequest, signal: AbortSignal): Promise<RunAnswer> {
    const id = `run-${++this.seq}`;
    return new Promise<RunAnswer>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        this.pending.delete(id);
      };
      const finish = (answer: RunAnswer) => {
        if (settled) return;
        cleanup();
        this.ui.resolved(id, answer);
        resolve(answer);
      };
      const onAbort = () => {
        if (settled) return;
        cleanup();
        this.ui.resolved(id, 'skip');
        reject(abortError());
      };
      if (signal.aborted) return reject(abortError());
      const timer = setTimeout(() => finish('timeout'), Math.max(1, this.timeoutSec()) * 1000);
      signal.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, finish);
      this.ui.show(id, req);
      const shown = req.command.length > 120 ? `${req.command.slice(0, 120)}…` : req.command;
      const run = req.save?.length ? SAVE_RUN : RUN;
      const text = req.save?.length
        ? `에이전트가 저장하지 않은 수정 ${req.save.length}개를 저장하고 돌리려 합니다(${req.title}): ${shown}`
        : `에이전트가 돌리려 합니다(${req.title}): ${shown}`;
      void this.workbench.ask(text, [run, SKIP]).then((choice) => {
        if (choice === run) finish('run');
        else if (choice === SKIP) finish('skip');
        // 알림을 닫기만 했으면 패널의 버튼을 기다린다.
      });
    });
  }

  answer(id: string, answer: 'run' | 'skip'): void {
    this.pending.get(id)?.(answer);
  }
}
