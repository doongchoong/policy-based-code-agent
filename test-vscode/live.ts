// 실제 LLM 서버로 확장을 끝까지 돌려 보는 라이브 테스트. scripts/run-vscode-tests.mjs --live가 실행한다.
// 환경 변수: CODE_AGENT_SERVER, CODE_AGENT_MODEL, CODE_AGENT_TOKEN,
//            CODE_AGENT_SESSION_HEADER·CODE_AGENT_CONFIG_URL·CODE_AGENT_SKILLS_URL(선택, 서버 샘플을 거칠 때)
// 워크스페이스는 sample-workspace 복사본이고, src/OrderController.java는 읽기 전용으로 둔다.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ChangeSet } from '../src/host/changeSet';
import type { ChatHost } from '../src/host/chatHost';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

export async function run(): Promise<void> {
  const env = process.env;
  const server = env.CODE_AGENT_SERVER;
  const model = env.CODE_AGENT_MODEL;
  const token = env.CODE_AGENT_TOKEN;
  assert.ok(server && model && token, 'CODE_AGENT_SERVER, CODE_AGENT_MODEL, CODE_AGENT_TOKEN이 필요합니다');

  const cfg = vscode.workspace.getConfiguration('codeAgent');
  await cfg.update('llmUrl', server, vscode.ConfigurationTarget.Global);
  await cfg.update('model', model, vscode.ConfigurationTarget.Global);
  await cfg.update('sessionHeader', env.CODE_AGENT_SESSION_HEADER ?? '', vscode.ConfigurationTarget.Global);
  await cfg.update('configUrl', env.CODE_AGENT_CONFIG_URL ?? '', vscode.ConfigurationTarget.Global);
  await cfg.update('skillsUrl', env.CODE_AGENT_SKILLS_URL ?? '', vscode.ConfigurationTarget.Global);

  const ext = vscode.extensions.getExtension('doongchoong.policy-based-code-agent');
  assert.ok(ext);
  const api = (await ext.activate()) as { provider: ChatHost; changes: ChangeSet };
  await vscode.commands.executeCommand('codeAgent.setToken', token);

  const root = vscode.workspace.workspaceFolders![0].uri.fsPath;
  const p = (rel: string) => path.join(root, rel);

  // ---- 대화 기록 ----
  const out: string[] = [];
  let text = '';
  let tokens = 0;
  let llmCalls = 0;
  const errors: string[] = [];
  const checkouts: string[][] = [];
  const flush = () => {
    if (text.trim()) out.push(`  [모델] ${text.trim().replace(/\n+/g, '\n         ')}`);
    text = '';
  };
  api.provider.onDidPost((m: Json) => {
    switch (m.type) {
      case 'user':
        out.push(`\n[개발자] ${m.text}`);
        break;
      case 'assistantStart':
        llmCalls++;
        break;
      case 'delta':
        text += m.text;
        break;
      case 'assistantEnd':
        flush();
        tokens += m.usage?.total_tokens ?? 0;
        break;
      case 'toolStart':
        out.push(`  → ${m.name} ${String(m.args).slice(0, 160)}`);
        break;
      case 'toolEnd':
        out.push(`    ← ${m.isError ? '오류' : '완료'}: ${String(m.result).split('\n')[0].slice(0, 120)}`);
        break;
      case 'checkout':
        out.push(`  ⚑ 체크아웃 요청: ${m.paths.join(', ')}`);
        break;
      case 'checkoutResolved':
        out.push(`  ⚑ 응답: ${m.answer}`);
        break;
      case 'notice':
        out.push(`  · ${m.text}`);
        break;
      case 'error':
        errors.push(m.text);
        out.push(`  ✘ ${m.text}`);
        break;
    }
  });
  // 읽기 전용 파일은 체크아웃하지 않고 '제안으로만 받기'를 고른다.
  api.provider.onDidRequestCheckout((e) => {
    checkouts.push(e.paths);
    setTimeout(() => api.provider.answerCheckout(e.id, 'suggest'), 200);
  });

  const started = Date.now();
  const results: string[] = [];
  const check = (name: string, fn: () => void) => {
    try {
      fn();
      results.push(`  ✔ ${name}`);
    } catch (e) {
      results.push(`  ✘ ${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // 1) 쓰기 가능한 파일
  const serviceDisk = fs.readFileSync(p('src/OrderService.java'), 'utf8');
  await api.provider.send(
    'src/OrderService.java의 cancelOrder에서, 이미 취소된 주문(ord.isCanceled()가 true)이면 IllegalStateException("이미 취소된 주문입니다: " + ordNo)을 던지도록 고쳐줘.',
  );
  const serviceDoc = await vscode.workspace.openTextDocument(p('src/OrderService.java'));
  check('OrderService.java: 편집기에 반영(저장 전)', () => {
    assert.match(serviceDoc.getText(), /isCanceled\(\)/);
    assert.ok(serviceDoc.isDirty, '저장 전 상태가 아님');
    assert.equal(fs.readFileSync(p('src/OrderService.java'), 'utf8'), serviceDisk, '디스크가 바뀜');
  });

  // 2) 읽기 전용 파일 (같은 대화)
  const controllerDisk = fs.readFileSync(p('src/OrderController.java'), 'utf8');
  await api.provider.send('이번엔 src/OrderController.java의 cancel에서 req가 null이면 IllegalArgumentException을 던지도록 고쳐줘.');
  check('OrderController.java: 체크아웃 요청 후 제안으로 쌓임', () => {
    assert.ok(checkouts.some((c) => c.includes('src/OrderController.java')), '체크아웃 요청이 없음');
    const c = api.changes.get('src/OrderController.java');
    assert.equal(c?.status, 'pending');
    assert.match(c!.proposed, /req\s*==\s*null/);
    assert.equal(fs.readFileSync(p('src/OrderController.java'), 'utf8'), controllerDisk, '디스크가 바뀜');
  });
  check('패널 오류 없음', () => assert.deepEqual(errors, []));

  flush();
  const pending = api.changes.pendingContent('src/OrderController.java');
  console.log(
    [
      `\n라이브 테스트 — ${model} @ ${server}${env.CODE_AGENT_CONFIG_URL ? ` (원격 설정 ${env.CODE_AGENT_CONFIG_URL})` : ''} (VS Code ${vscode.version})`,
      ...out,
      `\n변경 세트: ${api.changes.list().map((c) => `${c.rel}(${c.status})`).join(', ') || '없음'}`,
      pending !== undefined ? `\n--- OrderController.java 제안 ---\n${pending}` : '',
      `--- OrderService.java (저장 전) ---\n${serviceDoc.getText()}`,
      `LLM 호출 ${llmCalls}회, 토큰 ${tokens.toLocaleString()}, ${((Date.now() - started) / 1000).toFixed(1)}초`,
      results.join('\n'),
      '',
    ].join('\n'),
  );
  if (results.some((r) => r.startsWith('  ✘'))) throw new Error('라이브 테스트 실패');
}
