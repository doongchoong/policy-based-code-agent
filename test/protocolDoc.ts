// 규격 문서(docs/webview-protocol.md, docs/server-spec.md, docs/server-api.md)를 읽는 시험 도우미. 단위·통합 시험이 같이 쓴다.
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

/** 6장 "응답 키" 표의 키 */
export function remoteConfigTableKeys(root: string): string[] {
  return firstColumnNames(sectionOf(serverSpecText(root), '### 응답 키'));
}

/** `<!-- 원격 설정 예시 -->` 바로 뒤의 json 블록들(서버 규격과 API 명세 두 문서) */
export function remoteConfigExamples(root: string): unknown[] {
  return [serverSpecText(root), serverApiText(root)].flatMap((doc) => markedBlocks(doc, '원격 설정 예시').map((b) => JSON.parse(b)));
}

// ---------- 서버 API 명세(docs/server-api.md) ----------

/** 서버 API 명세 전체 */
export function serverApiText(root: string): string {
  return fs.readFileSync(path.join(root, 'docs/server-api.md'), 'utf8');
}

/** `<!-- 표시 -->` 바로 뒤의 코드 블록 본문들(언어 이름은 무엇이든, 목록 안에서 들여 써도 됨) */
export function markedBlocks(doc: string, mark: string): string[] {
  const esc = mark.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const fence = '```';
  return [...doc.matchAll(new RegExp(`<!-- ${esc} -->\\n[ ]*${fence}[a-z]*\\n([\\s\\S]*?)\\n[ ]*${fence}`, 'g'))].map((m) => m[1]);
}

/** `<!-- 원격 설정 형식 표 -->` 뒤 표: 형식 칸 → 그 줄의 `키`들 */
export function remoteConfigFormatTable(root: string): Array<{ format: string; keys: string[] }> {
  const doc = serverApiText(root);
  const start = doc.indexOf('<!-- 원격 설정 형식 표 -->');
  if (start < 0) throw new Error('API 명세에 원격 설정 형식 표가 없음');
  const out: Array<{ format: string; keys: string[] }> = [];
  for (const line of doc.slice(start).split('\n').slice(1)) {
    const t = line.trim();
    if (!t.startsWith('|')) {
      if (out.length) break;
      continue;
    }
    const cells = t.split('|').slice(1, -1).map((c) => c.trim());
    if (cells.length !== 2 || cells[0] === '형식' || /^-+$/.test(cells[0])) continue;
    out.push({ format: cells[0], keys: [...cells[1].matchAll(/`([^`]+)`/g)].map((m) => m[1]) });
  }
  return out;
}
