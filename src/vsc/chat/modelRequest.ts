import type * as vscode from 'vscode';
import type { ChatFn } from '../../core/agent';
import { errorText } from '../../core/async';
import { chatUrl, LlmError, streamChat } from '../../core/llm';
import type { RunLog } from '../../core/runlog';
import { isAbortError } from '../../core/types';
import type { HostTokenSource } from '../auth';
import type { PanelPort } from './panelPort';
import type { Session } from './state';

export interface ModelRequestDeps {
  session: Session;
  runLog: RunLog;
  tokens: HostTokenSource;
  log: vscode.LogOutputChannel;
  port: PanelPort;
  userAgent: string;
  /** 한도 확인을 통과해 요청을 보내기 직전 */
  onSend(): void;
}

/**
 * 질문 하나 동안 쓰는 모델 요청 함수. 하위 에이전트도 같은 함수를 써서 로그·실행 기록에 같이 남는다.
 * 요청마다: 세션 한도 확인 → 토큰 받기 → 스트리밍 요청(401이면 인증 방식이 갱신할 수 있을 때 한 번만 다시) → 기록.
 */
export function createModelRequest(d: ModelRequestDeps): ChatFn {
  const { session, runLog, tokens, log, port } = d;
  const { config } = session;
  const headers = config.sessionHeader ? { [config.sessionHeader]: session.id } : undefined;
  let calls = 0;
  return async (messages, tools, cb, signal) => {
    // 질문 도중에 세션 한도에 닿으면 다음 요청(하위 에이전트 포함)을 하지 않고 멈춘다.
    // 다시 연 대화처럼 크기를 이미 알면 한도를 찾을 때까지 기다렸다가 본다.
    await session.usage.beforeRequest();
    d.onSend();
    const n = ++calls;
    const t = Date.now();
    const rn = runLog.request(messages, tools);
    log.info(`모델 요청 #${n}: 메시지 ${messages.length}개 → POST ${chatUrl(config.llmUrl)}`);
    port.post({ type: 'phase', text: '모델 응답 기다리는 중…' });
    try {
      // 토큰은 요청마다 받는다(만료되는 토큰).
      const request = async () =>
        streamChat(
          {
            baseUrl: config.llmUrl,
            model: config.model,
            token: await tokens.get(signal),
            idleTimeoutMs: config.requestTimeoutSec * 1000,
            headers,
            userAgent: d.userAgent,
            signal,
          },
          messages,
          tools,
          cb,
        );
      let r;
      try {
        r = await request();
      } catch (e) {
        if (!(e instanceof LlmError && e.status === 401 && tokens.refresh && (await tokens.refresh(signal)))) throw e;
        log.info(`모델 요청 #${n}: 401 → ${tokens.name} 갱신 후 다시 시도`);
        r = await request();
      }
      const called = r.toolCalls.map((c) => c.function.name).join(', ') || '없음';
      const u = r.usage;
      const cached = u?.prompt_tokens_details?.cached_tokens;
      const input = u?.prompt_tokens !== undefined ? `, 입력 ${u.prompt_tokens}${cached !== undefined ? `(캐시 ${cached})` : ''}` : '';
      log.info(`모델 응답 #${n}: ${Date.now() - t}ms, 글자 ${r.content.length}, 툴 호출 ${called}, 토큰 ${u?.total_tokens ?? '?'}${input}`);
      runLog.response(rn, Date.now() - t, r);
      return r;
    } catch (e) {
      if (!isAbortError(e)) log.error(`모델 요청 #${n} 실패 (${Date.now() - t}ms): ${errorText(e)}`);
      runLog.response(rn, Date.now() - t, { error: isAbortError(e) ? '중단했습니다.' : errorText(e) });
      throw e;
    }
  };
}
