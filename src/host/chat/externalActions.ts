import * as path from 'node:path';
import { errorText } from '../../core/async';
import type { MessageRouter } from '../../core/messageRouter';
import { PathError, type PathGuard } from '../../core/pathGuard';
import type { Folder, Ide } from '../ide';
import type { ChatFeature } from './state';

/** 화면에서 복사할 수 있는 글의 최대 길이 */
const COPY_MAX = 1_000_000;

/** 답변 속 링크·파일 참조 열기와 복사(패널 밖 IDE에서 하는 일) */
export class ExternalActions implements ChatFeature {
  constructor(
    private readonly ide: Ide,
    private readonly folder: () => Folder | undefined,
    private readonly guardFor: (folder: Folder) => PathGuard,
  ) {}

  register(router: MessageRouter): void {
    router
      .on('openLink', (m) => this.openLink(String(m.url ?? '')))
      .on('openFile', (m) => this.openFile(String(m.path ?? ''), typeof m.line === 'number' ? m.line : undefined))
      .on('copy', (m) => (typeof m.text === 'string' ? this.ide.workbench.copy(m.text.slice(0, COPY_MAX)) : undefined));
  }

  /** 답변 속 링크. http/https/mailto만 연다(VS Code는 외부 사이트면 한 번 더 묻는다). */
  private async openLink(url: string): Promise<void> {
    if (!/^(https?:\/\/|mailto:)/i.test(url)) {
      this.ide.log.warn(`열지 않은 링크: ${url.slice(0, 200)}`);
      return;
    }
    await this.ide.workbench.openExternal(url);
  }

  /**
   * 답변 속 파일 참조(`src/A.java:12`). 워크스페이스 안, 막힌 경로가 아닌 파일만 연다.
   * 경로 없이 파일 이름만 오면 워크스페이스에서 찾아 하나일 때 연다.
   */
  private async openFile(input: string, line?: number): Promise<void> {
    const folder = this.folder();
    if (!folder || !input) return;
    const guard = this.guardFor(folder);
    const { workbench } = this.ide;
    try {
      let target = guard.resolve(input);
      if (!target.exists && !input.includes('/')) {
        const found = await this.ide.files.find(folder.root, `**/${input}`, '**/{node_modules,.git,target,build,out,dist,bin}/**', 2);
        if (found.length === 1) target = guard.resolve(path.relative(folder.root, found[0]));
        else if (found.length > 1) {
          workbench.info(`${input} 파일이 여러 개입니다. 경로를 포함해 물어보세요.`);
          return;
        }
      }
      if (!target.exists) {
        workbench.warn(`파일이 없습니다: ${input}`);
        return;
      }
      await workbench.open({ file: target.abs }, { preview: true, ...(line && line > 0 ? { line } : {}) });
    } catch (e) {
      if (e instanceof PathError) workbench.warn(e.message);
      else this.ide.log.error(`파일 열기 실패 ${input}: ${errorText(e)}`);
    }
  }
}
