// 사이드카의 파일 찾기: IDE에 묻지 않고 디스크를 직접 훑는다(파일 수만 개를 메시지로 주고받지 않으려고).
// VS Code의 findFiles처럼 형상관리 메타데이터 폴더는 건너뛴다. 링크는 따라가지 않는다(워크스페이스 밖으로 나가거나 돌지 않게).
import * as fs from 'node:fs';
import * as path from 'node:path';
import { globToRegExp } from '../core/glob';
import type { FileSearch } from '../host/ide';

/** 늘 건너뛰는 폴더(VS Code files.exclude 기본값과 같은 것) */
const SKIP_DIRS = new Set(['.git', '.svn', '.hg', 'CVS']);
const SKIP_FILES = new Set(['.DS_Store', 'Thumbs.db']);

/** glob → 정규식(base 기준 상대 경로, / 구분). 파일 찾기는 대소문자를 가린다. */
function matcher(glob: string): RegExp {
  return new RegExp(globToRegExp(glob.replace(/\\/g, '/')).source);
}

export function createFileSearch(): FileSearch {
  return {
    async find(base, include, exclude, max) {
      const inc = matcher(include);
      const exc = exclude ? matcher(exclude) : undefined;
      const out: string[] = [];
      // 넓게(폴더 순서대로) 훑는다. 아주 큰 폴더에서도 이벤트 루프를 오래 막지 않게 폴더마다 한 번 쉰다.
      const queue: string[] = [''];
      while (queue.length && out.length < max) {
        const rel = queue.shift()!;
        let entries: fs.Dirent[];
        try {
          entries = await fs.promises.readdir(path.join(base, rel), { withFileTypes: true });
        } catch {
          continue;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const e of entries) {
          const childRel = rel ? `${rel}/${e.name}` : e.name;
          if (e.isDirectory()) {
            if (!SKIP_DIRS.has(e.name) && !(exc && exc.test(`${childRel}/`))) queue.push(childRel);
            continue;
          }
          if (!e.isFile() || SKIP_FILES.has(e.name)) continue;
          if (!inc.test(childRel) || (exc && exc.test(childRel))) continue;
          out.push(path.join(base, childRel));
          if (out.length >= max) break;
        }
      }
      return out;
    },
  };
}
