package io.github.doongchoong.codeagent;

import java.io.BufferedReader;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;

import org.eclipse.core.runtime.CoreException;
import org.eclipse.core.runtime.FileLocator;
import org.eclipse.core.runtime.Platform;
import org.eclipse.jface.dialogs.MessageDialog;
import org.eclipse.swt.graphics.RGB;
import org.eclipse.ui.IWorkbench;
import org.eclipse.ui.IWorkbenchListener;
import org.eclipse.ui.IWorkbenchPage;
import org.eclipse.ui.PartInitException;
import org.eclipse.ui.PlatformUI;
import org.osgi.framework.Bundle;
import org.osgi.framework.FrameworkUtil;

/**
 * 에이전트 코어(사이드카)를 띄우고 잇는다. 사이드카는 Node로 도는 채팅 호스트로, VS Code 확장과 같은 코드(src/host)다.
 * <ul>
 * <li>화면(채팅 뷰) ↔ 사이드카: 화면 메시지는 panel/message로 넘기고, 사이드카의 panel/post를 화면에 넣는다.</li>
 * <li>사이드카 → 이클립스: 문서·비교 화면·설정·토큰·문제 목록 요청에 답한다(Docs, Workbench, Settings, Token, Problems).</li>
 * <li>이클립스 → 사이드카: 편집기·작업 폴더·설정·저장 상태가 바뀌면 알린다.</li>
 * </ul>
 * 워크벤치 하나에 사이드카 하나다. 채팅 뷰를 닫아도 사이드카와 대화는 남고, 다시 열면 화면만 새로 붙인다.
 * 규격: docs/sidecar-protocol.md. 아래 메서드는 따로 적지 않으면 UI 스레드에서 부른다.
 */
final class Sidecar {
  private static Sidecar current;

  static synchronized Sidecar get() {
    if (current == null) current = new Sidecar();
    return current;
  }

  private Process process;
  private Rpc rpc;
  private Docs docs;
  private Workbench workbench;
  private EditorTracker tracker;
  private Runnable stopSettings;
  private IWorkbenchListener shutdownListener;
  private boolean settingsScheduled;
  /** 지금 붙은 화면. 사이드카 읽기 스레드에서도 읽는다. */
  private volatile PanelBridge panel;
  private Supplier<RGB> background = () -> null;
  /** 사이드카가 stderr에 마지막으로 남긴 줄들(끝났을 때 이유를 보여 준다) */
  private final Deque<String> stderrTail = new ArrayDeque<>();
  /** 화면이 준비되면 보낼 명령(뷰를 열기 전에 누른 '선택 영역 보내기' 등) */
  private final List<String> pendingCommands = new ArrayList<>();

  private Sidecar() {}

  boolean running() {
    return rpc != null && !rpc.isClosed();
  }

  /** 채팅 뷰가 화면을 만들면 붙인다. 사이드카가 이미 돌고 있으면 새 화면이 ready를 보낼 때 지금 상태를 다시 그린다. */
  void attach(PanelBridge bridge, Supplier<RGB> background) {
    this.panel = bridge;
    this.background = background;
    if (running()) rpc.notify("panel/reset", Map.of());
  }

  void detach(PanelBridge bridge) {
    if (panel == bridge) panel = null;
  }

  private void post(Map<String, Object> msg) {
    PanelBridge b = panel;
    if (b != null) b.post(msg);
  }

  /** 화면이 보낸 메시지 */
  void fromPanel(Map<String, Object> msg) {
    boolean ready = "ready".equals(msg.get("type"));
    if (ready) {
      // 화면 테마는 이클립스가 정한다(뷰 배경의 밝기). 호스트는 테마를 모른다.
      post(MiniJson.obj("type", "theme", "theme", ChatView.isDark(background.get()) ? "dark" : "light"));
      if (!running()) {
        String problem = start();
        if (problem != null) {
          post(MiniJson.obj("type", "notice", "text", problem));
          return;
        }
      }
    }
    if (!running()) {
      post(MiniJson.obj("type", "error", "text", "에이전트 코어(Node)가 멈췄습니다. 채팅 뷰를 닫았다 다시 열면 새로 시작합니다."));
      return;
    }
    rpc.notify("panel/message", MiniJson.obj("message", msg));
    if (ready && !pendingCommands.isEmpty()) {
      List<String> commands = new ArrayList<>(pendingCommands);
      pendingCommands.clear();
      for (String c : commands) rpc.request(c, Map.of());
    }
  }

