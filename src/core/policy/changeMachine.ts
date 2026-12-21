// 변경 세트 항목의 상태 기계. 항목은 읽기 전용 값이고, 바뀔 때는 아래 전이 함수가 새 값을 돌려준다
// (편집기·디스크를 만지는 일은 IDE 쪽 ChangeSet이 하고, 그 결과로 어떤 상태가 되는지만 여기서 정한다).
// 상태마다 의미 있는 필드만 갖도록 모양을 나눠서, 잘못된 조합(반영한 수정에 '제안만' 표시 등)은 컴파일 단계에서 막힌다.
// IDE에 의존하지 않는다(U는 IDE의 파일 주소 타입).

/**
 * applied  : 편집기에 반영함(검토 모드면 저장 전, 자동 모드면 저장까지). 삭제·이름 바꾸기는 개발자가 적용해 끝난 것
 * pending  : 파일은 그대로 두고 수정 내용만 쌓아 둠(체크아웃 전이거나 작업 모드가 '제안만'). 삭제·이름 바꾸기는 늘 여기서 시작한다
 * conflict : 적용하려 했지만 그사이 파일이 바뀌어 반영하지 않음
 */
export type ChangeStatus = 'applied' | 'pending' | 'conflict';

/** edit: 내용 수정·새 파일, delete: 삭제 제안, rename: 이름 바꾸기(옮기기) 제안 */
export type ChangeKind = 'edit' | 'delete' | 'rename';

interface Base<U> {
  readonly rel: string;
  readonly uri: U;
  /** 처음 손댈 때의 내용. 제안은 이 내용을 기준으로 적용 가능 여부(충돌)를 판단한다 */
  readonly original: string;
  readonly isNew: boolean;
}

/** 편집기에 반영한 수정(새 파일 포함) */
export interface AppliedEdit<U> extends Base<U> {
  readonly kind: 'edit';
  readonly status: 'applied';
  /** 에이전트가 처음 고칠 때 개발자가 저장하지 않은 변경이 있었는지. 있었으면 자동 모드도 저장하지 않는다 */
  readonly dirtyAtStart: boolean;
  /**
   * 에이전트의 마지막 수정 뒤에 저장한 적이 있는지(저장 이벤트로만 켠다). 저장하지 않고 닫거나 되돌리면
   * 편집기는 "저장 안 된 변경 없음"이 되지만 이 값은 꺼진 채라 버려진 것을 알 수 있다.
   */
  readonly savedSinceEdit: boolean;
}

/**
 * 파일은 그대로 두고 쌓은 수정 제안. reason: checkout(체크아웃 전이라) · mode(작업 모드 '제안만'이라).
 * prev: 이 제안이 덮은, 이미 반영한 수정. 버리면 되살리고, 적용하면 하나로 합친다.
 */
export interface ProposedEdit<U> extends Base<U> {
  readonly kind: 'edit';
  readonly status: 'pending' | 'conflict';
  readonly proposed: string;
  readonly reason: 'checkout' | 'mode';
  /** 제안을 처음 만들 때 디스크 내용(바이트). 편집기가 아직 디스크 변경을 못 따라왔어도 충돌을 잡는다 */
  readonly diskSnapshot?: Buffer;
  readonly prev?: AppliedEdit<U>;
}

/** 삭제·이름 바꾸기 제안. applied면 개발자가 적용해 끝난 것(목록에 무엇을 했는지 남긴다) */
export interface FileOp<U> extends Base<U> {
  readonly kind: 'delete' | 'rename';
  readonly status: ChangeStatus;
  /** 비교 화면의 오른쪽(삭제는 빈 글, 이름 바꾸기는 지금 내용) */
  readonly proposed: string;
  /** rename: 새 경로 */
  readonly to?: string;
  readonly toUri?: U;
  readonly diskSnapshot?: Buffer;
  readonly prev?: AppliedEdit<U>;
}

export type Change<U> = AppliedEdit<U> | ProposedEdit<U> | FileOp<U>;
export type Proposal<U> = ProposedEdit<U> | FileOp<U>;

// ---------- 묻기 ----------

export const isAppliedEdit = <U>(c: Change<U> | undefined): c is AppliedEdit<U> => c?.kind === 'edit' && c.status === 'applied';
export const isProposedEdit = <U>(c: Change<U> | undefined): c is ProposedEdit<U> => c?.kind === 'edit' && c.status !== 'applied';
/** 아직 처리하지 않은 제안(수정·삭제·이름 바꾸기) */
export const isUnresolved = <U>(c: Change<U> | undefined): c is Proposal<U> => c !== undefined && c.status !== 'applied';
/** 작업 모드('제안만') 때문에 쌓은 제안인지(체크아웃 대기 제안이 아니라) */
export const isModeSuggestion = <U>(c: Change<U> | undefined): boolean => isProposedEdit(c) && c.reason === 'mode';
/** 비교 화면의 오른쪽 내용(반영한 수정은 편집기에 있으니 빈 글) */
export const proposedText = <U>(c: Change<U>): string => (isAppliedEdit(c) ? '' : c.proposed);

