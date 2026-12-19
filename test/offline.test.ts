import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';

// 인터넷이 막힌 환경(폐쇄망)에서도 패널이 똑같이 보여야 한다.
// 패널은 확장에 든 파일만 쓰고, 폰트는 IDE·OS 글꼴, 아이콘은 코드 안의 SVG로 그린다.
const root = path.join(__dirname, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');
const media = fs.readdirSync(path.join(root, 'media'));
const scripts = media.filter((f) => f.endsWith('.js')).map((f) => `media/${f}`);
const styles = media.filter((f) => f.endsWith('.css')).map((f) => `media/${f}`);
const SVG_NS = 'http://www.w3.org/2000/svg';

describe('폐쇄망: 패널은 밖에서 아무것도 받지 않는다', () => {
  it('패널 파일(스크립트·스타일·아이콘)에 외부 주소가 없다(SVG 네임스페이스만 예외)', () => {
    for (const f of [...scripts, ...styles, 'media/icon.svg']) {
      const urls = (read(f).match(/https?:\/\/[^\s'"`)<>]+/g) ?? []).filter((u) => u !== SVG_NS);
      assert.deepEqual(urls, [], f);
    }
  });

  it('스타일은 웹폰트·외부 그림·다른 파일을 불러오지 않는다', () => {
    for (const f of styles) {
      assert.doesNotMatch(read(f), /@font-face|@import|url\(/, f);
    }
  });

  it('스크립트는 네트워크를 쓰지 않고 그림(img)도 만들지 않는다. 답변 속 그림 문법도 그림으로 그리지 않는다', () => {
    for (const f of scripts) {
      assert.doesNotMatch(read(f), /\bfetch\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|new Image\b|createElement\(['"]img['"]\)/, f);
    }
  });

  it('웹뷰 CSP는 기본으로 모두 막고, 확장 파일의 스타일과 nonce 붙은 스크립트만 허용한다', () => {
    const csp = read('src/vsc/chat/panelPort.ts').match(/Content-Security-Policy" content="([^"]+)"/)?.[1];
    assert.ok(csp, 'CSP를 찾지 못함');
    assert.match(csp, /default-src 'none'/);
    assert.doesNotMatch(csp, /https?:|\*|img-src|font-src|connect-src|unsafe-inline/);
  });
});