  /** 메뉴·단축키 명령(host/newChat, host/attachFromEditor). 사이드카가 아직 없으면 채팅 뷰를 열고, 화면이 준비되면 보낸다. */
  void command(String method) {
    if (running() && panel != null) {
      rpc.request(method, Map.of());
      return;
    }
    pendingCommands.add(method);
    IWorkbenchPage page = Ui.page();
    try {
      if (page != null) page.showView(ChatView.ID);
    } catch (PartInitException e) {
      ChatView.warn("채팅 뷰를 열지 못함: " + e.getMessage());
    }
  }

  /** 사이드카를 띄운다. 띄우지 못하면 이유(화면에 보일 글)를 돌려준다. */
  private String start() {
    Bundle bundle = FrameworkUtil.getBundle(Sidecar.class);
    File nodeDir;
    try {
      URL entry = bundle.getEntry("node/");
      if (entry == null || bundle.getEntry("node/sidecar/main.js") == null) throw new IOException("없음");
      // 경로에 공백이 있어도 되도록 URL의 경로를 파일로 바로 쓴다(toFileURL은 인코딩하지 않은 URL을 준다).
      nodeDir = new File(FileLocator.toFileURL(entry).getPath());
    } catch (IOException e) {
      return "플러그인에 에이전트 코어(node/)가 없습니다. 저장소에서 npm run eclipse:prepare를 실행한 뒤 플러그인을 다시 만드세요.";
    }
    String node = NodeLocator.find();
    if (node == null) {
      return "Node.js(18 이상)를 찾지 못했습니다. Node.js를 설치하거나, 환경설정 → 정책 기반 코드 에이전트의 'Node 실행 파일'에 경로를 넣으세요.";
    }
    try {
      process = new ProcessBuilder(node, new File(nodeDir, "sidecar/main.js").getPath()).directory(nodeDir).start();
    } catch (IOException e) {
      return "에이전트 코어(Node)를 띄우지 못했습니다: " + e.getMessage();
    }
    readStderr(process);
    rpc = new Rpc(process.getInputStream(), process.getOutputStream(), ChatView::warn);
    Rpc r = rpc;
    docs = new Docs(state -> r.notify("doc/state", state));
    workbench = new Workbench(docs, ChatView::info, id -> r.notify("workbench/progressCanceled", MiniJson.obj("id", id)));
    tracker = new EditorTracker(e -> r.notify("editor/changed", e), f -> r.notify("folder/changed", f));
    tracker.install(Ui.window());
    install(r);
    stopSettings = Settings.listen(() -> Ui.display().asyncExec(this::scheduleSettings));
    listenShutdown();
    r.onClose(() -> Ui.display().asyncExec(() -> exited(r)));
    r.request("initialize", initializeParams(bundle, node)).whenComplete((result, error) -> {
      if (error != null) ChatView.warn("사이드카 initialize 실패: " + error.getMessage());
      else ChatView.info("사이드카 시작: " + MiniJson.write(result));
    });
    tracker.sendNow();
    return null;
  }

  private Map<String, Object> initializeParams(Bundle bundle, String node) {
    String product = Platform.getProduct() != null ? Platform.getProduct().getName() : "Eclipse";
    Bundle platform = Platform.getBundle("org.eclipse.platform");
    String ide = product + (platform != null ? " " + platform.getVersion().getMajor() + "." + platform.getVersion().getMinor() : "");
    return MiniJson.obj(
        "ide", ide,
        "version", bundle.getVersion().toString(),
        "folder", tracker.folder(),
        "storageDir", Platform.getStateLocation(bundle).toOSString(),
        "settings", Settings.read(),
        "auth", MiniJson.obj("name", "API 토큰", "signInLabel", "API 토큰 설정"),
        "network", List.of("이클립스 사이드카: Node가 바로 연결합니다(이클립스 네트워크·프록시 설정은 쓰지 않음)", "Node 실행 파일=" + node));
  }

