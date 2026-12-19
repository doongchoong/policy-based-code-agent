import * as vscode from 'vscode';
import { abortError } from '../core/types';

export type CheckoutAnswer = 'continue' | 'suggest' | 'timeout';

/** 체크아웃 요청을 화면에 띄우는 쪽(채팅 패널) */
export interface CheckoutUi {
  show(id: string, paths: string[], retry: boolean): void;
  resolved(id: string, answer: CheckoutAnswer): void;
}

const CONTINUE = '체크아웃 완료, 계속';
const SUGGEST = '제안으로만 받기';

/**
 * 읽기 전용 파일을 고치기 전에 개발자에게 체크아웃을 요청하고, 답이 올 때까지 루프를 멈춘다.
 * 패널 카드와 알림 중 먼저 누른 쪽을 따른다. 체크아웃은 서버에 잠금을 거는 일이라 확장이 대신하지 않는다.
 * 모달 대화상자는 쓰지 않는다. 형상관리 도구가 VS Code 확장이면 모달이 그 화면을 막기 때문이다.
 */
export class CheckoutPrompter {
  private readonly pending = new Map<string, (answer: 'continue' | 'suggest') => void>();
  private seq = 0;

  constructor(
    private readonly ui: CheckoutUi,
    private readonly timeoutSec: () => number,
  ) {}

  ask(paths: string[], retry: boolean, signal: AbortSignal): Promise<CheckoutAnswer> {
    const id = `checkout-${++this.seq}`;
    return new Promise<CheckoutAnswer>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        settled = true;
        clearTimeout(timer);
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
      signal.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, finish);

      this.ui.show(id, paths, retry);
      const list = paths.length <= 3 ? paths.join(', ') : `${paths.slice(0, 3).join(', ')} 외 ${paths.length - 3}개`;
      const head = retry ? '아직 읽기 전용인 파일이 있습니다' : '읽기 전용 파일을 고치려 합니다';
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
