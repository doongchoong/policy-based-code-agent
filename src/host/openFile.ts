// open_file의 호스트 쪽: 경로를 검사하고 IDE 편집기에 연다. 툴 형식은 src/core/openFile.ts가 정한다.
import * as fs from 'node:fs';
import type { EditorOpener, OpenedFile } from '../core/openFile';
import type { PathGuard } from '../core/pathGuard';
import type { Documents, Workbench } from './ide';
import { looksBinary } from './tools';

export class HostEditorOpener implements EditorOpener {
  constructor(
    private readonly guard: PathGuard,
    private readonly docs: Documents,
    private readonly workbench: Workbench,
  ) {}

  async open(path: string, line: number | undefined): Promise<OpenedFile> {
    // 워크스페이스 밖·막힌 경로는 여기서 PathError로 거절된다.
    const r = this.guard.resolve(path);
    if (!r.exists) throw new Error(`파일이 없습니다: ${r.rel}`);
    if (fs.statSync(r.abs).isDirectory()) throw new Error(`디렉터리입니다: ${r.rel}`);
    if (looksBinary(r.abs)) throw new Error(`바이너리 파일이라 열지 않습니다: ${r.rel}`);
    const lines = (await this.docs.read(r.abs)).split(/\r\n|\r|\n/);
    const ln = line === undefined ? undefined : Math.min(Math.max(line, 1), lines.length);
    // 채팅 입력창의 포커스는 그대로 두고 편집기만 보여 준다.
    await this.workbench.open({ file: r.abs }, { line: ln, preview: true, preserveFocus: true });
    return {
      path: r.rel,
      lineCount: lines.length,
      ...(ln !== undefined ? { line: ln, text: lines[ln - 1] } : {}),
    };
  }
}
