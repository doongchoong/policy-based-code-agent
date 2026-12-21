// 작업 모드의 판단. 값을 받아 할 일만 돌려주는 순수 함수만 둔다(파일을 고치고 저장하는 일은 IDE 쪽 툴이 한다).
// 모드 규칙을 바꿀 때는 여기만 고치고, 이 파일의 결정 표 시험(test/structure.test.ts)을 같이 고친다.

/**
 * 작업 모드. 뒤로 갈수록 개발자 확인 없이 더 많이 한다.
 * suggest: 파일을 건드리지 않고 고칠 내용을 모두 변경 세트에 제안으로 쌓는다
 * review : 편집기에 반영하고 저장은 개발자가 한다(읽기 전용 파일은 체크아웃 카드의 버튼으로 이어 감)
 * auto   : 편집기에 반영하고 바로 저장한다(읽기 전용 파일은 체크아웃된 것을 알아채면 바로 이어 감)
 * 삭제·이름 바꾸기는 자동 모드에서만 바로 적용하고(applyFileOpNow), 다른 모드에서는 제안으로 쌓는다.
 */
export const EDIT_MODES = ['suggest', 'review', 'auto'] as const;
export type EditMode = (typeof EDIT_MODES)[number];
export const isEditMode = (v: unknown): v is EditMode => typeof v === 'string' && (EDIT_MODES as readonly string[]).includes(v);

/** 정책(원격 설정)이 정한 작업 모드: forced면 그 모드로 고정, max면 그 모드까지만 */
export interface EditPolicy {
  forced?: EditMode;
  max?: EditMode;
}

/** 개발자가 고른 모드에 정책을 씌운 실제 모드 */
export function effectiveEditMode(chosen: EditMode, policy?: EditPolicy): EditMode {
  if (policy?.forced) return policy.forced;
  if (policy?.max && EDIT_MODES.indexOf(chosen) > EDIT_MODES.indexOf(policy.max)) return policy.max;
  return chosen;
}

// ---------- 고치기 ----------

/** 파일 하나를 고치려 할 때 알고 있는 것 */
export interface EditFacts {
  mode: EditMode;
  /** 쓰기 가능한지(형상관리에서 체크아웃했는지) */
  writable: boolean;
  /** 이 대화에서 개발자가 '제안으로만 받기'를 고른 파일인지 */
  suggestOnly: boolean;
}

/**
 * 있는 파일을 고치기 전에 할 일.
 * suggest: 파일은 그대로 두고 변경 세트에 제안으로('제안만' 모드)
 * checkout: 읽기 전용이라 체크아웃부터 요청(기다린 뒤 afterCheckout으로 다시 정한다)
 * pending: 읽기 전용인데 '제안으로만 받기'를 고른 파일(체크아웃 대기 제안으로)
 * apply: 편집기에 바로 반영(저장은 saveAfterApply)
 */
export type EditStep = 'suggest' | 'checkout' | 'pending' | 'apply';

export function decideEdit(f: EditFacts): EditStep {
  if (f.mode === 'suggest') return 'suggest';
  if (f.writable) return 'apply';
  return f.suggestOnly ? 'pending' : 'checkout';
}

/** 체크아웃을 기다린 뒤(또는 기다리지 않은 읽기 전용 파일): 기다리는 동안 모드가 바뀌었을 수 있어 지금 모드로 다시 정한다. */
export function afterCheckout(mode: EditMode, writable: boolean): 'suggest' | 'pending' | 'apply' {
  if (mode === 'suggest') return 'suggest';
  return writable ? 'apply' : 'pending';
}

/** 새 파일: '제안만'이면 만들지 않고 제안으로, 아니면 만든다(저장은 saveAfterApply). */
export const decideCreate = (mode: EditMode): 'suggest' | 'create' => (mode === 'suggest' ? 'suggest' : 'create');

/** 반영한 뒤 저장까지 할지(자동 모드). 개발자가 저장하지 않은 변경이 있던 파일인지는 변경 세트가 따로 본다. */
export const saveAfterApply = (mode: EditMode): boolean => mode === 'auto';

/**
 * 삭제·이름 바꾸기를 바로 적용할지(자동 모드). 아니면 변경 세트에 제안으로 쌓아 개발자가 적용한다.
 * 바로 적용해도 읽기 전용(형상관리 대상) 파일은 지우거나 옮기지 않고 제안으로 남는다(변경 세트의 apply가 정함).
 */
export const applyFileOpNow = (mode: EditMode): boolean => mode === 'auto';

/** 이미 쌓인 제안에 이어 고칠 때, 그 제안이 '제안만' 모드의 제안인지(체크아웃 대기 제안이 아니라) */
export const stacksAsSuggestion = (wasSuggested: boolean | undefined, mode: EditMode): boolean => wasSuggested === true || mode === 'suggest';

// ---------- 체크아웃 기다리기 ----------

/**
 * 체크아웃을 기다리는 동안 1초마다: 끝낼지. 자동 모드로 시작했거나 기다리는 중에 자동으로 바꿨으면 쓰기 가능해진 것을 알아채고,
 * '제안만'으로 바꿨으면 더 기다리지 않는다. undefined면 계속 기다린다.
 */
export function checkoutWatch(startMode: EditMode, nowMode: EditMode, allWritable: boolean): 'detected' | 'suggest' | undefined {
  if (nowMode === 'suggest') return 'suggest';
  return (startMode === 'auto' || nowMode === 'auto') && allWritable ? 'detected' : undefined;
}

/**
 * 체크아웃 요청에 답을 받은 뒤.
 * stop: 모드를 '제안만'으로 바꿔서 끝남(이 대화의 "제안으로만 받기"로 남기지 않는다. 다시 바꾸면 그때 체크아웃을 요청한다)
 * retry: 체크아웃했다고 함(아직 읽기 전용인 파일이 남았으면 다시 요청)
 * suggestOnly: "제안으로만 받기"·시간 초과(이 대화에서는 다시 묻지 않고 제안으로)
 */
export function checkoutOutcome(answer: string, nowMode: EditMode): 'stop' | 'retry' | 'suggestOnly' {
  if (nowMode === 'suggest') return 'stop';
  return answer === 'continue' || answer === 'detected' ? 'retry' : 'suggestOnly';
}
