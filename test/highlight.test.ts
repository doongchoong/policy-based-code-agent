import assert from 'node:assert/strict';
import * as path from 'node:path';
import { describe, it } from 'node:test';

// media/highlight.js는 웹뷰용 스크립트라 TS로 컴파일하지 않는다. 실행 위치(out/test)에서 원본을 읽는다.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const hl = require(path.join(__dirname, '..', '..', 'media', 'highlight.js'));

type Token = { t: string | null; v: string };
const tokens = (code: string, lang: string): Token[] => hl.tokenize(code, lang);
/** 종류가 있는 토큰만 "종류:글" 로 */
const kinds = (code: string, lang: string) => tokens(code, lang).filter((t) => t.t).map((t) => `${t.t}:${t.v}`);

const SAMPLES: Record<string, string> = {
  java: '@Service\npublic class A<T> extends B {\n  /** doc */\n  private static final String X = "a\\"b";\n  void run(int n) { if (n > 0x1F) throw new IllegalStateException(\'c\'); }\n}\n',
  kotlin: 'data class A(val x: Int)\nfun main() { println("""\n  multi\n""") }',
  js: 'const a = `t ${x}`; // c\nfunction f(o) { return o?.b ?? null; }',
  ts: 'interface A { b?: number }\nexport type C = A | string;',
  python: '@dataclass\nclass A:\n    """doc"""\n    def f(self, x):  # c\n        return x + 1\n',
  go: 'package main\nfunc main() { x := `raw`; fmt.Println(x, nil) }',
  rust: "#[derive(Debug)]\nfn f<'a>(x: &'a str) -> char { println!(\"{}\", x); 'z' }",
  c: '#include <stdio.h>\nint main(void) { printf("%d\\n", 1); return 0; }',
  cpp: 'template<class T> class A { std::vector<T> v; };',
  csharp: 'using System;\npublic class A { public string B { get; set; } }',
  sql: "SELECT a, COUNT(*) FROM t -- c\nWHERE b = #{b} AND c = 'it''s' /* x */",
  shell: '#!/bin/bash\nfor f in *.txt; do echo "$f" ${#arr[@]}; done # c\necho a#b',
  json: '{\n  "a": [1, 2.5e3, true, null],\n  "b": {"c": "d"}\n}',
  yaml: '---\nserver:\n  port: 8080 # c\n  hosts:\n    - "a"\n    - &x b\nflag: yes\n',
  properties: '# c\napp.name = foo ${HOME}\n[section]\nkey: value\n',
  xml: '<?xml version="1.0"?>\n<!-- c -->\n<a b="1" c=\'2\'><![CDATA[x<y]]>&amp;<d/></a>',
  html: '<div class="x"><script>const a = 1;</script><style>.a { color: red; }</style></div>',
  jsp: '<%@ page contentType="text/html" %>\n<c:if test="${a}">${b}</c:if><%-- c --%>',
  css: '.a > b:hover, #id { color: #fff; margin: 0 4px !important; }\n@media (max-width: 600px) { .b { width: calc(100% - 2px); } }',
  diff: '--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n-old\n+new\n same',
  dockerfile: 'FROM node:20\n# c\nRUN npm ci && \\\n    echo $X',
  php: '<?php\n$a = "x"; // c\nfunction f($b) { return $b; }',
  ruby: 'class A\n  def f(x) # c\n    @y = x\n  end\nend',
  swift: 'struct A { let b: Int; func c() -> String { return "d" } }',
  scala: 'object A { def f(x: Int): Int = x }',
  groovy: "dependencies {\n  implementation 'a:b:1.0'\n}",
};

