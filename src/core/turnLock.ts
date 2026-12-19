// "답변 중" 상태. 질문 하나(또는 다시 연 대화의 한도 확인처럼 그에 준하는 일)가 진행 중인지,
// 멈추라는 신호, 끝나기를 기다리는 약속을 한 곳에서 관리한다. IDE에 의존하지 않는다.

/** 진행 중인 일 하나. end()는 여러 번 불러도 한 번만 처리한다. */
export interface TurnHandle {
  readonly signal: AbortSignal;
  end(): void;
}

export class TurnLock {
  private current?: { abort: AbortController; done: Promise<void>; release: () => void };

  /** 진행 중인 일이 있는지 */
  get busy(): boolean {
    return this.current !== undefined;
  }

  /** 시작한다. 이미 진행 중이면 undefined(부른 쪽은 아무것도 하지 않고 돌아간다). */
  tryBegin(): TurnHandle | undefined {
    if (this.current) return undefined;
    const abort = new AbortController();
    let release!: () => void;
    const done = new Promise<void>((r) => (release = r));
    const entry = { abort, done, release };
    this.current = entry;
    return {
      signal: abort.signal,
      end: () => {
        if (this.current !== entry) return;
        this.current = undefined;
        release();
      },
    };
  }

  /** 멈추라고만 알린다(패널의 멈춤 버튼). */
  abort(): void {
    this.current?.abort.abort();
  }

  /** 진행 중이면 멈추고 끝나기를 기다린다(대화를 바꾸거나 지우기 전). */
  async stop(): Promise<void> {
    const c = this.current;
    if (!c) return;
    c.abort.abort();
    await c.done;
  }
}
