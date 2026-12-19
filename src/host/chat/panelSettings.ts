import { errorText } from '../../core/async';
import { v1Url } from '../../core/llm';
import type { MessageRouter } from '../../core/messageRouter';
import { isSettingsQuery, type LocalConfig } from '../config';
import { diagnose, formatDiagnosis } from '../diagnose';
import type { Ide } from '../ide';
import type { PanelPort } from './panelPort';
import type { ChatFeature } from './state';

/** 패널의 설정·연결 부분: 답변 머리 이름·그림, 대화 압축 스위치, 설정·토큰 열기, 연결 확인 */
export class PanelSettings implements ChatFeature {
  constructor(
    private readonly port: PanelPort,
    private readonly ide: Ide,
    private readonly config: LocalConfig,
    private readonly hasSession: () => boolean,
  ) {}

  register(router: MessageRouter): void {
    router
      .on('setCompression', (m) => (typeof m.on === 'boolean' ? this.setCompression(m.on) : undefined))
      .on('setToken', () => this.ide.tokens.signIn())
      // 화면이 특정 설정을 가리키면 그 설정을 연다(우리 설정만).
      .on('openSettings', (m) => this.ide.workbench.openSettings(isSettingsQuery(m.query) ? m.query : 'codeAgent'))
      .on('diagnose', () => this.runDiagnosis());
  }

  /** 대화 압축 설정(패널 스위치와 같은 값) */
  compression(): boolean {
    return this.config.settings().conversationCompression;
  }

  /** 답변 머리의 이름·그림(설정 agentName, agentAvatar) */
  postAgent(): void {
    const { agentName, agentAvatar } = this.config.settings();
    this.port.post({ type: 'agent', name: agentName, avatar: agentAvatar });
  }

  postCompression(): void {
    this.port.post({ type: 'compression', on: this.compression() });
  }

  /** 설정(codeAgent.conversationCompression)이 바뀌었을 때. 대화 중이면 다음 질문부터라고 알린다. */
  compressionChanged(): void {
    const on = this.compression();
    this.port.post({ type: 'compression', on });
    if (!this.hasSession()) return;
    this.port.notice(
      on
        ? '대화 압축을 켰습니다. 다음 질문부터 지난 턴은 질문과 요약만 보냅니다.'
        : '대화 압축을 껐습니다. 다음 질문부터 지난 대화를 모두 보냅니다(이미 요약한 턴은 요약 그대로).',
    );
  }

  /** 패널 스위치. 설정을 바꾼다(어디에 쓸지는 IDE가 정한다). 바뀐 값은 compressionChanged로 돌아온다. */
  private setCompression(on: boolean): Promise<void> {
    return this.config.store.update('conversationCompression', on);
  }

  /** 패널의 "연결 확인" 버튼. 설정한 주소마다 DNS → TCP → https → fetch 순서로 확인한다(빈 주소는 건너뜀). */
  private async runDiagnosis(): Promise<void> {
    let e;
    try {
      e = this.config.endpoints();
    } catch (err) {
      this.port.post({ type: 'diag', text: errorText(err) });
      return;
    }
    if (!e.llmUrl) {
      this.port.post({ type: 'diag', text: 'LLM API 주소(codeAgent.llmUrl)가 비어 있어 확인할 곳이 없습니다.' });
      return;
    }
    const targets: Array<[string, string]> = [['LLM API', v1Url(e.llmUrl, 'models')]];
    if (e.configUrl) targets.push(['원격 설정', e.configUrl]);
    if (e.skillsUrl) targets.push(['스킬', e.skillsUrl]);
    if (e.mcpUrl) targets.push(['MCP', e.mcpUrl]);
    const parts: string[] = [];
    const { log } = this.ide;
    for (const [name, url] of targets) {
      log.info(`연결 확인 시작: ${name} ${url}`);
      parts.push(`연결 확인(${name}): ${url}\n${formatDiagnosis(await diagnose(url, this.ide.networkNotes()))}`);
    }
    const text = parts.join('\n\n');
    for (const line of text.split('\n')) log.info(line);
    this.port.post({ type: 'diag', text });
  }
}
