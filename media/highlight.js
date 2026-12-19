// @ts-check
// 코드 하이라이터. IDE에 의존하지 않는다(VS Code 웹뷰, 이클립스 SWT Browser 공용). 외부 라이브러리 없음.
//
// - tokenize(code, lang) → [{t, v}]  t는 토큰 종류(kw, str, com …), null이면 일반 글자. 모든 v를 이으면 원래 글이다.
// - resolve(hint)        → 언어 ID. 코드 블록 언어 이름(java, bash …)이나 확장자(kt, yml …)를 받는다. 모르면 null.
// - fromPath(path)       → 파일 이름·확장자로 언어 ID. 모르면 null.
// - guess(code)          → 내용으로 추정한 언어 ID. 자신 없으면 null.
// - highlight(code, hint)→ { lang, label, guessed, node }  hint를 모르면 내용으로 추정한다.
// - render(tokens), splitLines(tokens)
//
// 문법 전체를 해석하지 않고 주석·문자열·키워드·숫자·이름 정도를 가르는 가벼운 스캐너다.
// HTML 문자열을 만들지 않고 span을 하나씩 만든다.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else /** @type {any} */ (root).CodeAgentHighlight = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /** @typedef {{t: string | null, v: string}} Token */

  /** @param {string} s */
  const words = (s) => new Set(s.trim().split(/\s+/));
  /** @param {string} s */
  const upper = (s) => new Set(s.trim().toUpperCase().split(/\s+/));

  // ───────────── 언어 정의 ─────────────
  // mode: code(기본) | markup | css | yaml | props | diff | docker | text
  // line: 줄 주석 시작, block: [열기, 닫기], str: 한 줄 문자열 따옴표, multi: 여러 줄 문자열 따옴표
  // kw/lit/types: 키워드·상수·타입 이름, ci: 키워드 대소문자 무시
  // defType/defFn: 이 키워드 다음 이름은 타입/함수, fnCall: 이름( 은 함수, typeCase: 대문자로 시작하면 타입
  // ann: @애너테이션, vars: $변수, mybatis: #{..} ${..}, preproc: 줄 처음 # 지시문, jsonKeys: "키": 는 속성
  const JAVA_KW =
    'abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while var record sealed permits yield';
  const JS_KW =
    'break case catch class const continue debugger default delete do else export extends finally for function if import in instanceof let new return super switch this throw try typeof var void while with yield async await of static get set from as';
  const C_KW =
    'auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while';

  /** @param {any} o */
  const code = (o) => ({ mode: 'code', line: ['//'], block: [['/*', '*/']], str: ['"', "'"], fnCall: true, ...o });

  /** @type {Record<string, any>} */
  const SPEC = {
    java: code({
      kw: words(JAVA_KW),
      lit: words('true false null'),
      multi: ['"""'],
      ann: true,
      typeCase: true,
      defType: words('class interface enum record extends implements new throws'),
    }),
    kotlin: code({
      kw: words(
        'as break class continue do else for fun if in interface is object package return super this throw try typealias val var when while by catch constructor finally get import init set where abstract annotation companion const data enum external final infix inline inner internal lateinit open operator out override private protected public reified sealed suspend tailrec vararg',
      ),
      lit: words('true false null'),
      multi: ['"""'],
      ann: true,
      typeCase: true,
      defType: words('class interface object'),
      defFn: words('fun'),
    }),
    groovy: code({
      kw: words(`${JAVA_KW} def in as trait`),
      lit: words('true false null'),
      multi: ['"""', "'''"],
      ann: true,
      typeCase: true,
      defType: words('class interface enum trait extends implements new'),
    }),
    scala: code({
      kw: words(
        'abstract case catch class def do else extends final finally for if implicit import lazy match new object override package private protected return sealed super this throw trait try type val var while with yield given using enum then',
      ),
      lit: words('true false null'),
      multi: ['"""'],
      ann: true,
      typeCase: true,
      defType: words('class object trait extends new'),
      defFn: words('def'),
    }),
    js: code({
      kw: words(JS_KW),
      lit: words('true false null undefined NaN Infinity'),
      multi: ['`'],
      ann: true,
      typeCase: true,
      defType: words('class extends new'),
      defFn: words('function'),
    }),
    ts: code({
      kw: words(`${JS_KW} interface type enum implements namespace declare abstract private protected public readonly keyof infer is satisfies`),
      lit: words('true false null undefined NaN Infinity'),
      types: words('any unknown never string number boolean symbol bigint object'),
      multi: ['`'],
      ann: true,
      typeCase: true,
      defType: words('class interface type enum extends implements new'),
      defFn: words('function'),
    }),
    python: code({
      line: ['#'],
      block: [],
      multi: ['"""', "'''"],
      kw: words(
        'and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case',
      ),
      lit: words('True False None self cls'),
      ann: true,
      typeCase: true,
      defType: words('class'),
      defFn: words('def'),
    }),
    go: code({
      multi: ['`'],
      kw: words(
        'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var',
      ),
      lit: words('true false nil iota'),
      types: words(
        'bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr any',
      ),
      typeCase: true,
      defType: words('type'),
      defFn: words('func'),
    }),
    rust: code({
      str: ['"'],
      charLit: true,
      hashAttr: true,
      macros: true,
      kw: words(
        'as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait type unsafe use where while',
      ),
      lit: words('true false None Some Ok Err'),
      types: words('i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64 bool char str'),
      typeCase: true,
      defType: words('struct enum trait impl type'),
      defFn: words('fn'),
    }),
    c: code({ kw: words(C_KW), lit: words('true false NULL'), preproc: true, defType: words('struct enum union') }),
    cpp: code({
      kw: words(
        `${C_KW} bool catch class constexpr const_cast delete dynamic_cast explicit friend mutable namespace new noexcept operator override private protected public reinterpret_cast static_assert static_cast template this throw try typeid typename using virtual final`,
      ),
      lit: words('true false NULL nullptr'),
      preproc: true,
      typeCase: true,
      defType: words('class struct enum union namespace'),
    }),
    csharp: code({
      kw: words(
        'abstract as async await base bool break byte case catch char checked class const continue decimal default delegate do double else enum event explicit extern finally fixed float for foreach get goto if implicit in init int interface internal is lock long namespace new object operator out override params partial private protected public readonly record ref return sbyte sealed set short sizeof stackalloc static string struct switch this throw try typeof uint ulong unchecked unsafe ushort using var virtual void volatile when where while yield',
      ),
      lit: words('true false null'),
      preproc: true,
      typeCase: true,
      defType: words('class interface struct enum record new'),
    }),
    swift: code({
      multi: ['"""'],
      kw: words(
        'associatedtype class deinit enum extension fileprivate func import init inout internal let open operator private protocol public rethrows static struct subscript typealias var break case continue default defer do else fallthrough for guard if in repeat return switch where while as catch is super self Self throw throws try async await some any',
      ),
      lit: words('true false nil'),
      ann: true,
      typeCase: true,
      defType: words('class struct enum protocol extension'),
      defFn: words('func'),
    }),
    php: code({
      line: ['//', '#'],
      vars: true,
      meta: [/<\?php\b/y, /<\?=?/y, /\?>/y],
      kw: words(
        'abstract and array as break callable case catch class clone const continue declare default do echo else elseif empty extends final finally fn for foreach function global goto if implements include include_once instanceof interface isset list match namespace new or print private protected public readonly require require_once return static switch throw trait try unset use var while xor yield',
      ),
      lit: words('true false null TRUE FALSE NULL'),
      typeCase: true,
      defType: words('class interface trait extends implements new'),
      defFn: words('function'),
    }),
    ruby: code({
      line: ['#'],
      block: [],
      atVars: true,
      kw: words(
        'alias and begin break case class def do else elsif end ensure for if in module next not or redo rescue retry return super then undef unless until when while yield require require_relative attr_accessor attr_reader attr_writer private protected public',
      ),
      lit: words('true false nil self'),
      typeCase: true,
      defType: words('class module'),
      defFn: words('def'),
    }),
    sql: code({
      line: ['--'],
      ci: true,
      mybatis: true,
      kw: upper(
        'select from where and or not insert into values update set delete create table alter drop index view join inner left right outer full cross on group by order having limit offset as distinct union all exists in is like between case when then else end primary key foreign references default constraint unique check begin commit rollback transaction with recursive merge using matched declare procedure function returns return trigger grant revoke truncate asc desc fetch first next rows only over partition replace if elsif loop exception raise cursor open close into exec execute nvl decode rownum sysdate',
      ),
      types: upper(
        'int integer bigint smallint tinyint decimal numeric number float real double varchar varchar2 nvarchar nvarchar2 char nchar text clob blob date time timestamp datetime boolean bit',
      ),
      lit: upper('null true false'),
    }),
    shell: code({
      line: ['#'],
      block: [],
      hashWordStart: true,
      vars: true,
      fnCall: false,
      kw: words(
        'if then else elif fi for while until do done case esac in function return local export unset readonly declare select time break continue shift trap source alias',
      ),
      lit: words('true false'),
      builtins: words(
        'echo printf cd pwd ls cat grep egrep sed awk find xargs mkdir rmdir rm cp mv ln chmod chown touch curl wget tar zip unzip git docker kubectl helm npm npx node yarn pnpm mvn gradle java javac python python3 pip pip3 sudo apt apt-get yum brew make exit read eval exec set kill ps tail head sort uniq wc tee env which ssh scp rsync systemctl service',
      ),
    }),
    json: code({ str: ['"'], jsonKeys: true, fnCall: false, kw: new Set(), lit: words('true false null') }),
    xml: { mode: 'markup' },
    html: { mode: 'markup', embed: true },
    vue: { mode: 'markup', embed: true },
    jsp: { mode: 'markup', embed: true, jsp: true },
    css: { mode: 'css' },
    yaml: { mode: 'yaml' },
    properties: { mode: 'props' },
    diff: { mode: 'diff' },
    dockerfile: {
      mode: 'docker',
      kw: upper('from run cmd label maintainer expose env add copy entrypoint volume user workdir arg onbuild stopsignal healthcheck shell as'),
    },
    text: { mode: 'text' },
  };

  /** 코드 블록 언어 이름·확장자 → 언어 ID */
  /** @type {Record<string, string>} */
  const ALIAS = {};
  /** @param {string} id @param {string} names */
  const alias = (id, names) => {
    for (const n of names.split(/\s+/)) ALIAS[n] = id;
  };
  alias('java', 'java jav');
  alias('kotlin', 'kotlin kt kts');
  alias('groovy', 'groovy gradle gvy');
  alias('scala', 'scala sc sbt');
  alias('js', 'js javascript jsx mjs cjs node es6');
  alias('ts', 'ts typescript tsx mts cts');
  alias('python', 'py python python3 py3 pyw');
  alias('go', 'go golang');
  alias('rust', 'rs rust');
  alias('c', 'c h objc objective-c m');
  alias('cpp', 'cpp c++ cc cxx hpp hh hxx ino mm');
  alias('csharp', 'cs csharp c# csx');
  alias('swift', 'swift');
  alias('php', 'php phtml');
  alias('ruby', 'rb ruby rake gemspec');
  alias('sql', 'sql mysql pgsql psql plsql oracle tsql ddl dml hql');
  alias('shell', 'sh bash zsh ksh shell shellscript console terminal command cmdline ps1 powershell mk makefile');
  alias('json', 'json jsonc json5 jsonl geojson webmanifest');
  alias('xml', 'xml xsd xsl xslt wsdl svg pom plist xaml fxml');
  alias('html', 'html htm xhtml');
  alias('vue', 'vue svelte');
  alias('jsp', 'jsp jspf jspx tag');
  alias('css', 'css scss sass less');
  alias('yaml', 'yaml yml');
  alias('properties', 'properties props ini cfg conf env toml editorconfig');
  alias('diff', 'diff patch');
  alias('dockerfile', 'dockerfile docker containerfile');
  alias('text', 'text txt plain plaintext log output');

  /** 화면에 보일 언어 이름 */
  /** @type {Record<string, string>} */
  const LABEL = { js: 'javascript', ts: 'typescript', cpp: 'c++', csharp: 'c#', properties: 'properties', text: 'text' };

  /** @param {string | undefined | null} hint @returns {string | null} */
  function resolve(hint) {
    if (!hint) return null;
    const h = String(hint).trim().toLowerCase().replace(/^\./, '');
    return ALIAS[h] ?? null;
  }

  /** @type {Record<string, string>} */
  const FILE_NAMES = {
    dockerfile: 'dockerfile',
    containerfile: 'dockerfile',
    makefile: 'shell',
    gnumakefile: 'shell',
    jenkinsfile: 'groovy',
    vagrantfile: 'ruby',
    gemfile: 'ruby',
    rakefile: 'ruby',
    '.bashrc': 'shell',
    '.zshrc': 'shell',
    '.profile': 'shell',
    '.env': 'properties',
    '.editorconfig': 'properties',
    '.gitignore': 'text',
    '.gitattributes': 'text',
    'mvnw': 'shell',
    'gradlew': 'shell',
  };

  /** 파일 이름·확장자로 언어를 찾는다. 모르는 확장자면 null(내용으로 추정할 것). @param {string} path */
  function fromPath(path) {
    const base = String(path ?? '').split(/[\\/]/).pop() ?? '';
    const lower = base.toLowerCase();
    if (FILE_NAMES[lower]) return FILE_NAMES[lower];
    if (/^dockerfile[.-]/.test(lower)) return 'dockerfile';
    if (/^\.env\./.test(lower)) return 'properties';
    const dot = lower.lastIndexOf('.');
    if (dot <= 0) return null;
    return resolve(lower.slice(dot + 1));
  }

  // ───────────── 토큰 모으기 ─────────────
  function sink() {
    /** @type {Token[]} */
    const toks = [];
    let plain = '';
    return {
      /** @param {string} v */
      text(v) {
        plain += v;
      },
      /** @param {string | null} t @param {string} v */
      tok(t, v) {
        if (!v) return;
        if (t === null) {
          plain += v;
          return;
        }
        if (plain) {
          toks.push({ t: null, v: plain });
          plain = '';
        }
        const last = toks[toks.length - 1];
        if (last && last.t === t) last.v += v;
        else toks.push({ t, v });
      },
      done() {
        if (plain) toks.push({ t: null, v: plain });
        plain = '';
        return toks;
      },
    };
  }

  /** @param {string} s @param {number} i */
  function eol(s, i) {
    const e = s.indexOf('\n', i);
    return e < 0 ? s.length : e;
  }

  /** close가 끝나는 위치(없으면 글 끝) @param {string} s @param {number} from @param {string} close */
  function findEnd(s, from, close) {
    const e = s.indexOf(close, from);
    return e < 0 ? s.length : e + close.length;
  }

  /**
   * 문자열 끝 위치. 한 줄 문자열이 그 줄에서 닫히지 않으면 -1.
   * @param {string} s @param {number} i @param {string} q @param {boolean} multiline
   */
  function scanString(s, i, q, multiline) {
    let j = i + q.length;
    while (j < s.length) {
      const c = s[j];
      if (c === '\\') {
        j += 2;
        continue;
      }
      if (s.startsWith(q, j)) return j + q.length;
      if (c === '\n' && !multiline) return -1;
      j++;
    }
    return multiline ? s.length : -1;
  }

  const ID = /[\p{L}_$][\p{L}\p{N}_$]*/uy;
  const ID_CHAR = /[\p{L}\p{N}_$]/u;
  const NUM = /(?:0[xX][\da-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)[a-zA-Z]*/y;

  /** @param {RegExp} re @param {string} s @param {number} i */
  function at(re, s, i) {
    re.lastIndex = i;
    const m = re.exec(s);
    return m ? m[0] : null;
  }

  /** @param {string} s @param {number} i */
  function nextNonSpace(s, i) {
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
    return s[i] ?? '';
  }

  // ───────────── 일반 코드 ─────────────
  /** @param {string} src @param {any} L @param {ReturnType<typeof sink>} out */
  function scanCode(src, L, out) {
    const n = src.length;
    let i = 0;
    let lineStart = true;
    /** @type {string | null} 다음 이름의 종류(class 다음은 타입 등) */
    let expect = null;
    while (i < n) {
      const ch = src[i];
      if (ch === '\n') {
        out.text(ch);
        i++;
        lineStart = true;
        continue;
      }
      if (ch === ' ' || ch === '\t' || ch === '\r') {
        out.text(ch);
        i++;
        continue;
      }
      const first = lineStart;
      lineStart = false;

      if (L.meta) {
        const hit = L.meta.map((/** @type {RegExp} */ re) => at(re, src, i)).find(Boolean);
        if (hit) {
          out.tok('meta', hit);
          i += hit.length;
          continue;
        }
      }
      if (L.preproc && first && ch === '#') {
        const e = eol(src, i);
        out.tok('meta', src.slice(i, e));
        i = e;
        continue;
      }
      if (L.hashAttr && ch === '#' && (src[i + 1] === '[' || (src[i + 1] === '!' && src[i + 2] === '['))) {
        const e = findEnd(src, i, ']');
        out.tok('meta', src.slice(i, e));
        i = e;
        continue;
      }
      const lc = L.line?.find((/** @type {string} */ p) => src.startsWith(p, i));
      if (lc && (!(lc === '#' && L.hashWordStart) || i === 0 || /[\s;|&(]/.test(src[i - 1]))) {
        const e = eol(src, i);
        out.tok('com', src.slice(i, e));
        i = e;
        continue;
      }
      const bc = L.block?.find((/** @type {string[]} */ b) => src.startsWith(b[0], i));
      if (bc) {
        const e = findEnd(src, i + bc[0].length, bc[1]);
        out.tok('com', src.slice(i, e));
        i = e;
        continue;
      }
      const mq = L.multi?.find((/** @type {string} */ q) => src.startsWith(q, i));
      if (mq) {
        const e = scanString(src, i, mq, true);
        out.tok('str', src.slice(i, e));
        i = e;
        continue;
      }
      if (L.charLit && ch === "'") {
        const c = at(/'(?:\\.[^'\n]*|[^\\'\n])'/y, src, i);
        if (c) {
          out.tok('str', c);
          i += c.length;
          continue;
        }
      }
      if (L.str?.includes(ch)) {
        const e = scanString(src, i, ch, false);
        if (e < 0) {
          // 그 줄에서 닫히지 않는 따옴표(아포스트로피 등)는 따옴표만 글자로 둔다.
          out.text(ch);
          i++;
          continue;
        }
        const isKey = L.jsonKeys && /^[ \t]*:/.test(src.slice(e, e + 16));
        out.tok(isKey ? 'prop' : 'str', src.slice(i, e));
        i = e;
        continue;
      }
      if (L.mybatis && (ch === '#' || ch === '$') && src[i + 1] === '{') {
        const e = findEnd(src, i + 2, '}');
        out.tok('var', src.slice(i, e));
        i = e;
        continue;
      }
      if (L.vars && ch === '$') {
        const v = at(/\$(?:\{[^}\n]*\}?|\(\(?|[\p{L}\p{N}_]+|[@#?*!$0-9-])/uy, src, i);
        if (v) {
          out.tok('var', v);
          i += v.length;
          continue;
        }
      }
      if (L.atVars && ch === '@') {
        const v = at(/@@?[\p{L}_][\p{L}\p{N}_]*/uy, src, i);
        if (v) {
          out.tok('var', v);
          i += v.length;
          continue;
        }
      }
      if (L.ann && ch === '@') {
        const a = at(/@[\p{L}_][\p{L}\p{N}_.]*/uy, src, i);
        if (a) {
          out.tok('ann', a);
          i += a.length;
          continue;
        }
      }
      if (ch >= '0' && ch <= '9' && !(i > 0 && ID_CHAR.test(src[i - 1]))) {
        const num = at(NUM, src, i);
        if (num) {
          out.tok('num', num);
          i += num.length;
          expect = null;
          continue;
        }
      }
      const w = at(ID, src, i);
      if (w) {
        i += w.length;
        const key = L.ci ? w.toUpperCase() : w;
        /** @type {string | null} */
        let t = null;
        if (L.kw?.has(key)) {
          t = 'kw';
          expect = L.defType?.has(key) ? 'typ' : L.defFn?.has(key) ? 'fn' : null;
        } else if (expect) {
          t = expect;
          expect = null;
        } else if (L.lit?.has(key)) t = 'lit';
        else if (L.types?.has(key)) t = 'typ';
        else if (L.builtins?.has(w)) t = 'fn';
        else if (L.macros && src[i] === '!') t = 'fn';
        else if (L.fnCall && nextNonSpace(src, i) === '(') t = 'fn';
        else if (L.typeCase && /^\p{Lu}/u.test(w) && /\p{Ll}/u.test(w)) t = 'typ';
        out.tok(t, w);
        continue;
      }
      out.text(ch);
      expect = null;
      i++;
    }
  }

  // ───────────── 마크업(XML·HTML·JSP·Vue) ─────────────
  /** @param {string} src @param {any} L @param {ReturnType<typeof sink>} out */
  function scanMarkup(src, L, out) {
    const n = src.length;
    let i = 0;
    while (i < n) {
      /** @type {[string, string, string] | undefined} */
      const block = [
        /** @type {[string, string, string]} */ (['<!--', '-->', 'com']),
        /** @type {[string, string, string]} */ (['<%--', '--%>', 'com']),
        /** @type {[string, string, string]} */ (['<%', '%>', 'meta']),
        /** @type {[string, string, string]} */ (['<![CDATA[', ']]>', 'str']),
        /** @type {[string, string, string]} */ (['<?', '?>', 'meta']),
        /** @type {[string, string, string]} */ (['<!', '>', 'meta']),
      ].find(([open], k) => (k === 1 || k === 2 ? L.jsp : true) && src.startsWith(open, i));
      if (block) {
        const e = findEnd(src, i + block[0].length, block[1]);
        out.tok(block[2], src.slice(i, e));
        i = e;
        continue;
      }
      if (src[i] === '<' && /[A-Za-z/]/.test(src[i + 1] ?? '')) {
        i = scanTag(src, i, L, out);
        continue;
      }
      if (L.jsp && (src.startsWith('${', i) || src.startsWith('#{', i))) {
        const e = findEnd(src, i + 2, '}');
        out.tok('var', src.slice(i, e));
        i = e;
        continue;
      }
      if (src[i] === '&') {
        const ent = at(/&#?[\w]+;/y, src, i);
        if (ent) {
          out.tok('lit', ent);
          i += ent.length;
          continue;
        }
      }
      // 다음 특수 문자까지는 그냥 글
      const re = /[<&$#]/g;
      re.lastIndex = i + 1;
      const m = re.exec(src);
      const e = m ? m.index : n;
      out.text(src.slice(i, e));
      i = e;
    }
  }

  /** @param {string} src @param {number} i @param {any} L @param {ReturnType<typeof sink>} out */
  function scanTag(src, i, L, out) {
    const n = src.length;
    const closing = src[i + 1] === '/';
    out.tok('punc', closing ? '</' : '<');
    i += closing ? 2 : 1;
    const name = at(/[\w:.-]+/y, src, i) ?? '';
    out.tok('tag', name);
    i += name.length;
    let selfClose = false;
    let afterEq = false;
    while (i < n) {
      const c = src[i];
      if (c === '>') {
        out.tok('punc', '>');
        i++;
        break;
      }
      if (c === '/' && src[i + 1] === '>') {
        out.tok('punc', '/>');
        i += 2;
        selfClose = true;
        break;
      }
      if (/\s/.test(c)) {
        const ws = at(/\s+/y, src, i) ?? c;
        out.text(ws);
        i += ws.length;
        continue;
      }
      if (c === '=') {
        out.text(c);
        i++;
        afterEq = true;
        continue;
      }
      if (c === '"' || c === "'") {
        const e = findEnd(src, i + 1, c);
        out.tok('str', src.slice(i, e));
        i = e;
        afterEq = false;
        continue;
      }
      if (L.jsp && src.startsWith('<%', i)) {
        const e = findEnd(src, i + 2, '%>');
        out.tok('meta', src.slice(i, e));
        i = e;
        continue;
      }
      const word = at(/[^\s=>/"']+|\//y, src, i) ?? c;
      out.tok(afterEq ? 'str' : 'attr', word);
      i += word.length;
      afterEq = false;
    }
    const tag = name.toLowerCase();
    if (L.embed && !closing && !selfClose && (tag === 'script' || tag === 'style')) {
      const re = new RegExp(`</${tag}\\s*>`, 'ig');
      re.lastIndex = i;
      const m = re.exec(src);
      const e = m ? m.index : n;
      tokenizeInto(src.slice(i, e), tag === 'script' ? 'js' : 'css', out);
      i = e;
    }
    return i;
  }

  // ───────────── CSS·SCSS·LESS ─────────────
  /** @param {string} src @param {ReturnType<typeof sink>} out */
  function scanCss(src, out) {
    const n = src.length;
    let i = 0;
    let depth = 0;
    /** 지금 위치가 선택자인가(다음 { 가 ; } 보다 먼저 나오면) @param {number} k */
    const selector = (k) => {
      const m = /[{};]/g;
      m.lastIndex = k;
      const r = m.exec(src);
      return r ? r[0] === '{' : depth === 0;
    };
    while (i < n) {
      const c = src[i];
      if (src.startsWith('/*', i)) {
        const e = findEnd(src, i + 2, '*/');
        out.tok('com', src.slice(i, e));
        i = e;
        continue;
      }
      if (src.startsWith('//', i) && !/[:(]/.test(src[i - 1] ?? '')) {
        const e = eol(src, i);
        out.tok('com', src.slice(i, e));
        i = e;
        continue;
      }
      if (c === '"' || c === "'") {
        let e = scanString(src, i, c, false);
        if (e < 0) e = eol(src, i);
        out.tok('str', src.slice(i, e));
        i = e;
        continue;
      }
      if (c === '{' || c === '}') {
        depth = Math.max(0, depth + (c === '{' ? 1 : -1));
        out.text(c);
        i++;
        continue;
      }
      if (c === '@') {
        const a = at(/@[\w-]+/y, src, i);
        if (a) {
          out.tok(selector(i) || depth === 0 ? 'kw' : 'var', a);
          i += a.length;
          continue;
        }
      }
      if (c === '$') {
        const v = at(/\$[\w-]+/y, src, i);
        if (v) {
          out.tok('var', v);
          i += v.length;
          continue;
        }
      }
      if (c === '!') {
        const imp = at(/!important\b/iy, src, i);
        if (imp) {
          out.tok('kw', imp);
          i += imp.length;
          continue;
        }
      }
      const sel = selector(i);
      if (c === '#' && !sel) {
        const hex = at(/#[\da-fA-F]{3,8}\b/y, src, i);
        if (hex) {
          out.tok('num', hex);
          i += hex.length;
          continue;
        }
      }
      if ((c >= '0' && c <= '9') || (c === '.' && /\d/.test(src[i + 1] ?? '') && !sel)) {
        if (!(i > 0 && /[\w-]/.test(src[i - 1]))) {
          const num = at(/\d*\.?\d+(?:%|[a-zA-Z]+)?/y, src, i);
          if (num) {
            out.tok('num', num);
            i += num.length;
            continue;
          }
        }
      }
      if (sel && /[.#:&*\w-]/.test(c)) {
        const s = at(/(?:::?|[.#])?-?[\w-]+|&|\*/y, src, i);
        if (s) {
          out.tok('tag', s);
          i += s.length;
          continue;
        }
      }
      const word = at(/-?[A-Za-z_][\w-]*/y, src, i);
      if (word) {
        i += word.length;
        if (src[i] === '(') out.tok('fn', word);
        else if (depth > 0 && /^[ \t]*:(?!:)/.test(src.slice(i, i + 8))) out.tok('prop', word);
        else out.tok('lit', word);
        continue;
      }
      out.text(c);
      i++;
    }
  }

  // ───────────── YAML·properties 값 ─────────────
  /**
   * @param {string} s
   * @param {ReturnType<typeof sink>} out
   * @param {{yaml?: boolean, hashComment?: boolean}} opt
   */
  function scanValue(s, out, opt) {
    let i = 0;
    while (i < s.length) {
      const c = s[i];
      const wordStart = i === 0 || /\s/.test(s[i - 1]);
      if (opt.hashComment && c === '#' && wordStart) {
        out.tok('com', s.slice(i));
        return;
      }
      if (c === '"' || c === "'") {
        let e = scanString(s, i, c, false);
        if (e < 0) e = s.length;
        out.tok('str', s.slice(i, e));
        i = e;
        continue;
      }
      if (c === '$' && s[i + 1] === '{') {
        const e = findEnd(s, i + 2, '}');
        out.tok('var', s.slice(i, e));
        i = e;
        continue;
      }
      if (opt.yaml && wordStart && (c === '&' || c === '*')) {
        const a = at(/[&*][\w-]+/y, s, i);
        if (a) {
          out.tok('var', a);
          i += a.length;
          continue;
        }
      }
      if (opt.yaml && wordStart && c === '!') {
        const tg = at(/![\w!/.-]*/y, s, i);
        if (tg) {
          out.tok('meta', tg);
          i += tg.length;
          continue;
        }
      }
      if (/\s/.test(c)) {
        const ws = at(/\s+/y, s, i) ?? c;
        out.text(ws);
        i += ws.length;
        continue;
      }
      const w = at(/[^\s"'$]+|\$/y, s, i) ?? c;
      i += w.length;
      if (/^(?:true|false|null|yes|no|on|off|~)$/i.test(w)) out.tok('lit', w);
      else if (/^[-+]?(?:\d[\d_]*(?:\.\d+)?(?:[eE][-+]?\d+)?|0x[\da-fA-F]+|\.inf|\.nan)$/.test(w)) out.tok('num', w);
      else if (opt.yaml && /^[|>][-+]?\d*$/.test(w)) out.tok('punc', w);
      else out.text(w);
    }
  }

  /** @param {string} src @param {ReturnType<typeof sink>} out */
  function scanYaml(src, out) {
    src.split('\n').forEach((line, k) => {
      if (k) out.text('\n');
      if (/^(?:---|\.\.\.)\s*$/.test(line)) return out.tok('meta', line);
      let m = /^(\s*)(#.*)$/.exec(line);
      if (m) {
        out.text(m[1]);
        return out.tok('com', m[2]);
      }
      m = /^(\s*)((?:-[ \t]+)*)/.exec(line);
      const indent = m ? m[1] : '';
      const dashes = m ? m[2] : '';
      out.text(indent);
      for (const d of dashes) out.tok(d === '-' ? 'punc' : null, d);
      let rest = line.slice(indent.length + dashes.length);
      m = /^((?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s#'"\-?:,[\]{}][^#]*?|[-?:][^\s#][^#]*?))([ \t]*:)(?=[ \t]|$)/.exec(rest);
      if (m) {
        out.tok('prop', m[1]);
        out.text(m[2]);
        rest = rest.slice(m[0].length);
      }
      scanValue(rest, out, { yaml: true, hashComment: true });
    });
  }

  /** @param {string} src @param {ReturnType<typeof sink>} out */
  function scanProps(src, out) {
    src.split('\n').forEach((line, k) => {
      if (k) out.text('\n');
      let m = /^(\s*)([#!;].*)$/.exec(line);
      if (m) {
        out.text(m[1]);
        return out.tok('com', m[2]);
      }
      m = /^(\s*)(\[[^\]\n]*\]?)(.*)$/.exec(line);
      if (m) {
        out.text(m[1]);
        out.tok('tag', m[2]);
        return scanValue(m[3], out, { hashComment: true });
      }
      m = /^(\s*)((?:\\.|[^=:\s\\])+)([ \t]*[=:][ \t]*)(.*)$/.exec(line);
      if (m) {
        out.text(m[1]);
        out.tok('prop', m[2]);
        out.text(m[3]);
        return scanValue(m[4], out, {});
      }
      scanValue(line, out, {});
    });
  }

  /** @param {string} src @param {ReturnType<typeof sink>} out */
  function scanDiff(src, out) {
    src.split('\n').forEach((line, k) => {
      if (k) out.text('\n');
      if (/^(?:\+\+\+|---)(?: |$)|^@@|^diff |^index /.test(line)) out.tok('meta', line);
      else if (line.startsWith('+')) out.tok('ins', line);
      else if (line.startsWith('-')) out.tok('del', line);
      else out.text(line);
    });
  }

  /** @param {string} src @param {any} L @param {ReturnType<typeof sink>} out */
  function scanDocker(src, L, out) {
    const shell = SPEC.shell;
    let continued = false;
    src.split('\n').forEach((line, k) => {
      if (k) out.text('\n');
      const m = /^(\s*)([A-Za-z]+)(.*)$/.exec(line);
      if (!continued && m && L.kw.has(m[2].toUpperCase())) {
        out.text(m[1]);
        out.tok('kw', m[2]);
        scanCode(m[3], shell, out);
      } else if (!continued && /^\s*#/.test(line)) out.tok('com', line);
      else scanCode(line, shell, out);
      continued = /\\\s*$/.test(line);
    });
  }

  /** @param {string} src @param {string} lang @param {ReturnType<typeof sink>} out */
  function tokenizeInto(src, lang, out) {
    const L = SPEC[lang];
    if (!L || L.mode === 'text') return out.text(src);
    switch (L.mode) {
      case 'markup':
        return scanMarkup(src, L, out);
      case 'css':
        return scanCss(src, out);
      case 'yaml':
        return scanYaml(src, out);
      case 'props':
        return scanProps(src, out);
      case 'diff':
        return scanDiff(src, out);
      case 'docker':
        return scanDocker(src, L, out);
      default:
        return scanCode(src, L, out);
    }
  }

  /** @param {string} code @param {string | null | undefined} lang @returns {Token[]} */
  function tokenize(code, lang) {
    const out = sink();
    tokenizeInto(String(code ?? ''), lang && SPEC[lang] ? lang : 'text', out);
    return out.done();
  }

  // ───────────── 언어 추정 ─────────────
  // [언어, 정규식, 점수, 최대 횟수]. g 플래그가 있으면 맞은 횟수(최대 횟수까지)만큼 더한다.
  /** @type {Array<[string, RegExp, number, number?]>} */
  const RULES = [
    ['xml', /^\s*<\?xml\b/, 10],
    ['xml', /<\/[\w:.-]+>|<[\w:.-]+(?:\s+[\w:.-]+="[^"]*")*\s*\/?>/g, 1, 6],
    ['html', /<!DOCTYPE html|<(?:html|head|body|div|span|script|style|ul|li|table|button|input|form)[\s>]/gi, 3, 3],
    ['jsp', /<%[@=!]?|<(?:jsp|c|fmt|spring|form|sec):\w+/g, 5, 3],
    ['vue', /<template[\s>]|<script setup/g, 6, 1],
    ['shell', /^#!.*\b(?:ba|z|k)?sh\b/, 12],
    ['python', /^#!.*python/, 12],
    ['js', /^#!.*\bnode\b/, 12],
    ['php', /<\?php/, 12],
    ['sql', /\b(?:select\s[\s\S]{1,400}?\sfrom|insert\s+into|update\s+\w+\s+set|delete\s+from|create\s+(?:or\s+replace\s+)?(?:table|view|index|procedure|function|sequence)|alter\s+table|merge\s+into)\b/gi, 5, 3],
    ['sql', /\b(?:where|group\s+by|order\s+by|inner\s+join|left\s+(?:outer\s+)?join|values)\b/gi, 1, 4],
    ['java', /^\s*package\s+[\w.]+\s*;/m, 6],
    ['java', /^\s*import\s+(?:static\s+)?[\w.]+(?:\.\*)?\s*;/gm, 3, 2],
    ['java', /\b(?:public|private|protected)\s+(?:static\s+)?(?:final\s+)?(?:class|interface|enum|record|void|int|long|boolean|String|[A-Z]\w*(?:<[^>]*>)?)\s+\w+/g, 2, 4],
    ['java', /@(?:Override|Autowired|Service|Controller|RestController|Component|Repository|Transactional|Test|Getter|Setter|Data|Builder|RequestMapping|GetMapping|PostMapping|Mapper)\b/g, 3, 3],
    ['java', /\bSystem\.out\.print|\bnew\s+[A-Z]\w*(?:<[^>]*>)?\(|\bthrows\s+[A-Z]|\bfinal\s+[A-Z]\w*\s+\w+\s*=/g, 2, 3],
    ['kotlin', /^\s*(?:(?:private|override|suspend|inline|internal|public)\s+)*fun\s+[\w.<>]+\s*\(/gm, 5, 2],
    ['kotlin', /\b(?:val|var)\s+\w+\s*:\s*[A-Z]\w*|\bdata\s+class\b|\bcompanion\s+object\b|\bwhen\s*\(|\?\.let\b/g, 3, 3],
    ['groovy', /\b(?:implementation|testImplementation|api|compileOnly|runtimeOnly)\s*\(?\s*['"]|\bapply\s+plugin:|^\s*plugins\s*\{|^\s*dependencies\s*\{/gm, 4, 2],
    ['ts', /:\s*(?:string|number|boolean|any|unknown|void)\b|\binterface\s+\w+\s*\{|\btype\s+\w+\s*=|\bas\s+const\b|\w\?:\s/g, 3, 3],
    ['js', /\b(?:const|let)\s+\w+\s*=|=>|\bfunction\s*\w*\s*\(|\bconsole\.\w+\(|\brequire\(['"]|\bmodule\.exports\b|\bdocument\.|\bwindow\./g, 2, 4],
    ['js', /^\s*import\s+.+\s+from\s+['"]|^\s*export\s+(?:default|const|function|class|async)\b/gm, 3, 2],
    ['python', /^\s*def\s+\w+\s*\(.*\)\s*(?:->\s*[^:]+)?:\s*$/gm, 5, 2],
    ['python', /^\s*class\s+\w+(?:\([^)]*\))?:\s*$|^\s*(?:el)?if\s+.+:\s*$|^\s*for\s+\w+(?:\s*,\s*\w+)*\s+in\s+.+:\s*$|\bself\.\w+|__name__|^\s*from\s+[\w.]+\s+import\s+/gm, 2, 4],
    ['python', /^\s*import\s+[\w.]+\s*$/gm, 1, 2],
    ['go', /^\s*package\s+\w+\s*$/m, 3],
    ['go', /\bfunc\s+(?:\([^)]*\)\s*)?\w+\s*\(|:=|\bfmt\.\w+\(|\bgo\s+func\b|\bchan\s+\w/g, 3, 3],
    ['rust', /\bfn\s+\w+\s*[<(]|\blet\s+mut\b|\bimpl\b|\b\w+!\(|\bpub\s+(?:fn|struct|enum)\b|->\s*[A-Z&]/g, 3, 3],
    ['cpp', /#include\s*[<"]|\bstd::|\bcout\s*<<|\btemplate\s*</g, 4, 2],
    ['c', /#include\s*<(?:stdio|stdlib|string|unistd)\.h>|\bprintf\s*\(|\bint\s+main\s*\(/g, 3, 2],
    ['csharp', /^\s*using\s+System|\bnamespace\s+[\w.]+|\bConsole\.Write|\bpublic\s+(?:async\s+)?Task\b|\{\s*get;\s*set;\s*\}/gm, 4, 2],
    ['ruby', /^\s*def\s+\w+[?!]?\s*(?:\(.*\))?\s*$|^\s*end\s*$|\bputs\s|\battr_accessor\b|\bdo\s*\|\w+\|/gm, 2, 4],
    ['shell', /^\s*(?:sudo\s+)?(?:echo|export|cd|ls|mkdir|rm|cp|mv|chmod|chown|apt(?:-get)?|yum|brew|npm|npx|yarn|pnpm|mvn|gradle|\.\/gradlew|\.\/mvnw|git|docker|kubectl|curl|wget|cat|grep|source|pip3?|python3?)\b/gm, 2, 4],
    ['shell', /^\s*if\s+\[|^\s*fi\s*$|^\s*done\s*$|^\s*esac\s*$|\$\{\w+\}|^\s*\$\s/gm, 2, 3],
    ['yaml', /^\s*(?:-\s+)?[\w.-]+:(?:\s|$)/gm, 1, 6],
    ['yaml', /^---\s*$|^\s*-\s+[\w"']/gm, 1, 3],
    ['properties', /^\s*[\w.-]+\s*=\s*\S/gm, 1, 6],
    ['properties', /^\s*\[[\w. -]+\]\s*$/gm, 2, 2],
    // 중첩 반복(…+(…+)*)은 긴 단어에서 시간이 폭증하므로 쓰지 않는다.
    ['css', /^\s*[.#][\w-]+[^\n{;]*\{|^\s*[\w-]+\s*:\s*[^;{\n]+;\s*$|@media\b|@import\b|@keyframes\b/gm, 2, 4],
    ['dockerfile', /^(?:FROM|RUN|COPY|ADD|CMD|ENTRYPOINT|WORKDIR|ENV|EXPOSE|ARG)\s/gm, 3, 4],
    ['diff', /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m, 10],
    ['diff', /^(?:\+\+\+|---) \S/gm, 3, 2],
  ];

  /** 내용으로 언어를 추정한다. 자신 없으면 null. @param {string} code @returns {string | null} */
  function guess(code) {
    const s = String(code ?? '').slice(0, 6000);
    if (!s.trim()) return null;
    /** @type {Record<string, number>} */
    const score = {};
    const add = (/** @type {string} */ l, /** @type {number} */ v) => (score[l] = (score[l] ?? 0) + v);
    for (const [lang, re, w, max = 1] of RULES) {
      if (re.global) {
        re.lastIndex = 0;
        let count = 0;
        while (count < max && re.exec(s)) count++;
        re.lastIndex = 0;
        if (count) add(lang, w * count);
      } else if (re.test(s)) add(lang, w);
    }
    const t = s.trim();
    if (/^[[{]/.test(t)) {
      try {
        JSON.parse(t);
        add('json', 15);
      } catch {
        const keys = t.match(/"[^"\n]+"\s*:/g);
        if (keys && keys.length >= 2) add('json', 4);
      }
    }
    // 줄 끝 ; { 가 잦으면 설정 파일이 아니다.
    const codeLines = (s.match(/[;{]\s*$/gm) ?? []).length;
    if (codeLines >= 2) {
      add('yaml', -6);
      add('properties', -6);
    }
    // 상위 언어가 맞으면 하위 언어 점수를 물려받는다(TS ⊃ JS 등).
    const inherit = (/** @type {string} */ child, /** @type {string[]} */ parents) => {
      if (score[child] > 0) for (const p of parents) add(child, Math.max(0, score[p] ?? 0));
    };
    inherit('ts', ['js']);
    inherit('kotlin', ['java']);
    inherit('cpp', ['c']);
    inherit('jsp', ['html', 'xml']);
    inherit('vue', ['html', 'js']);
    inherit('html', ['xml']);
    let best = null;
    let top = 0;
    for (const [lang, v] of Object.entries(score)) {
      if (v > top) {
        top = v;
        best = lang;
      }
    }
    return top >= 3 ? best : null;
  }

  // ───────────── DOM ─────────────
  /** @param {Token[]} tokens @returns {DocumentFragment} */
  function render(tokens) {
    const frag = document.createDocumentFragment();
    for (const tk of tokens) {
      if (!tk.t) frag.append(document.createTextNode(tk.v));
      else {
        const span = document.createElement('span');
        span.className = `tk-${tk.t}`;
        span.textContent = tk.v;
        frag.append(span);
      }
    }
    return frag;
  }

  /** 토큰을 줄마다 나눈다(diff 줄 그리기용). @param {Token[]} tokens @returns {Token[][]} */
  function splitLines(tokens) {
    /** @type {Token[][]} */
    const lines = [[]];
    for (const tk of tokens) {
      const parts = tk.v.split('\n');
      parts.forEach((p, k) => {
        if (k) lines.push([]);
        if (p) lines[lines.length - 1].push({ t: tk.t, v: p });
      });
    }
    return lines;
  }

  /**
   * 코드 블록을 칠한다. hint(언어 이름·확장자)를 모르거나 없으면 내용으로 추정한다. text·txt면 칠하지 않는다.
   * @param {string} code @param {string} [hint]
   */
  function highlight(code, hint) {
    let lang = resolve(hint);
    let guessed = false;
    if (!lang) {
      lang = guess(code);
      guessed = lang !== null;
    }
    const label = lang && !guessed && hint ? String(hint).toLowerCase() : lang ? LABEL[lang] ?? lang : hint || 'text';
    const tokens = lang && lang !== 'text' ? tokenize(code, lang) : [{ t: null, v: code }];
    return { lang, label, guessed, tokens, node: typeof document !== 'undefined' ? render(tokens) : null };
  }

  return { tokenize, resolve, fromPath, guess, highlight, render, splitLines, languages: Object.keys(SPEC) };
});