/** 반영한 수정의 저장 상태: 저장 전(편집기에만), 저장함, 버려짐(저장하지 않고 닫았거나 되돌림) */
export type SaveState = 'dirty' | 'saved' | 'discarded';

/** 반영한 수정의 저장 상태(수정이 아니면 undefined). docDirty: 편집기에 저장 안 된 변경이 있는지 */
export function saveStateOf<U>(c: Change<U>, docDirty: boolean): SaveState | undefined {
  if (!isAppliedEdit(c)) return undefined;
  if (docDirty) return 'dirty';
  return c.savedSinceEdit ? 'saved' : 'discarded';
}

/**
 * 자동 모드에서 저장해도 되는지(고치기 전에 본다). 저장하지 않은 내용이 없거나, 있어도 에이전트가 써 둔 그대로
 * (개발자가 고치지 않은 파일을 에이전트가 고침)면 된다. 개발자의 저장하지 않은 변경까지 저장하게 되는 경우는 저장하지 않는다.
 */
export function mayAutoSave<U>(c: Change<U> | undefined, docDirty: boolean, isAgentText: boolean): boolean {
  if (!docDirty) return true;
  return isAppliedEdit(c) && !c.dirtyAtStart && isAgentText;
}

/** 화면(변경 세트 목록)에 보내는 모양 */
export interface ChangeView {
  rel: string;
  status: ChangeStatus;
  isNew: boolean;
  kind: ChangeKind;
  to?: string;
  /** 작업 모드('제안만') 때문에 쌓은 제안 */
  suggested?: true;
  /** 편집기에 반영한 수정이 지금 저장된 상태인지 */
  saved?: boolean;
  /** 반영한 수정을 저장하지 않고 닫았거나 되돌림(디스크에 없음) */
  discarded?: true;
}

export function viewOf<U>(c: Change<U>, state: SaveState | undefined): ChangeView {
  return {
    rel: c.rel,
    status: c.status,
    isNew: c.isNew,
    kind: c.kind,
    ...(c.kind !== 'edit' && c.to ? { to: c.to } : {}),
    ...(isModeSuggestion(c) ? { suggested: true as const } : {}),
    ...(state ? { saved: state === 'saved' } : {}),
    ...(state === 'discarded' ? { discarded: true as const } : {}),
  };
}

const KIND_NAME: Record<Exclude<ChangeKind, 'edit'>, string> = { delete: '삭제', rename: '이름 바꾸기' };
export const kindName = (k: Exclude<ChangeKind, 'edit'>): string => KIND_NAME[k];

/** "삭제 제안" 같은 이름. 모델에게 주는 오류 글에 쓴다. */
export function proposalName<U>(c: Change<U>): string {
  return c.kind === 'edit' ? '수정 제안' : `${KIND_NAME[c.kind]} 제안`;
}

// ---------- 에이전트가 한 일 ----------

/**
 * 에이전트가 편집기에 바로 반영했다. 이미 반영한 수정이면 처음 원본은 그대로 두고 "저장 전"으로만 돌린다.
 * 그 밖에는(없음·끝난 삭제/이름 바꾸기) 새 기록. dirtyBefore: 고치기 전에 개발자가 저장하지 않은 변경이 있었는지.
 */
export function agentApplied<U>(
  cur: Change<U> | undefined,
  e: { rel: string; uri: U; before: string; isNew: boolean; dirtyBefore: boolean },
): AppliedEdit<U> {
  if (isAppliedEdit(cur)) return { ...cur, savedSinceEdit: false };
  return { rel: e.rel, uri: e.uri, kind: 'edit', status: 'applied', original: e.before, isNew: e.isNew, dirtyAtStart: e.dirtyBefore, savedSinceEdit: false };
}

/**
 * 에이전트가 수정 제안을 쌓았다. 이미 제안이 있으면 그 위에 이어 쌓는다(원본·디스크 기준은 처음 그대로,
 * '제안만' 표시는 한 번 붙으면 남는다). 없으면 새 제안이고, 이미 반영한 수정이 있으면 prev로 남긴다.
 * disk: 지금 디스크 내용(새 제안을 만들 때만 쓴다).
 */
