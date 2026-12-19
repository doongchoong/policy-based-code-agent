import * as vscode from 'vscode';
import type { MessageRouter } from '../../core/messageRouter';
import { effectiveEditMode, isEditMode, type EditMode, type EditPolicy } from '../../core/policy/edit';
import { localSettings } from '../config';
import type { PanelPort } from './panelPort';
import type { ChatFeature } from './state';

/** 작업 모드의 화면 이름(패널 media/chat.js의 이름과 같게) */
const EDIT_MODE_NAME: Record<EditMode, string> = { suggest: '제안만', review: '검토', auto: '자동' };
/** 알림 문구용: 모드 이름에 맞는 조사를 붙인다('검토'로, '자동'으로 / '검토'를, '자동'을). */
const EDIT_MODE_TO: Record<EditMode, string> = { suggest: "'제안만'으로", review: "'검토'로", auto: "'자동'으로" };
const EDIT_MODE_OBJ: Record<EditMode, string> = { suggest: "'제안만'을", review: "'검토'를", auto: "'자동'을" };

/**
 * 작업 모드 칩과 알림. 개발자가 고른 모드(로컬 설정)에 마지막으로 받은 정책을 씌운 값이 지금 모드다.
 * 무엇을 할지(고치기·체크아웃·저장)는 core/policy/edit의 결정 표가 정하고, 여기는 보여 주고 설정을 바꾸기만 한다.
 */
export class EditModeView implements ChatFeature {
  /** 마지막으로 받은 원격 설정의 작업 모드 정책. 대화를 시작하기 전에는 모른다 */
  private policy?: EditPolicy;
  /** 마지막 대화에서 모델이 파일을 고칠 수 있었는지(edit_file·write_file을 허용했는지). 모르면 undefined */
  private canEdit?: boolean;

  constructor(
    private readonly port: PanelPort,
    private readonly hasSession: () => boolean,
  ) {}

  register(router: MessageRouter): void {
    router.on('setEditMode', (m) => (isEditMode(m.mode) ? this.set(m.mode) : undefined));
  }

  /** 지금 작업 모드 */
  current(): EditMode {
    return effectiveEditMode(localSettings().editMode, this.policy);
  }

  /** 패널의 작업 모드 표시. forced·max가 있으면 정책이 정한 것이라 그 밖의 모드는 고를 수 없게 보여 준다. */
  post(): void {
    const p = this.policy;
    this.port.post({
      type: 'editMode',
      mode: this.current(),
      chosen: localSettings().editMode,
      ...(p?.forced ? { forced: p.forced } : {}),
      ...(p?.max ? { max: p.max } : {}),
      ...(this.canEdit === false ? { editable: false } : {}),
    });
  }

  /** 설정(codeAgent.editMode)이 바뀌었을 때. 대화 중이면 다음 편집부터 적용된다고 알린다. */
  settingChanged(): void {
    this.post();
    if (!this.hasSession()) return;
    const mode = this.current();
    const chosen = localSettings().editMode;
    this.port.notice(
      mode === chosen
        ? `작업 모드를 ${EDIT_MODE_TO[mode]} 바꿨습니다. 다음 편집부터 적용됩니다.`
        : `작업 모드로 ${EDIT_MODE_OBJ[chosen]} 골랐지만 정책에 따라 ${EDIT_MODE_TO[mode]} 동작합니다.`,
    );
  }

  /** 대화를 시작할 때 받은 정책을 씌운다. 그 전의 모드를 돌려준다(툴이 정해진 뒤 sessionTools에 넘긴다). */
  adoptPolicy(policy: EditPolicy | undefined): EditMode {
    const before = this.current();
    this.policy = policy;
    return before;
  }

  /** 대화의 툴이 정해진 뒤: 고칠 수 있는 툴이 없으면 칩을 숨기고, 정책 때문에 고른 모드와 다르게 동작하게 됐으면 알린다. */
  sessionTools(canEdit: boolean, before: EditMode): void {
    this.canEdit = canEdit;
    this.post();
    const now = this.current();
    const chosen = localSettings().editMode;
    if (canEdit && now !== before && now !== chosen) {
      this.port.notice(`정책에 따라 작업 모드가 ${EDIT_MODE_TO[now]} 동작합니다(고른 모드: '${EDIT_MODE_NAME[chosen]}').`);
    }
  }

  /** 패널에서 작업 모드를 고르면: 설정이 워크스페이스에 들어 있으면 거기를, 아니면 사용자 설정을 바꾼다. */
  private async set(mode: EditMode): Promise<void> {
    const s = vscode.workspace.getConfiguration('codeAgent');
    const target =
      s.inspect<string>('editMode')?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
    await s.update('editMode', mode, target);
  }
}
