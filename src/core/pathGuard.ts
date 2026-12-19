import * as fs from 'node:fs';
import * as path from 'node:path';
import { compileGlobs } from './glob';

export class PathError extends Error {}

export interface ResolvedPath {
  /**
   * 워크스페이스를 연 경로 기준의 절대 경로(파일을 열고 고칠 때 쓴다).
   * realpath를 그대로 쓰면 워크스페이스 경로에 심볼릭 링크가 끼어 있을 때(macOS의 /var → /private/var 등)
   * 개발자가 열어 둔 편집기와 다른 문서가 열린다.
   */
  abs: string;
  /** 워크스페이스 기준 상대 경로(슬래시 구분). 루트 자체는 "." */
  rel: string;
  exists: boolean;
}

/**
 * 모델이 넘긴 경로를 realpath로 풀어 워크스페이스 안인지, 막힌 경로가 아닌지 확인한다.
 * ../, 절대경로, 심볼릭 링크로 밖을 가리키는 경우를 모두 막는다.
 */
export class PathGuard {
  /** realpath로 푼 워크스페이스 루트(포함 여부 검사용) */
  readonly root: string;
  /** 워크스페이스를 연 그대로의 루트(돌려줄 경로용) */
  readonly base: string;
  private readonly blocked: RegExp[];

  constructor(root: string, blockedGlobs: string[]) {
    this.base = path.resolve(root);
    this.root = fs.realpathSync.native(root);
    this.blocked = compileGlobs(blockedGlobs);
  }

  resolve(input: string): ResolvedPath {
    if (typeof input !== 'string' || !input.trim()) throw new PathError('path가 비어 있습니다.');
    if (input.includes('\0')) throw new PathError('경로에 쓸 수 없는 문자가 있습니다.');

    const candidate = path.resolve(this.root, input.trim());

    // 아직 없는 파일(write_file)도 다룰 수 있도록, 실제로 있는 가장 가까운 상위 경로까지 realpath로 푼다.
    let existing = candidate;
    const rest: string[] = [];
    while (!lexists(existing)) {
      const parent = path.dirname(existing);
      if (parent === existing) break;
      rest.unshift(path.basename(existing));
      existing = parent;
    }
    let realExisting: string;
    try {
      realExisting = fs.realpathSync.native(existing);
    } catch {
      // 대상이 없는 심볼릭 링크 등
      throw new PathError(`경로를 확인할 수 없습니다: ${input}`);
    }
    const real = rest.length ? path.join(realExisting, ...rest) : realExisting;

    const relNative = path.relative(this.root, real);
    if (relNative === '..' || relNative.startsWith(`..${path.sep}`) || path.isAbsolute(relNative)) {
      throw new PathError(`워크스페이스 밖 경로에는 접근할 수 없습니다: ${input}`);
    }
    const rel = relNative.split(path.sep).join('/') || '.';
    if (rel !== '.' && this.isBlocked(rel)) throw new PathError(`접근이 막힌 경로입니다: ${rel}`);
    return { abs: relNative ? path.join(this.base, relNative) : this.base, rel, exists: rest.length === 0 };
  }

  isBlocked(rel: string): boolean {
    return this.blocked.some((re) => re.test(rel));
  }
}

function lexists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}
