// 규격 문서(docs/webview-protocol.md)를 읽는 시험 도우미. 단위·통합 시험이 같이 쓴다.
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