export function agentProposed<U>(
  cur: Change<U> | undefined,
  e: { rel: string; uri: U; original: string; proposed: string; isNew: boolean; suggested: boolean; disk: () => Buffer | undefined },
): ProposedEdit<U> {
  if (isProposedEdit(cur)) return { ...cur, proposed: e.proposed, status: 'pending', reason: e.suggested ? 'mode' : cur.reason };
  return {
    rel: e.rel,
    uri: e.uri,
    kind: 'edit',
    status: 'pending',
    original: e.original,
    proposed: e.proposed,
    isNew: e.isNew,
    reason: e.suggested ? 'mode' : 'checkout',
    diskSnapshot: e.disk(),
    ...(isAppliedEdit(cur) ? { prev: cur } : {}),
  };
}

/** 에이전트가 삭제·이름 바꾸기를 제안했다. 이미 반영한 수정이 있으면 prev로 남긴다(버리면 되살린다). */
export function agentProposedOp<U>(
  cur: Change<U> | undefined,
  op: { rel: string; uri: U; kind: 'delete' | 'rename'; current: string; to?: string; toUri?: U; disk: Buffer | undefined },
): FileOp<U> {
  return {
    rel: op.rel,
    uri: op.uri,
    kind: op.kind,
    status: 'pending',
    original: op.current,
    proposed: op.kind === 'rename' ? op.current : '',
    isNew: false,
    ...(op.kind === 'rename' ? { to: op.to, toUri: op.toUri } : {}),
    diskSnapshot: op.disk,
    ...(isAppliedEdit(cur) ? { prev: cur } : {}),
  };
}

// ---------- 개발자가 한 일 ----------

/**
 * 개발자가 수정 제안을 적용해 편집기에 반영했다. 앞서 반영한 수정(prev)이 있으면 하나로 합친다:
 * 비교 화면의 원본은 처음 원본, 저장 판단도 처음 상태를 따른다.
 */
export function developerApplied<U>(c: ProposedEdit<U>, dirtyBefore: boolean): AppliedEdit<U> {
  const base = c.prev ?? { original: c.original, isNew: c.isNew, dirtyAtStart: dirtyBefore };
  return {
    rel: c.rel,
    uri: c.uri,
    kind: 'edit',
    status: 'applied',
    original: base.original,
    isNew: base.isNew,
    dirtyAtStart: base.dirtyAtStart,
    savedSinceEdit: false,
  };
}

/** 개발자가 새 파일 제안을 적용해 파일을 만들었다. */
export function developerCreated<U>(c: ProposedEdit<U>): AppliedEdit<U> {
  return { rel: c.rel, uri: c.uri, kind: 'edit', status: 'applied', original: c.original, isNew: c.isNew, dirtyAtStart: false, savedSinceEdit: false };
}

/** 적용하려 했지만 그사이 파일이 바뀌었다. */
export function conflicted<U, C extends Proposal<U>>(c: C): C {
  return { ...c, status: 'conflict' };
}

/** 삭제·이름 바꾸기를 끝냈다(목록에는 무엇을 했는지 남긴다). */
export function settled<U>(c: FileOp<U>): FileOp<U> {
  const { prev: _prev, diskSnapshot: _disk, ...rest } = c;
  return { ...rest, status: 'applied' };
}

/** 제안을 버렸다: 덮어 둔 반영 기록이 있으면 그것이 남고, 없으면 항목이 없어진다(undefined). */
export function discarded<U>(c: Proposal<U>): AppliedEdit<U> | undefined {
  return c.prev;
}

/** 반영한 수정을 저장했다. */
export function savedEdit<U>(c: AppliedEdit<U>): AppliedEdit<U> {
  return c.savedSinceEdit ? c : { ...c, savedSinceEdit: true };
}

// ---------- 되돌리기 ----------

/**
 * 질문 전으로 되돌릴 때 건너뛸 이유(없으면 되돌린다). current: 지금 항목, before: 그 질문 전의 항목,
 * hasText: 그 사이 에이전트가 편집기에 바로 고친 적이 있는지.
 */
export function rewindSkip<U>(current: Change<U> | undefined, before: Change<U> | undefined, hasText: boolean): string | undefined {
  if (current && current.status === 'applied' && current.kind !== 'edit') {
    // 개발자가 적용했거나 자동 모드가 바로 적용한 것. 지운 파일은 IDE의 휴지통·로컬 기록에 있다.
    const how = current.kind === 'delete' ? '휴지통이나 로컬 기록에서 되살리세요' : '이름을 직접 되돌리세요';
    return `이미 적용한 ${KIND_NAME[current.kind]}라 되돌리지 않았습니다(${how}).`;
  }
  if (!hasText && current?.status === 'applied' && before?.status !== 'applied') {
    return '개발자가 이미 적용한 제안이라 되돌리지 않았습니다(편집기에서 되돌리세요).';
  }
  return undefined;
}
