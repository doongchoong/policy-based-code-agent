#!/usr/bin/env node
// 채팅 화면 파일(media/)을 이클립스 플러그인 안으로 복사하고, 이클립스용 껍데기 HTML을 만든다.
// 화면 파일의 원본은 media/ 하나뿐이다. 플러그인의 media/는 이 스크립트가 만드는 복사본이라 git에 넣지 않는다.
// 스크립트 목록과 싣는 순서는 VS Code와 같은 PANEL_SCRIPTS(src/host/chat/panelPort.ts)를 읽어 쓴다.
//
//   node scripts/eclipse-media.mjs            eclipse/io.github.doongchoong.codeagent/media/ 에 만든다
//   node scripts/eclipse-media.mjs <폴더>     다른 폴더에 만든다(시험용)
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.resolve(process.argv[2] ?? path.join(root, 'eclipse', 'io.github.doongchoong.codeagent', 'media'));

const portSrc = fs.readFileSync(path.join(root, 'src/host/chat/panelPort.ts'), 'utf8');
const listText = portSrc.match(/PANEL_SCRIPTS = (\[[^\]]+\])/)?.[1];
if (!listText) throw new Error('src/host/chat/panelPort.ts에서 PANEL_SCRIPTS를 찾지 못했습니다.');
/** @type {string[]} */
const scripts = JSON.parse(listText.replace(/'/g, '"'));

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
for (const f of [...scripts, 'chat.css']) fs.copyFileSync(path.join(root, 'media', f), path.join(out, f));

// 규격 문서(docs/webview-protocol.md)의 껍데기와 같다. 파일 URL로 열기 때문에 자원 출처는 file: 이다.
// 인라인 스크립트·style 속성을 쓰지 않으므로 unsafe-inline이 필요 없다.
const html = `<!DOCTYPE html>
<!-- scripts/eclipse-media.mjs가 만든 파일입니다. 고치지 마세요. -->
<html lang="ko">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src file:; script-src file:;">
<link rel="stylesheet" href="chat.css">
</head>
<body>
<div id="app"></div>
${scripts.map((f) => `<script src="${f}"></script>`).join('\n')}
</body>
</html>
`;
fs.writeFileSync(path.join(out, 'eclipse.html'), html);
console.log(`채팅 화면 ${scripts.length + 1}개 파일과 eclipse.html → ${path.relative(root, out) || out}`);