  /** 사이드카가 묻는 일에 답할 처리기 */
  private void install(Rpc r) {
    r.onNotification("panel/post", p -> {
      if (p.get("message") instanceof Map<?, ?> m) {
        @SuppressWarnings("unchecked")
        Map<String, Object> msg = (Map<String, Object>) m;
        post(msg);
      }
    })
        .onNotification("log", p -> {
          String text = "[사이드카] " + p.get("text");
          if ("info".equals(p.get("level"))) ChatView.info(text);
          else ChatView.warn(text);
        })
        .onNotification("workbench/message", p -> Ui.run(() -> workbench.message(p)))
        .onNotification("workbench/progress", p -> workbench.progress(p))
        .onNotification("workbench/progressDone", p -> workbench.progressDone(p))
        .onRequest("doc/read", p -> Ui.async(() -> MiniJson.obj("text", docs.read(Ui.str(p, "abs")))))
        .onRequest("doc/openText", p -> Ui.async(() -> MiniJson.obj("text", docs.openText(Ui.str(p, "abs")))))
        .onRequest("doc/replace", p -> Ui.async(() -> ok(docs.replace(Ui.str(p, "abs"), Ui.integer(p, "start"), Ui.integer(p, "end"), Ui.str(p, "text")))))
        .onRequest("doc/create", p -> Ui.async(() -> ok(docs.create(Ui.str(p, "abs"), Ui.str(p, "text")))))
        .onRequest("doc/save", p -> Ui.async(() -> ok(docs.save(Ui.str(p, "abs")))))
        .onRequest("doc/delete", p -> Ui.async(() -> ok(docs.delete(Ui.str(p, "abs")))))
        .onRequest("doc/rename", p -> Ui.async(() -> ok(docs.rename(Ui.str(p, "from"), Ui.str(p, "to")))))
        .onRequest("workbench/showDiff", p -> Ui.async(done(() -> workbench.showDiff(p))))
        .onRequest("workbench/open", p -> Ui.async(done(() -> workbench.open(p))))
        .onRequest("workbench/ask", p -> Ui.async(() -> MiniJson.obj("choice", workbench.ask(p))))
        .onRequest("workbench/copy", p -> Ui.async(done(() -> workbench.copy(p))))
        .onRequest("workbench/openExternal", p -> Ui.async(done(() -> workbench.openExternal(p))))
        .onRequest("workbench/openSettings", p -> Ui.async(done(() -> workbench.openSettings(p))))
        .onRequest("workbench/focusPanel", p -> Ui.async(done(workbench::focusPanel)))
        .onRequest("settings/update", p -> Ui.async(done(() -> Settings.update(Ui.str(p, "key"), p.get("value")))))
        .onRequest("token/get", p -> Ui.async(() -> MiniJson.obj("token", Token.get())))
        .onRequest("token/signIn", p -> Ui.async(done(() -> Token.prompt(Ui.shell()))))
        .onRequest("problems/list", p -> background(() -> MiniJson.obj("problems", Problems.list())))
        .onRequest("problems/settle", p -> background(() -> {
          Problems.settle();
          return Map.of();
        }));
  }

  private static Map<String, Object> ok(boolean ok) {
    return MiniJson.obj("ok", ok);
  }

  /** 결과가 없는 일 */
  interface Work {
    void run() throws Exception;
  }

  private static Callable<Object> done(Work w) {
    return () -> {
      w.run();
      return Map.of();
    };
  }

  /** UI 스레드가 아닌 곳에서 돌린다(문제 목록 읽기·빌드 기다리기). */
  private static CompletableFuture<Object> background(Callable<Object> c) {
    return CompletableFuture.supplyAsync(() -> {
      try {
        return c.call();
      } catch (RuntimeException e) {
        throw e;
      } catch (Exception e) {
        throw new IllegalStateException(e.getMessage(), e);
      }
    });
  }

  /** 설정 화면에서 여러 값을 한꺼번에 바꿔도 한 번만 알린다. */
  private void scheduleSettings() {
    if (settingsScheduled) return;
    settingsScheduled = true;
    Ui.display().timerExec(200, () -> {
      settingsScheduled = false;
      if (running()) rpc.notify("settings/changed", MiniJson.obj("settings", Settings.read()));
    });
  }

