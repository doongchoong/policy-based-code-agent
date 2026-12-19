// open_file: 개발자가 열어 달라고 한 파일·위치를 편집기에 띄운다. IDE에 의존하지 않는다.
// 툴의 이름·설명·결과 글은 여기서 정하고, 실제로 여는 일은 IDE가 EditorOpener로 한다
// (VS Code: showTextDocument — src/vsc/openFile.ts, 이클립스: IDE.openEditor + 줄 이동).
// 화면만 바꾸고 파일 내용은 바꾸지 않는다. 하위 에이전트에게는 주지 않는다(readOnly가 아님).
import type { Tool } from './agent';

export interface OpenedFile {
  /** 워크스페이스 기준 상대 경로 */
  path: string;
  /** 실제로 옮겨 간 줄(1부터). 줄을 주지 않았으면 undefined */
  line?: number;
  lineCount: number;
  /** 그 줄의 내용(모델이 맞는 곳을 열었는지 확인하게) */
  text?: string;
}

export interface EditorOpener {
  /**
   * 경로를 확인하고(밖·막힌 경로, 없는 파일, 폴더, 바이너리면 오류) 편집기에 연다.
   * line(1부터)이 있으면 그 줄로 옮기되 파일 줄 수 안으로 맞춘다. 채팅 입력창의 포커스는 빼앗지 않는다.
   */
  open(path: string, line: number | undefined, signal: AbortSignal): Promise<OpenedFile>;
}

export const OPEN_FILE_TOOL = 'open_file';
const TEXT_MAX = 200;

export function createOpenFileTool(opener: EditorOpener): Tool {
  return {
    name: OPEN_FILE_TOOL,
    description:
      '개발자가 파일이나 위치를 열어 달라고 할 때(예: "OrderService 열어줘", "그 정의 열어줘") 편집기에 그 파일을 열고 line 줄로 옮긴다. 경로를 모르면 먼저 찾아서 연다. 파일 내용은 돌려주지 않으니 읽으려면 read_file을 쓴다. 개발자가 열어 달라고 하지 않았으면 쓰지 않는다.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '워크스페이스 기준 상대 경로' },
        line: { type: 'integer', minimum: 1, description: '옮겨 갈 줄(1부터). 없으면 파일 처음' },
      },
      required: ['path'],
    },
    async run(args, signal) {
      const path = typeof args.path === 'string' ? args.path.trim() : '';
      if (!path) throw new Error('path 인자(문자열)가 필요합니다.');
      const line = args.line;
      if (line !== undefined && line !== null && !(typeof line === 'number' && Number.isInteger(line) && line >= 1)) {
        throw new Error('line 인자는 1부터 시작하는 줄 번호여야 합니다.');
      }
      const asked = typeof line === 'number' ? line : undefined;
      const r = await opener.open(path, asked, signal);
      if (r.line === undefined) return `편집기에 열었습니다: ${r.path} (${r.lineCount}줄)`;
      const t = (r.text ?? '').trim();
      const shown = t.length > TEXT_MAX ? `${t.slice(0, TEXT_MAX)}…` : t;
      const moved = asked !== undefined && asked !== r.line ? ` (${asked}번째 줄이 없어 마지막 줄로 옮김)` : '';
      return `편집기에 열었습니다: ${r.path}:${r.line}${moved}\n${r.line}: ${shown}`;
    },
  };
}