describe('하이라이터: 토큰', () => {
  for (const [lang, code] of Object.entries(SAMPLES)) {
    it(`${lang}: 토큰을 이으면 원래 글과 같다`, () => {
      assert.equal(
        tokens(code, lang)
          .map((t) => t.v)
          .join(''),
        code,
      );
    });
  }

  it('글자가 잘리거나 반쯤 쓴 코드(스트리밍)에서도 원래 글을 잃지 않는다', () => {
    for (const [lang, code] of Object.entries(SAMPLES)) {
      for (const cut of [1, 7, Math.floor(code.length / 2), code.length - 1]) {
        const part = code.slice(0, cut);
        assert.equal(
          tokens(part, lang)
            .map((t) => t.v)
            .join(''),
          part,
          `${lang} ${cut}`,
        );
      }
    }
  });

  it('java: 애너테이션·키워드·타입·함수·문자열·주석·숫자', () => {
    const k = kinds(SAMPLES.java, 'java');
    for (const want of ['ann:@Service', 'kw:public', 'typ:A', 'typ:B', 'com:/** doc */', 'str:"a\\"b"', 'fn:run', 'num:0x1F', 'typ:IllegalStateException', "str:'c'"]) {
      assert.ok(k.includes(want), `${want} 없음: ${k.join(' ')}`);
    }
  });

  it('sql: 키워드는 대소문자 무시, MyBatis 파라미터는 변수', () => {
    const k = kinds('select a from t where b = #{b} and c = ${c}', 'sql');
    assert.ok(k.includes('kw:select') && k.includes('kw:from') && k.includes('var:#{b}') && k.includes('var:${c}'), k.join(' '));
  });

  it('shell: # 은 단어 처음일 때만 주석, $#·${..} 은 변수', () => {
    const k = kinds('echo a#b $# ${x} # c', 'shell');
    assert.ok(k.includes('fn:echo'));
    assert.ok(k.includes('var:$#') && k.includes('var:${x}'));
    assert.deepEqual(k.filter((x) => x.startsWith('com:')), ['com:# c']);
  });

  it('같은 줄에서 닫히지 않는 따옴표는 뒤를 문자열로 칠하지 않는다', () => {
    const k = kinds("// it's\nint don't = 1;", 'java');
    assert.ok(k.includes('num:1'), k.join(' '));
    assert.ok(!k.some((x) => x.startsWith('str:')), k.join(' '));
  });

  it('rust: 수명 표시는 문자열이 아니다', () => {
    const k = kinds("fn f<'a>(x: &'a str) {}", 'rust');
    assert.ok(!k.some((x) => x.startsWith('str:')), k.join(' '));
  });

  it('json: 키는 속성, 값 문자열은 문자열', () => {
    assert.deepEqual(kinds('{"a": "b", "c": 1}', 'json'), ['prop:"a"', 'str:"b"', 'prop:"c"', 'num:1']);
  });

  it('yaml: 키·주석·값', () => {
    const k = kinds('a:\n  b: 1 # c\n  - d: "e"', 'yaml');
    assert.ok(['prop:a', 'prop:b', 'num:1', 'com:# c', 'prop:d', 'str:"e"'].every((w) => k.includes(w)), k.join(' '));
  });

  it('xml: 태그·속성·값·주석, html은 script 안을 js로', () => {
    const k = kinds('<a b="1"><!-- c --></a>', 'xml');
    assert.deepEqual(k, ['punc:<', 'tag:a', 'attr:b', 'str:"1"', 'punc:>', 'com:<!-- c -->', 'punc:</', 'tag:a', 'punc:>']);
    assert.ok(kinds('<script>const a = 1;</script>', 'html').includes('kw:const'));
  });

  it('css: 선택자·속성·색·단위', () => {
    const k = kinds('.a { color: #fff; margin: 4px; }', 'css');
    assert.ok(['tag:.a', 'prop:color', 'num:#fff', 'prop:margin', 'num:4px'].every((w) => k.includes(w)), k.join(' '));
  });

  it('줄로 나누면 줄 수가 맞고 여러 줄 주석도 줄마다 칠한다', () => {
    const lines = hl.splitLines(tokens('a\n/* x\ny */\nb', 'java'));
    assert.equal(lines.length, 4);
    assert.deepEqual(lines[2], [{ t: 'com', v: 'y */' }]);
  });
});

