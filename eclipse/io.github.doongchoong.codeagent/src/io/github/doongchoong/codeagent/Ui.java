package io.github.doongchoong.codeagent;

import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.CompletableFuture;

import org.eclipse.swt.widgets.Display;
import org.eclipse.swt.widgets.Shell;
import org.eclipse.ui.IWorkbenchPage;
import org.eclipse.ui.IWorkbenchWindow;
import org.eclipse.ui.PlatformUI;

/** UI 스레드에서 일을 돌리는 도우미. 사이드카 요청은 읽기 스레드에서 오므로, 편집기·문서·대화상자는 여기를 거친다. */
final class Ui {
  private Ui() {}

  static Display display() {
    return PlatformUI.getWorkbench().getDisplay();
  }

  /** UI 스레드에서 c를 돌리고 결과를 future로 돌려준다(부른 스레드를 막지 않는다). */
  static <T> CompletableFuture<Object> async(Callable<T> c) {
    CompletableFuture<Object> f = new CompletableFuture<>();
    Display d = display();
    if (d.isDisposed()) {
      f.completeExceptionally(new IllegalStateException("이클립스가 닫히는 중입니다."));
      return f;
    }
    d.asyncExec(() -> {
      try {
        f.complete(c.call());
      } catch (Exception | LinkageError e) {
        f.completeExceptionally(e);
      }
    });
    return f;
  }

  /** UI 스레드에서 돌리고 결과 없이 끝낸다. */
  static CompletableFuture<Object> run(Runnable r) {
    return async(() -> {
      r.run();
      return Map.of();
    });
  }

  static IWorkbenchWindow window() {
    IWorkbenchWindow w = PlatformUI.getWorkbench().getActiveWorkbenchWindow();
    if (w == null && PlatformUI.getWorkbench().getWorkbenchWindowCount() > 0) w = PlatformUI.getWorkbench().getWorkbenchWindows()[0];
    return w;
  }

  static IWorkbenchPage page() {
    IWorkbenchWindow w = window();
    return w == null ? null : w.getActivePage();
  }

  static Shell shell() {
    IWorkbenchWindow w = window();
    return w != null ? w.getShell() : display().getActiveShell();
  }

  /** params에서 글 값을 꺼낸다. 없거나 글이 아니면 IllegalArgumentException(사이드카에 오류로 돌아간다). */
  static String str(Map<String, Object> params, String key) {
    if (params.get(key) instanceof String s) return s;
    throw new IllegalArgumentException(key + " 값이 없습니다.");
  }

  static int integer(Map<String, Object> params, String key) {
    if (params.get(key) instanceof Number n) return n.intValue();
    throw new IllegalArgumentException(key + " 값이 없습니다.");
  }
}