  private void readStderr(Process p) {
    Thread t = new Thread(() -> {
      try (BufferedReader r = new BufferedReader(new InputStreamReader(p.getErrorStream(), StandardCharsets.UTF_8))) {
        String line;
        while ((line = r.readLine()) != null) {
          synchronized (stderrTail) {
            stderrTail.addLast(line);
            while (stderrTail.size() > 20) stderrTail.removeFirst();
          }
          ChatView.warn("[사이드카 stderr] " + line);
        }
      } catch (IOException e) {
        // 프로세스가 끝났다.
      }
    }, "code-agent-sidecar-stderr");
    t.setDaemon(true);
    t.start();
  }

  /** 사이드카가 끝났다(UI 스레드). 화면에 알리고 정리한다. 다음에 화면이 ready를 보내면 새로 띄운다. */
  private void exited(Rpc r) {
    if (r != rpc) return;
    Process p = process;
    cleanup();
    String code = "";
    try {
      if (p != null && p.waitFor(2, TimeUnit.SECONDS)) code = "(종료 코드 " + p.exitValue() + ")";
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
    String tail;
    synchronized (stderrTail) {
      tail = String.join("\n", stderrTail);
    }
    ChatView.warn("사이드카가 끝남 " + code);
    post(MiniJson.obj("type", "error", "text",
        "에이전트 코어(Node)가 끝났습니다" + code + ". 채팅 뷰를 닫았다 다시 열면 새로 시작합니다." + (tail.isBlank() ? "" : "\n" + tail)));
  }

  private void cleanup() {
    if (stopSettings != null) stopSettings.run();
    stopSettings = null;
    if (tracker != null) tracker.dispose();
    tracker = null;
    if (workbench != null) workbench.dispose();
    workbench = null;
    if (docs != null) docs.dispose();
    docs = null;
    if (rpc != null) rpc.close();
    rpc = null;
    process = null;
  }

  /** 이클립스를 닫을 때: 에이전트가 고쳐 놓고 저장하지 않은 파일(편집기가 열려 있지 않은 것)을 물은 뒤 사이드카를 끝낸다. */
  private void listenShutdown() {
    if (shutdownListener != null) return;
    shutdownListener = new IWorkbenchListener() {
      @Override
      public boolean preShutdown(IWorkbench wb, boolean forced) {
        if (docs == null || forced) return true;
        // 편집기에 열린 파일은 이클립스가 따로 묻는다(두 번 묻지 않게 뺀다).
        List<String> open = tracker == null ? List.of() : tracker.openFiles();
        List<File> dirty = docs.heldDirty().stream().filter(f -> !open.contains(f.getAbsolutePath())).toList();
        if (dirty.isEmpty()) return true;
        int choice = new MessageDialog(Ui.shell(), Workbench.TITLE, null,
            "에이전트가 고치고 저장하지 않은 파일이 " + dirty.size() + "개 있습니다(편집기에 열려 있지 않음). 저장할까요?",
            MessageDialog.QUESTION, 0, "저장", "저장하지 않음", "취소").open();
        if (choice == 2 || choice < 0) return false;
        if (choice == 0) {
          for (File f : dirty) {
            try {
              docs.save(f.getAbsolutePath());
            } catch (CoreException e) {
              ChatView.warn("저장하지 못함: " + f + " " + e.getMessage());
            }
          }
        }
        return true;
      }

      @Override
      public void postShutdown(IWorkbench wb) {
        stop();
      }
    };
    PlatformUI.getWorkbench().addWorkbenchListener(shutdownListener);
  }

  /** 사이드카를 끝낸다(이클립스를 닫을 때). */
  void stop() {
    Rpc r = rpc;
    Process p = process;
    if (r != null) {
      try {
        r.request("shutdown", Map.of()).get(2, TimeUnit.SECONDS);
      } catch (Exception e) {
        // 답이 없으면 아래에서 끝낸다.
      }
    }
    cleanup();
    if (p != null && p.isAlive()) p.destroy();
  }
}
