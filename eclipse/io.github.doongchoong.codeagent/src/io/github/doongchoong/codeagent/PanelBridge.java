package io.github.doongchoong.codeagent;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.function.Consumer;

import org.eclipse.swt.browser.Browser;
import org.eclipse.swt.browser.BrowserFunction;
import org.eclipse.swt.widgets.Display;

/**
 * 채팅 화면(SWT Browser)과 JSON 메시지를 주고받는 길. 규격: docs/webview-protocol.md의 "호스트 연결".
 * <ul>
 * <li>화면 → 호스트: 화면이 전역 함수 codeAgentHostPost(json)를 부른다(BrowserFunction).</li>
 * <li>호스트 → 화면: browser.execute("codeAgent.receive(" + json + ")").</li>
 * </ul>
 * 화면이 ready를 보내기 전에 보낸 메시지는 화면이 받지 못하므로, 그때까지 모아 두었다가 ready 뒤에 보낸다.
 */
final class PanelBridge {
  private final Browser browser;
  private final Display display;
  private final Consumer<Map<String, Object>> onMessage;
  private final Consumer<String> log;
  /** 화면이 ready를 보냈는지. UI 스레드에서만 읽고 쓴다. */
  private boolean ready;
  private final List<String> queued = new ArrayList<>();

  /**
   * @param onMessage 화면이 보낸 메시지(UI 스레드에서 불린다. 오래 걸리는 일은 Job으로 넘긴다)
   * @param log 문제를 남길 곳
   */
  PanelBridge(Browser browser, Consumer<Map<String, Object>> onMessage, Consumer<String> log) {
    this.browser = browser;
    this.display = browser.getDisplay();
    this.onMessage = onMessage;
    this.log = log;
    // 페이지를 열기 전에 만든다. 화면은 이 함수가 있는지로 이클립스 호스트를 알아본다.
    new BrowserFunction(browser, "codeAgentHostPost") {
      @Override
      public Object function(Object[] args) {
        Object arg = args.length > 0 ? args[0] : null;
        // 화면의 호출 안에서 바로 browser.execute를 부르지 않도록, 호출이 끝난 뒤 UI 스레드에서 처리한다.
        display.asyncExec(() -> {
          if (!browser.isDisposed()) receive(arg);
        });
        return null;
      }
    };
  }

  /** 화면 껍데기(eclipse.html)를 연다. 다시 열면 화면이 처음부터 다시 실리므로 ready를 다시 기다린다. */
  void open(String url) {
    ready = false;
    browser.setUrl(url);
  }

  /** 호스트 → 화면. 아무 스레드에서나 부를 수 있다. */
  void post(Map<String, Object> msg) {
    String json = MiniJson.write(msg);
    if (Display.getCurrent() == display) postNow(json);
    else display.asyncExec(() -> postNow(json));
  }

  private void postNow(String json) {
    if (browser.isDisposed()) return;
    if (!ready) {
      queued.add(json);
      return;
    }
    if (!browser.execute("codeAgent.receive(" + json + ")")) log.accept("화면에 메시지를 넣지 못함: " + json.substring(0, Math.min(120, json.length())));
  }

  private void receive(Object arg) {
    if (!(arg instanceof String json)) {
      log.accept("화면이 글이 아닌 값을 보냄: " + arg);
      return;
    }
    Map<String, Object> msg;
    try {
      msg = MiniJson.parseObject(json);
    } catch (IllegalArgumentException e) {
      log.accept("화면이 보낸 JSON을 읽지 못함: " + e.getMessage());
      return;
    }
    if ("ready".equals(msg.get("type"))) {
      // 화면을 다시 불러온 경우(새로 고침 등)에도 처음처럼 상태를 다시 보낸다. 먼저 호스트가 상태를 보내고, 그 뒤에 모아 둔 것을 보낸다.
      ready = true;
      onMessage.accept(msg);
      List<String> pending = new ArrayList<>(queued);
      queued.clear();
      for (String q : pending) postNow(q);
      return;
    }
    onMessage.accept(msg);
  }
}
