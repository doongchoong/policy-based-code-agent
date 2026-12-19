import type { Transcript } from '../../core/sessions';
import { Emitter, type Disposable } from '../event';

export type PanelMsg = Record<string, unknown>;

/** 화면(웹뷰·SWT 브라우저)으로 메시지를 넘기는 곳. IDE가 붙인다. */
export type PanelSink = (msg: PanelMsg) => void;

/**
 * 패널로 보내는 길. post는 지금 대화 기록(transcript)에도 남기고(다시 열 때 그린다), postRaw는 화면으로만 보낸다.
 * 보낸 메시지는 onDidPost로도 알린다(통합 테스트용). 화면은 IDE가 connect로 붙인다.
 */
export class PanelPort implements Disposable {
  private sink?: PanelSink;
  /** 화면 스크립트가 실려 ready를 보냈는지. 그 전에 보낸 메시지는 화면이 받지 못한다. */
  private ready = false;
  /** 화면이 준비되면 보낼 메시지(편집기에서 붙인 첨부처럼 패널을 처음 여는 동안 생긴 것) */
  private queued: PanelMsg[] = [];
  private readonly emitter = new Emitter<PanelMsg>();
  readonly onDidPost = this.emitter.event;

  constructor(private readonly transcript: () => Transcript) {}

  /** 화면을 붙인다(새로 만든 화면은 ready를 보낼 때까지 준비 전이다). */
  connect(sink: PanelSink): void {
    this.sink = sink;
    this.ready = false;
  }

  /** 화면이 사라졌을 때. sink를 주면 그 화면이 아직 붙어 있을 때만 뗀다. */
  disconnect(sink?: PanelSink): void {
    if (sink && this.sink !== sink) return;
    this.sink = undefined;
    this.ready = false;
  }

  /** 화면이 ready를 보내 지금 상태를 다 그린 뒤 부른다. 기다리던 메시지를 보낸다. */
  markReady(): void {
    this.ready = true;
    const queued = this.queued;
    this.queued = [];
    for (const m of queued) this.postRaw(m);
  }

  /** 화면이 준비됐으면 바로, 아니면 준비된 뒤에 보낸다(대화 기록에는 남기지 않는다). */
  postWhenReady(msg: PanelMsg): void {
    if (this.ready && this.sink) this.postRaw(msg);
    else this.queued.push(msg);
  }

  post(msg: PanelMsg): void {
    this.transcript().record(msg);
    this.postRaw(msg);
  }

  /** 대화 기록(transcript)에 남기지 않고 화면으로만 보낸다. */
  postRaw(msg: PanelMsg): void {
    this.emitter.fire(msg);
    this.sink?.(msg);
  }

  notice(text: string): void {
    this.post({ type: 'notice', text });
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

/**
 * 패널 스크립트와 싣는 순서(앞의 것을 뒤의 것이 쓴다). VS Code 웹뷰(src/vsc/webview.ts)·이클립스 껍데기·미리보기·규격 문서가
 * 이 순서를 따른다(시험으로 맞춘다). highlight.js만 빠져도 된다(코드를 칠하지 않을 뿐).
 */
export const PANEL_SCRIPTS = ['markdown.js', 'highlight.js', 'panel-kit.js', 'diff-view.js', 'run-log.js', 'chat.js'] as const;
