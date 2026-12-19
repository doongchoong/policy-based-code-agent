// 턴 단위 되돌리기의 기록. IDE에 의존하지 않는다(VS Code는 ChangeSet이, 이클립스는 그쪽 변경 목록이 쓴다).
//
// 질문(턴)마다, 그 턴에 처음 손댄 대상(파일 등)의 "손대기 전 상태"를 남긴다.
// "n번 질문 전으로 되돌리기"는 n번 이후에 손댄 대상마다 기록을 시간 순서로 꺼내 준다.
// 가장 앞의 기록이 n번 질문 직전 상태다. 질문이 진행 중일 때만 남긴다(개발자가 직접 한 일은 남기지 않음).

export interface Checkpoint<S> {
  turn: number;
  state: S;
}

export class TurnCheckpoints<S> {
  private scope?: string;
  private turn = 0;
  /** 시간 순서 */
  private readonly entries: Array<{ scope: string; turn: number; key: string; state: S }> = [];

  /** 질문 하나를 시작한다. scope는 대화 ID, turn은 그 대화에서 몇 번째 질문인지(0부터) */
  begin(scope: string, turn: number): void {
    this.scope = scope;
    this.turn = turn;
  }

  end(): void {
    this.scope = undefined;
  }

  /** 진행 중인 질문에서 key를 처음 손대면 손대기 전 상태를 남긴다. 질문 밖이면 남기지 않는다. */
  touch(key: string, state: () => S): void {
    const scope = this.scope;
    if (scope === undefined) return;
    if (this.entries.some((e) => e.scope === scope && e.turn === this.turn && e.key === key)) return;
    this.entries.push({ scope, turn: this.turn, key, state: state() });
  }

  /** scope의 turn번 질문부터 손댄 key마다 기록(시간 순서). 꺼낸 기록은 지운다. */
  takeSince(scope: string, turn: number): Map<string, Array<Checkpoint<S>>> {
    const out = new Map<string, Array<Checkpoint<S>>>();
    const keep: typeof this.entries = [];
    for (const e of this.entries) {
      if (e.scope === scope && e.turn >= turn) {
        const list = out.get(e.key) ?? [];
        list.push({ turn: e.turn, state: e.state });
        out.set(e.key, list);
      } else {
        keep.push(e);
      }
    }
    this.entries.splice(0, this.entries.length, ...keep);
    return out;
  }

  /** scope에 turn번 질문부터 남긴 기록이 있는지 */
  hasSince(scope: string, turn: number): boolean {
    return this.entries.some((e) => e.scope === scope && e.turn >= turn);
  }

  /** 대화를 지웠을 때 */
  drop(scope: string): void {
    const keep = this.entries.filter((e) => e.scope !== scope);
    this.entries.splice(0, this.entries.length, ...keep);
  }
}
