// 질문에 붙인 파일(@첨부)과 현재 파일 정보를 질문 앞에 붙인다. IDE에 의존하지 않는다.

import { numberLines } from './textEdit';

export const ATTACH_MAX_FILES = 10;

export interface Attachment {
  /** 워크스페이스 기준 경로 */
  path: string;
  /** 줄 번호를 붙인 내용(read_file과 같은 형식) */
  body: string;
  /** 길어서 앞부분만 넣었는지 */
  truncated: boolean;
}

/**
 * 파일 내용 → 첨부. read_file과 같은 줄 번호 형식으로, maxChars를 넘으면 줄 단위로 앞부분만 넣는다.
 */
export function makeAttachment(path: string, text: string, maxChars: number): Attachment {
  const numbered = numberLines(text, 1, Number.MAX_SAFE_INTEGER);
  if (numbered.length <= maxChars) return { path, body: numbered, truncated: false };
  const cut = numbered.lastIndexOf('\n', maxChars);
  const head = numbered.slice(0, cut > 0 ? cut : maxChars);
  const shown = head.split('\n').length;
  return {
    path,
    body: `${head}\n(파일이 길어 앞 ${shown}줄만 붙였습니다. 나머지는 read_file의 offset으로 읽으세요.)`,
    truncated: true,
  };
}

/** 모델에게 보낼 "첨부 파일" 문단 */
export function formatAttachments(files: Attachment[]): string {
  const lines = ['[첨부 파일] 사용자가 질문에 직접 붙인 파일입니다. 줄 번호는 read_file과 같으니, 이미 붙은 내용은 다시 읽지 않아도 됩니다.'];
  for (const f of files) lines.push('', `### ${f.path}`, f.body);
  return lines.join('\n');
}

/** 질문 앞에 문단들(현재 파일 정보, 첨부 파일)을 붙인다. 붙일 것이 없으면 질문 그대로. */
export function composeQuestion(question: string, parts: Array<string | undefined | null | false>): string {
  const blocks = parts.filter((p): p is string => typeof p === 'string' && p.length > 0);
  return blocks.length ? `${blocks.join('\n\n')}\n\n[질문]\n${question}` : question;
}

/** 대화 압축 때 기록에 남길 한 줄(파일 내용은 남기지 않는다) */
export function attachmentsNote(paths: string[]): string {
  return `(질문에 붙인 파일: ${paths.join(', ')})`;
}