describe('하이라이터: 언어 찾기', () => {
  it('언어 이름·확장자', () => {
    assert.equal(hl.resolve('Java'), 'java');
    assert.equal(hl.resolve('yml'), 'yaml');
    assert.equal(hl.resolve('bash'), 'shell');
    assert.equal(hl.resolve('.tsx'), 'ts');
    assert.equal(hl.resolve('unknownlang'), null);
  });

  it('파일 경로', () => {
    assert.equal(hl.fromPath('src/order/OrderService.java'), 'java');
    assert.equal(hl.fromPath('mapper/OrderMapper.xml'), 'xml');
    assert.equal(hl.fromPath('docker/Dockerfile.prod'), 'dockerfile');
    assert.equal(hl.fromPath('notes.txt'), 'text');
    assert.equal(hl.fromPath('config/app.custom'), null);
    assert.equal(hl.fromPath('bin/run'), null);
  });

  const GUESS: Array<[string, string]> = [
    ['java', 'package sample.order;\n\nimport java.util.List;\n\npublic class OrderService {\n  @Override\n  public String toString() { return ""; }\n}'],
    ['java', 'public void cancelOrder(String ordNo) {\n    Order ord = repository.find(ordNo);\n    if (ord == null) throw new IllegalArgumentException("x");\n}'],
    ['kotlin', 'data class Order(val no: String)\n\nfun cancel(o: Order) {\n  val x: Int = 1\n}'],
    ['python', 'import os\n\ndef main(args):\n    for a in args:\n        print(a)\n\nif __name__ == "__main__":\n    main([])'],
    ['sql', 'SELECT o.ord_no, o.status\n  FROM ord o\n WHERE o.status = #{status}\n ORDER BY o.created_at DESC'],
    ['xml', '<mapper namespace="a.b">\n  <select id="find" resultType="Order">\n    SELECT 1\n  </select>\n</mapper>'],
    ['json', '{\n  "name": "x",\n  "version": "1.0.0"\n}'],
    ['yaml', 'spring:\n  datasource:\n    url: jdbc:oracle:thin:@db:1521/ORCL\n    username: app\n'],
    ['properties', 'spring.datasource.url=jdbc:oracle:thin:@db:1521/ORCL\nspring.datasource.username=app\nserver.port=8080'],
    ['shell', 'cd /opt/app\nexport JAVA_HOME=/usr/lib/jvm/17\n./gradlew build\necho "done"'],
    ['ts', 'interface Order { no: string; status?: number }\nexport const f = (o: Order): boolean => !!o.status;'],
    ['js', "const fs = require('fs');\nmodule.exports = function (a) { console.log(a); };"],
    ['jsp', '<%@ page contentType="text/html;charset=UTF-8" %>\n<c:forEach items="${list}" var="o">\n  <td>${o.no}</td>\n</c:forEach>'],
    ['dockerfile', 'FROM eclipse-temurin:17\nWORKDIR /app\nCOPY build/libs/app.jar .\nENTRYPOINT ["java", "-jar", "app.jar"]'],
    ['diff', '--- a/x.java\n+++ b/x.java\n@@ -1,3 +1,3 @@\n-a\n+b\n c'],
    ['css', '.order-list {\n  display: flex;\n  gap: 4px;\n}\n@media (max-width: 600px) { .x { display: none; } }'],
    ['go', 'package main\n\nimport "fmt"\n\nfunc main() {\n\tx := 1\n\tfmt.Println(x)\n}'],
  ];
  for (const [want, code] of GUESS) {
    it(`내용으로 추정: ${want}`, () => assert.equal(hl.guess(code), want, code));
  }

  it('긴 단어·큰 글에서도 추정이 금방 끝난다(정규식 폭주 없음)', () => {
    const inputs = ['a'.repeat(5000), `${'x'.repeat(300)} ${'y'.repeat(300)}\n`.repeat(40), SAMPLES.java.repeat(200)];
    for (const s of inputs) {
      const t = Date.now();
      hl.guess(s);
      for (const lang of hl.languages) hl.tokenize(s.slice(0, 20000), lang);
      assert.ok(Date.now() - t < 1500, `${Date.now() - t}ms`);
    }
  });

  it('코드가 아니면 추정하지 않는다', () => {
    assert.equal(hl.guess('안녕하세요. 오늘 회의는 3시입니다.'), null);
    assert.equal(hl.guess(''), null);
  });

  it('highlight: 모르는 언어 이름이면 내용으로 추정하고 표시에 남긴다', () => {
    const r = hl.highlight('SELECT 1 FROM dual WHERE a = 1', 'mybatis-sql');
    assert.equal(r.lang, 'sql');
    assert.equal(r.guessed, true);
    const t = hl.highlight('a = 1', 'text');
    assert.equal(t.lang, 'text');
    assert.deepEqual(t.tokens, [{ t: null, v: 'a = 1' }]);
    assert.equal(hl.highlight('x', 'bash').label, 'bash');
  });
});
