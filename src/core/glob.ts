// 막을 경로 목록(blockedPaths)을 검사하는 작은 glob 매처.
// 지원: ** (0개 이상의 디렉터리), * (슬래시 제외 0글자 이상), ? (한 글자), {a,b} (리터럴 대안)
// 우회를 막기 위해 대소문자를 구분하지 않는다(macOS·Windows 파일시스템은 대소문자를 가리지 않음).

function escapeRe(s: string): string {
  return s.replace(/[.+^${}()|[\]\\*?]/g, '\\$&');
}

export function globToRegExp(glob: string): RegExp {
  let re = '';
  let i = 0;
  while (i < glob.length) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        const atSegmentStart = i === 0 || glob[i - 1] === '/';
        const next = glob[i + 2];
        if (atSegmentStart && next === '/') {
          re += '(?:.*/)?';
          i += 3;
          continue;
        }
        re += '.*';
        i += 2;
        continue;
      }
      re += '[^/]*';
      i++;
      continue;
    }
    if (c === '?') {
      re += '[^/]';
      i++;
      continue;
    }
    if (c === '{') {
      const end = glob.indexOf('}', i);
      if (end > i) {
        const alternatives = glob.slice(i + 1, end).split(',').map(escapeRe);
        re += `(?:${alternatives.join('|')})`;
        i = end + 1;
        continue;
      }
    }
    re += escapeRe(c);
    i++;
  }
  return new RegExp(`^${re}$`, 'i');
}

/** 슬래시가 없는 패턴(예: "*.pem")은 어느 디렉터리에 있든 맞도록 "**\/"를 붙인다. */
export function compileGlobs(globs: string[]): RegExp[] {
  return globs
    .map((g) => g.trim())
    .filter(Boolean)
    .map((g) => globToRegExp(g.includes('/') ? g : `**/${g}`));
}
