package io.github.doongchoong.codeagent;

import java.io.File;
import java.io.IOException;
import java.net.URL;

import org.eclipse.core.runtime.FileLocator;
import org.eclipse.core.runtime.ILog;
import org.eclipse.core.runtime.IStatus;
import org.eclipse.core.runtime.Platform;
import org.eclipse.core.runtime.Status;
import org.eclipse.swt.SWT;
import org.eclipse.swt.SWTError;
import org.eclipse.swt.browser.Browser;
import org.eclipse.swt.graphics.RGB;
import org.eclipse.swt.layout.FillLayout;
import org.eclipse.swt.widgets.Composite;
import org.eclipse.swt.widgets.Label;
import org.eclipse.ui.part.ViewPart;
import org.osgi.framework.Bundle;
import org.osgi.framework.FrameworkUtil;

/**
 * 채팅 뷰. VS Code 확장과 같은 화면 파일(media/*.js)을 SWT Browser에 싣고, 화면 메시지를 에이전트 코어(사이드카)와 잇는다.
 * 화면 파일은 저장소의 media/가 원본이고, 플러그인의 media/는 scripts/eclipse-media.mjs가 만든 복사본이다.
 * 뷰를 닫아도 사이드카와 대화는 남는다. 다시 열면 화면만 새로 붙는다(Sidecar).
 */
public class ChatView extends ViewPart {
  public static final String ID = "io.github.doongchoong.codeagent.chat";

  private Composite parent;
  private Browser browser;
  private PanelBridge bridge;

  @Override
  public void createPartControl(Composite parent) {
    this.parent = parent;
    parent.setLayout(new FillLayout());
    // Windows의 기본 엔진(IE11)에서는 화면이 돌지 않는다. Edge(WebView2)를 쓴다. 맥은 WebKit, 리눅스는 WebKitGTK.
    int style = "win32".equals(SWT.getPlatform()) ? SWT.EDGE : SWT.NONE;
    try {
      browser = new Browser(parent, style);
    } catch (SWTError e) {
      fail("채팅 화면을 띄울 브라우저를 만들지 못했습니다. Windows라면 WebView2 런타임이 깔려 있는지 확인하세요.", e);
      return;
    }
    bridge = new PanelBridge(browser, m -> Sidecar.get().fromPanel(m), ChatView::warn);
    Sidecar.get().attach(bridge, () -> parent.isDisposed() ? null : parent.getBackground().getRGB());
    try {
      bridge.open(shellUrl());
    } catch (IOException e) {
      Sidecar.get().detach(bridge);
      bridge = null;
      browser.dispose();
      browser = null;
      fail(e.getMessage(), null);
    }
  }

  /** 플러그인 안의 media/eclipse.html을 파일 URL로. jar로 깔렸으면 media/ 폴더를 통째로 풀어 상대 경로 스크립트가 실리게 한다. */
  private static String shellUrl() throws IOException {
    Bundle bundle = FrameworkUtil.getBundle(ChatView.class);
    URL dir = bundle.getEntry("media/");
    if (dir == null || bundle.getEntry("media/eclipse.html") == null) {
      throw new IOException("플러그인에 채팅 화면 파일(media/)이 없습니다. 저장소에서 npm run eclipse:media를 먼저 실행하세요.");
    }
    // toFileURL은 경로를 인코딩하지 않은 URL을 돌려준다(공백 그대로). 파일 경로로 바꿨다가 다시 URI로 만든다.
    File media = new File(FileLocator.toFileURL(dir).getPath());
    return new File(media, "eclipse.html").toURI().toString();
  }

  private void fail(String message, Throwable e) {
    warn(e == null ? message : message + " (" + e + ")");
    Label label = new Label(parent, SWT.WRAP);
    label.setText(message);
    parent.layout();
  }

  @Override
  public void dispose() {
    if (bridge != null) Sidecar.get().detach(bridge);
    super.dispose();
  }

  /** 배경이 어두운지(상대 밝기 0.5 미만). 이클립스 어두운 테마는 뷰 배경을 어둡게 칠한다. */
  static boolean isDark(RGB c) {
    if (c == null) return false;
    double l = (0.2126 * c.red + 0.7152 * c.green + 0.0722 * c.blue) / 255.0;
    return l < 0.5;
  }

  @Override
  public void setFocus() {
    if (browser != null && !browser.isDisposed()) browser.setFocus();
    else if (parent != null && !parent.isDisposed()) parent.setFocus();
  }

  private static ILog log() {
    return Platform.getLog(FrameworkUtil.getBundle(ChatView.class));
  }

  static void info(String message) {
    log().log(new Status(IStatus.INFO, FrameworkUtil.getBundle(ChatView.class).getSymbolicName(), message));
  }

  static void warn(String message) {
    log().log(new Status(IStatus.WARNING, FrameworkUtil.getBundle(ChatView.class).getSymbolicName(), message));
  }
}
