// 규격 문서(docs/webview-protocol.md, docs/server-spec.md)를 읽는 시험 도우미. 단위·통합 시험이 같이 쓴다.
import * as fs from 'node:fs';
import * as path from 'node:path';

/** 규격 문서의 "화면 → 호스트" 표에 있는 메시지 이름(`a` / `b` 처럼 한 줄에 둘인 것도) */
export function panelToHostTypes(root: string): string[] {
  const doc = fs.readFileSync(path.join(root, 'docs/webview-protocol.md'), 'utf8');
  const section = doc.slice(doc.indexOf('## 화면 → 호스트'), doc.indexOf('## 호스트 → 화면'));
  const out: string[] = [];
  for (const line of section.split('\n')) {
    const first = line.match(/^\| ([^|]+) \|/)?.[1] ?? '';
    for (const m of first.matchAll(/`([a-zA-Z]+)`/g)) out.push(m[1]);
  }
  return out;
}

// ---------- 서버 규격(docs/server-spec.md) ----------

/** 서버 규격 문서 전체 */
export function serverSpecText(root: string): string {
  return fs.readFileSync(path.join(root, 'docs/server-spec.md'), 'utf8');
}

/** `heading`으로 시작하는 줄부터 같은 깊이의 다음 제목 전까지 */
function sectionOf(doc: string, heading: string): string {
  const start = doc.split('\n').findIndex((l) => l.startsWith(heading));
  if (start < 0) throw new Error(`규격 문서에 "${heading}" 제목이 없음`);
  const depth = heading.match(/^#+/)?.[0] ?? '##';
  const lines = doc.split('\n').slice(start + 1);
  const end = lines.findIndex((l) => new RegExp(`^#{1,${depth.length}} `).test(l));
  return lines.slice(0, end < 0 ? undefined : end).join('\n');
}

/** 표의 첫 칸에 든 `이름`들(머리줄 아래) */
function firstColumnNames(section: string): string[] {
  const out: string[] = [];
  for (const line of section.split('\n')) {
    const m = line.match(/^\| `([^`]+)` \|/);
    if (m) out.push(m[1]);
  }
  return out;
}

/** 9장 "툴 이름" 표의 툴 이름 */
export function serverSpecToolNames(root: string): string[] {
  return firstColumnNames(sectionOf(serverSpecText(root), '## 9. 툴 이름'));
}

/** 5장 "응답 키" 표의 키 */
export function remoteConfigTableKeys(root: string): string[] {
  return firstColumnNames(sectionOf(serverSpecText(root), '### 응답 키'));
}

/** `<!-- 원격 설정 예시 -->` 바로 뒤의 json 블록들 */
export function remoteConfigExamples(root: string): unknown[] {
  return [...serverSpecText(root).matchAll(/<!-- 원격 설정 예시 -->\n```json\n([\s\S]*?)\n```/g)].map((m) => JSON.parse(m[1]));
}
