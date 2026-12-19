import * as dns from 'node:dns';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as vscode from 'vscode';
import { errorText, withTimeout } from '../core/async';

const STEP_MS = 8000;

export interface DiagStep {
  name: string;
  ok: boolean;
  ms: number;
  detail: string;
}

async function step(name: string, run: () => Promise<string>): Promise<DiagStep> {
  const t = Date.now();
  try {
    const detail = await withTimeout(run(), STEP_MS, `${STEP_MS / 1000}초 안에 끝나지 않음`);
    return { name, ok: true, ms: Date.now() - t, detail };
  } catch (e) {
    return { name, ok: false, ms: Date.now() - t, detail: errorText(e) };
  }
}

/**
 * 서버까지 어느 단계에서 막히는지 나눠서 본다. 토큰은 보내지 않는다(401·404도 연결은 된 것으로 본다).
 * DNS → TCP → Node https 모듈 → fetch 순서. VS Code는 확장 프로세스의 fetch와 https에 프록시·인증서 처리를 덧씌우므로
 * 앞의 둘은 되는데 뒤가 막히면 VS Code 네트워크 설정(http.*) 쪽 문제다.
 */
/** target: 확인할 주소(그대로 GET한다. 응답 코드와 상관없이 응답이 오면 닿은 것) */
export async function diagnose(target: string): Promise<{ steps: DiagStep[]; env: string[] }> {
  const url = new URL(target);
  const secure = url.protocol === 'https:';
  const port = Number(url.port) || (secure ? 443 : 80);
  const steps: DiagStep[] = [];
  let address = '';

  steps.push(
    await step(`DNS ${url.hostname}`, async () => {
      const all = await dns.promises.lookup(url.hostname, { all: true });
      address = all.find((a) => a.family === 4)?.address ?? all[0]?.address ?? '';
      return all.map((a) => a.address).join(', ');
    }),
  );

  steps.push(
    await step(`TCP ${address || url.hostname}:${port}`, () => {
      return new Promise<string>((resolve, reject) => {
        const s = net.connect({ host: address || url.hostname, port });
        s.setTimeout(STEP_MS, () => s.destroy(new Error('연결 시간 초과')));
        s.once('connect', () => {
          s.destroy();
          resolve('연결됨');
        });
        s.once('error', reject);
      });
    }),
  );

  steps.push(
    await step('Node https 모듈', () => {
      return new Promise<string>((resolve, reject) => {
        const req = (secure ? https : http).get(url, { timeout: STEP_MS }, (res) => {
          res.resume();
          resolve(`HTTP ${res.statusCode}`);
        });
        req.once('timeout', () => req.destroy(new Error('응답 시간 초과')));
        req.once('error', reject);
      });
    }),
  );

  steps.push(
    await step('fetch', async () => {
      const res = await fetch(url, { signal: AbortSignal.timeout(STEP_MS) });
      await res.body?.cancel().catch(() => undefined);
      return `HTTP ${res.status}`;
    }),
  );

  const h = vscode.workspace.getConfiguration('http');
  // 값이 기본값인지 사용자 설정인지도 같이 적는다(실험 기능으로 기본값이 바뀌는 항목이 있다).
  const show = (key: string) => {
    const i = h.inspect(key);
    const where = i?.workspaceValue !== undefined ? '작업 영역' : i?.globalValue !== undefined ? '사용자' : '기본';
    const v = h.get(key);
    return `http.${key}=${v === '' || v === undefined ? '(없음)' : String(v)} [${where}]`;
  };
  const env = [
    ...['proxy', 'proxySupport', 'fetchAdditionalSupport', 'systemCertificates', 'systemCertificatesNode', 'electronFetch'].map(show),
    `환경변수 프록시=${['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'].filter((k) => process.env[k]).join(',') || '(없음)'}`,
  ];
  return { steps, env };
}

export function formatDiagnosis(r: { steps: DiagStep[]; env: string[] }): string {
  const lines = r.steps.map((s) => `${s.ok ? '✓' : '✗'} ${s.name}: ${s.detail} (${s.ms}ms)`);
  return [...lines, ...r.env.map((e) => `  ${e}`)].join('\n');
}
