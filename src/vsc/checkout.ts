import * as vscode from 'vscode';
import { abortError } from '../core/types';

/** detected: 자동 모드에서 파일이 쓰기 가능해진 것을 알아채고 이어 간 경우 */
export type CheckoutAnswer = 'continue' | 'suggest' | 'timeout' | 'detected';

/** 체크아웃 요청을 화면에 띄우는 쪽(채팅 패널) */
export interface CheckoutUi {
  /** watching: 체크아웃을 알아채고 스스로 이어 가는지(자동 모드) */
  show(id: string, paths: string[], retry: boolean, watching: boolean): void;
  resolved(id: string, answer: CheckoutAnswer): void;
}

/**
 * 기다리는 동안 1초마다 확인하는 것. check가 답을 주면 버튼을 누르지 않아도 끝낸다
 * (자동 모드에서 체크아웃이 끝난 것을 알아챔, 기다리는 중에 작업 모드를 '제안만'으로 바꿈).
 * watching: 처음부터 알아채며 기다리는지(자동 모드). 알림 모양이 이것으로 정해진다.
 */
export interface CheckoutWatch {
  watching: boolean;
  check: () => 'detected' | 'suggest' | undefined;
}

const CONTINUE = '체크아웃 완료, 계속';
const SUGGEST = '제안으로만 받기';

/**
 * 읽기 전용 파일을 고치기 전에 개발자에게 체크아웃을 요청하고, 답이 올 때까지 루프를 멈춘다.
 * 패널 카드와 알림 중 먼저 누른 쪽을 따른다. 체크아웃은 서버에 잠금을 거는 일이라 확장이 대신하지 않는다.
 * 모달 대화상자는 쓰지 않는다. 형상관리 도구가 VS Code 확장이면 모달이 그 화면을 막기 때문이다.
 * watch를 주면 주기적으로 확인해, 체크아웃이 끝나면(자동 모드) 버튼을 누르지 않아도 이어 간다.
 * 자동 모드로 시작했으면 알림은 진행 표시 알림으로 띄운다. 보통 알림은 코드로 닫을 수 없지만 진행 표시 알림은 일이 끝나면 저절로 닫힌다
 * (알아채고 이어 가면 알림이 남지 않는다). "계속" 버튼은 필요 없고, 취소가 "제안으로만 받기"다.
 */
export class CheckoutPrompter {
  private readonly pending = new Map<string, (answer: 'continue' | 'suggest') => void>();
  private seq = 0;

  constructor(
    private readonly ui: CheckoutUi,
    private readonly timeoutSec: () => number,
    private readonly pollMs = 1000,
  ) {}

  ask(paths: string[], retry: boolean, signal: AbortSignal, watch?: CheckoutWatch): Promise<CheckoutAnswer> {
    const id = `checkout-${++this.seq}`;
    return new Promise<CheckoutAnswer>((resolve, reject) => {
      let settled = false;
      /** 진행 표시 알림(자동 모드)을 닫는다 */
      let closeNote: (() => void) | undefined;
      const cleanup = () => {
        settled = true;
        clearTimeout(timer);
        clearInterval(poll);
        closeNote?.();
        signal.removeEventListener('abort', onAbort);
        this.pending.delete(id);
      };
      const finish = (answer: CheckoutAnswer) => {
        if (settled) return;
        cleanup();
        this.ui.resolved(id, answer);
        resolve(answer);
      };
      const onAbort = () => {
        if (settled) return;
        cleanup();
        this.ui.resolved(id, 'suggest');
        reject(abortError());
      };
      const timer = setTimeout(() => finish('timeout'), Math.max(1, this.timeoutSec()) * 1000);
      const poll = watch
        ? setInterval(() => {
            const answer = watch.check();
            if (answer) finish(answer);
          }, this.pollMs)
        : undefined;
      signal.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, finish);

      const watching = watch?.watching === true;
      this.ui.show(id, paths, retry, watching);
      const list = paths.length <= 3 ? paths.join(', ') : `${paths.slice(0, 3).join(', ')} 외 ${paths.length - 3}개`;
      const head = retry ? '아직 읽기 전용인 파일이 있습니다' : '읽기 전용 파일을 고치려 합니다';
      if (watching) {
        void vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `${head}: ${list}. 형상관리에서 체크아웃하면 알아채고 바로 이어 갑니다. 취소하면 제안으로만 받습니다.`,
            cancellable: true,
          },
          (_progress, cancel) =>
            new Promise<void>((done) => {
              if (settled) return done();
              closeNote = done;
              cancel.onCancellationRequested(() => finish('suggest'));
            }),
        );
        return;
      }
      void vscode.window
        .showWarningMessage(`${head}: ${list}. 형상관리에서 체크아웃한 뒤 계속하세요.`, CONTINUE, SUGGEST)
        .then((choice) => {
          if (choice === CONTINUE) finish('continue');
          else if (choice === SUGGEST) finish('suggest');
          // 알림을 닫기만 했으면 패널의 버튼을 기다린다.
        });
    });
  }

  answer(id: string, answer: 'continue' | 'suggest'): void {
    this.pending.get(id)?.(answer);
  }
}
