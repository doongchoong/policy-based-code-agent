#!/usr/bin/env node
// 설치된 VS Code로 통합 테스트를 돌린다(VS Code를 내려받지 않는다).
// 임시 워크스페이스와 사용자 데이터 폴더를 만들어 쓰고, 끝나면 지운다.
// 다른 경로의 VS Code를 쓰려면 VSCODE_PATH 환경 변수에 실행 파일 경로를 넣는다.
//
//   node scripts/run-vscode-tests.mjs          각본 서버로 툴·체크아웃·변경 세트 흐름 검사
//   node scripts/run-vscode-tests.mjs --live   실제 LLM 서버로 sample-workspace를 고쳐 봄
//     필요한 환경 변수: CODE_AGENT_SERVER, CODE_AGENT_MODEL, CODE_AGENT_TOKEN 또는 CODE_AGENT_TOKEN_FILE,
//                       CODE_AGENT_SESSION_HEADER·CODE_AGENT_CONFIG_URL·CODE_AGENT_SKILLS_URL(선택)
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const live = process.argv.includes('--live');

function findVsCode() {
  if (process.env.VSCODE_PATH) return process.env.VSCODE_PATH;
  const candidates =
    process.platform === 'darwin'
      ? ['/Applications/Visual Studio Code.app/Contents/MacOS/Code', '/Applications/Visual Studio Code.app/Contents/MacOS/Electron']
      : process.platform === 'win32'
        ? [path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Microsoft VS Code', 'Code.exe'), 'C:\\Program Files\\Microsoft VS Code\\Code.exe']
        : ['/usr/share/code/code', '/usr/bin/code'];
  const found = candidates.find((c) => fs.existsSync(c));
  if (!found) throw new Error('VS Code 실행 파일을 찾지 못했습니다. VSCODE_PATH를 지정하세요.');
  return found;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'code-agent-it-'));
const ws = path.join(tmp, 'ws');
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
let suite;

if (live) {
  if (!env.CODE_AGENT_TOKEN && env.CODE_AGENT_TOKEN_FILE) {
    env.CODE_AGENT_TOKEN = fs.readFileSync(env.CODE_AGENT_TOKEN_FILE.replace(/^~(?=\/)/, os.homedir()), 'utf8').trim();
  }
  for (const k of ['CODE_AGENT_SERVER', 'CODE_AGENT_MODEL', 'CODE_AGENT_TOKEN']) {
    if (!env[k]) throw new Error(`${k} 환경 변수가 필요합니다.`);
  }
  fs.cpSync(path.join(root, 'sample-workspace'), ws, { recursive: true });
  fs.chmodSync(path.join(ws, 'src', 'OrderController.java'), 0o444);
  suite = 'live.js';
} else {
  fs.mkdirSync(ws);
  const files = {
    'writable.txt': 'hello world\n',
    'locked.txt': 'alpha\nbeta\n',
    'conflict.txt': 'one\ntwo\n',
    'b.txt': 'bee\n',
    'c.txt': 'sea\n',
    '.env': 'SECRET=1\n',
    'old.txt': 'unused\n',
    'move-me.txt': 'move\n',
    'locked-del.txt': 'keep\n',
    'AGENTS.md': '# 프로젝트 지침\n- 테스트용 워크스페이스입니다.\n',
  };
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(ws, name), content);
  fs.writeFileSync(path.join(tmp, 'outside.txt'), 'outside\n');
  // 삭제 테스트가 지운 파일이 이 컴퓨터의 휴지통에 쌓이지 않게 한다.
  fs.mkdirSync(path.join(tmp, 'user', 'User'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'user', 'User', 'settings.json'), JSON.stringify({ 'files.enableTrash': false }));
  suite = 'suite.js';
}

const args = [
  ws,
  `--extensionDevelopmentPath=${root}`,
  `--extensionTestsPath=${path.join(root, 'out', 'test-vscode', suite)}`,
  `--user-data-dir=${path.join(tmp, 'user')}`,
  `--extensions-dir=${path.join(tmp, 'extensions')}`,
  '--disable-extensions',
  '--disable-workspace-trust',
  '--skip-welcome',
  '--skip-release-notes',
  '--new-window',
];

function makeWritable(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    try {
      fs.chmodSync(full, entry.isDirectory() ? 0o755 : 0o644);
    } catch {
      // 무시
    }
    if (entry.isDirectory()) makeWritable(full);
  }
}

const child = spawn(findVsCode(), args, { stdio: 'inherit', env });
child.on('exit', (code) => {
  makeWritable(ws);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(code ?? 1);
});
