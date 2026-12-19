#!/usr/bin/env node
// 사이드카(Node로 도는 채팅 호스트)를 이클립스 플러그인 안으로 복사한다. 먼저 npm run compile로 out/을 만든다.
// 복사본(플러그인의 node/)은 git에 넣지 않는다. 원본은 src/core, src/host, src/sidecar다.
// 설정 화면이 쓸 설정 목록(node/settings.json)도 package.json의 VS Code 설정 정의에서 만든다(키·종류·기본값·설명이 한곳에서 나온다).
//
//   node scripts/eclipse-node.mjs            eclipse/io.github.doongchoong.codeagent/node/ 에 만든다
//   node scripts/eclipse-node.mjs <폴더>     다른 폴더에 만든다(시험용)
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.resolve(process.argv[2] ?? path.join(root, 'eclipse', 'io.github.doongchoong.codeagent', 'node'));
const compiled = path.join(root, 'out', 'src');
/** 사이드카가 쓰는 폴더. vsc(VS Code 어댑터)는 넣지 않는다. */
const DIRS = ['core', 'host', 'sidecar'];

if (!fs.existsSync(path.join(compiled, 'sidecar', 'main.js'))) {
  throw new Error('out/src/sidecar/main.js가 없습니다. npm run compile을 먼저 실행하세요.');
}

fs.rmSync(out, { recursive: true, force: true });
let count = 0;
/** .js만 복사한다(.map은 넣지 않는다: 플러그인 크기만 늘린다). */
function copyJs(from, to) {
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, e.name);
    if (e.isDirectory()) copyJs(src, path.join(to, e.name));
    else if (e.name.endsWith('.js')) {
      fs.mkdirSync(to, { recursive: true });
      fs.copyFileSync(src, path.join(to, e.name));
      count++;
    }
  }
}
for (const d of DIRS) copyJs(path.join(compiled, d), path.join(out, d));

// 플러그인이 풀린 위치 위쪽에 "type": "module"인 package.json이 있어도 CommonJS로 읽히게 한다.
fs.writeFileSync(path.join(out, 'package.json'), `${JSON.stringify({ private: true, type: 'commonjs', main: 'sidecar/main.js' }, null, 2)}\n`);

// 설정 목록. 목록 값은 줄마다 하나씩 쓴 글로 다룬다(이클립스 환경설정은 글만 담는다).
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const conf = pkg.contributes.configuration;
const props = (Array.isArray(conf) ? conf : [conf]).flatMap((c) => Object.entries(c.properties));
/** 마크다운 꾸밈을 걷어 낸 설명(설정 화면은 글만 보인다) */
const plain = (s) =>
  String(s ?? '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .trim();
const settings = props.map(([id, p]) => ({
  key: id.replace(/^codeAgent\./, ''),
  type: p.type,
  default: Array.isArray(p.default) ? p.default.join('\n') : String(p.default ?? ''),
  ...(p.enum ? { enum: p.enum } : {}),
  ...(typeof p.minimum === 'number' ? { minimum: p.minimum } : {}),
  description: plain(p.markdownDescription ?? p.description),
}));
fs.writeFileSync(path.join(out, 'settings.json'), `${JSON.stringify({ version: pkg.version, settings }, null, 2)}\n`);
console.log(`사이드카 ${count}개 파일과 settings.json(설정 ${settings.length}개) → ${path.relative(root, out) || out}`);
