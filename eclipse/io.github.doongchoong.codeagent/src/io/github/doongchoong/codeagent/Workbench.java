package io.github.doongchoong.codeagent;

import java.io.File;
import java.net.URI;
import java.net.URL;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Consumer;

import org.eclipse.compare.CompareConfiguration;
import org.eclipse.compare.CompareEditorInput;
import org.eclipse.compare.CompareUI;
import org.eclipse.compare.structuremergeviewer.DiffNode;
import org.eclipse.core.filesystem.EFS;
import org.eclipse.core.runtime.IProgressMonitor;
import org.eclipse.core.runtime.IStatus;
import org.eclipse.core.runtime.Status;
import org.eclipse.core.runtime.jobs.Job;
import org.eclipse.jface.dialogs.MessageDialog;
import org.eclipse.jface.text.BadLocationException;
import org.eclipse.jface.text.IDocument;
import org.eclipse.swt.SWT;
import org.eclipse.swt.dnd.Clipboard;
import org.eclipse.swt.dnd.TextTransfer;
import org.eclipse.swt.dnd.Transfer;
import org.eclipse.ui.IEditorPart;
import org.eclipse.ui.IWorkbenchPage;
import org.eclipse.ui.PartInitException;
import org.eclipse.ui.PlatformUI;
import org.eclipse.ui.dialogs.PreferencesUtil;
import org.eclipse.ui.ide.IDE;
import org.eclipse.ui.texteditor.ITextEditor;

/** 비교 화면·편집기 열기·알림·묻기·진행 표시 같은 workbench/* 요청. 모든 메서드는 UI 스레드에서 부른다(진행 표시 끝내기 제외). */
final class Workbench {
  static final String TITLE = "정책 기반 코드 에이전트";
  /** 읽기 전용 글을 여는 편집기 */
  private static final String TEXT_EDITOR = "org.eclipse.ui.DefaultTextEditor";

  private final Docs docs;
  private final Consumer<String> log;
  /** 진행 표시를 사용자가 취소했을 때(workbench/progressCanceled 알림의 id) */
  private final Consumer<String> progressCanceled;
  private final Map<String, ProgressJob> progress = new ConcurrentHashMap<>();

  Workbench(Docs docs, Consumer<String> log, Consumer<String> progressCanceled) {
    this.docs = docs;
    this.log = log;
    this.progressCanceled = progressCanceled;
  }

  /** target(파일 또는 변경 세트의 글) → 비교 화면의 한쪽 */
  private TextContent content(Map<?, ?> target) throws Exception {
    if (target.get("file") instanceof String abs) {
      String name = new File(abs).getName();
      return new TextContent(name, name, docs.read(abs));
    }
    String rel = String.valueOf(target.get("change"));
    String kind = "proposed".equals(target.get("kind")) ? "제안" : "원본";
    String text = target.get("text") instanceof String t ? t : "";
    return new TextContent(rel + " (" + kind + ")", new File(rel).getName(), text);
  }

  void showDiff(Map<String, Object> p) throws Exception {
    TextContent left = content((Map<?, ?>) p.get("left"));
    TextContent right = content((Map<?, ?>) p.get("right"));
    CompareConfiguration cc = new CompareConfiguration();
    cc.setLeftLabel(left.getName());
    cc.setRightLabel(right.getName());
    cc.setLeftEditable(false);
    cc.setRightEditable(false);
    // 제목("원본 ↔ 수정")처럼 left를 왼쪽에 둔다. 이클립스 설정이 좌우를 바꿔 두었어도 이 화면은 바꾸지 않는다(화면의 바꾸기 버튼은 그대로 쓴다).
    cc.setProperty(CompareConfiguration.MIRRORED, Boolean.FALSE);
    CompareEditorInput input = new CompareEditorInput(cc) {
      @Override
      protected Object prepareInput(IProgressMonitor monitor) {
        return new DiffNode(left, right);
      }
    };
    input.setTitle(p.get("title") instanceof String t ? t : TITLE);
    CompareUI.openCompareEditor(input);
  }

  void open(Map<String, Object> p) throws Exception {
    IWorkbenchPage page = Ui.page();
    if (page == null) throw new IllegalStateException("열린 이클립스 창이 없습니다.");
    Map<?, ?> target = (Map<?, ?>) p.get("target");
    boolean activate = !Boolean.TRUE.equals(p.get("preserveFocus"));
    IEditorPart editor;
    if (target.get("file") instanceof String abs) {
      Docs.Loc l = docs.locate(abs);
      editor = l.resource() != null
          ? IDE.openEditor(page, l.resource(), activate)
          : IDE.openEditorOnFileStore(page, EFS.getLocalFileSystem().getStore(l.file().toURI()));
    } else {
      editor = IDE.openEditor(page, content(target), TEXT_EDITOR, activate);
    }
    if (p.get("line") instanceof Number n && n.intValue() > 0 && editor instanceof ITextEditor te) reveal(te, n.intValue());
  }

  /** line(1부터)의 처음으로 커서를 옮기고 보이게 한다. */
  private static void reveal(ITextEditor editor, int line) {
    IDocument doc = editor.getDocumentProvider().getDocument(editor.getEditorInput());
    if (doc == null) return;
    try {
      editor.selectAndReveal(doc.getLineOffset(Math.min(line, doc.getNumberOfLines()) - 1), 0);
    } catch (BadLocationException e) {
      // 줄이 없으면 맨 위에 둔다.
    }
  }

  private volatile boolean noPopup;

  /**
   * 잠깐 떴다 사라지는 알림. 알림 창을 쓸 수 없는 이클립스(4.22 전)면 닫기 버튼 하나인 작은 창으로 보인다.
   * 알림은 모두 사용자가 무엇을 누른 직후에 뜨는 것이라 창으로 보여도 드물다. 작업을 막지 않게 모달로 띄우지 않는다.
   */
  void message(Map<String, Object> p) {
    String text = String.valueOf(p.get("message"));
    boolean warn = "warn".equals(p.get("level"));
    String title = warn ? TITLE + " · 확인 필요" : TITLE;
    if (!noPopup) {
      try {
        Notifications.show(Ui.display(), title, text);
        return;
      } catch (LinkageError e) {
        noPopup = true;
      }
    }
    log.accept(text);
    MessageDialog d = new MessageDialog(Ui.shell(), title, null, text, warn ? MessageDialog.WARNING : MessageDialog.INFORMATION, 0, "닫기") {
      {
        setShellStyle((getShellStyle() & ~SWT.APPLICATION_MODAL) | SWT.MODELESS);
      }
    };
    d.setBlockOnOpen(false);
    d.open();
  }

  /** 버튼 중 하나를 고르게 한다. 창을 닫으면 null */
  String ask(Map<String, Object> p) {
    String message = String.valueOf(p.get("message"));
    List<String> buttons = new ArrayList<>();
    if (p.get("buttons") instanceof List<?> list) for (Object b : list) buttons.add(String.valueOf(b));
    MessageDialog d = new MessageDialog(Ui.shell(), TITLE, null, message, MessageDialog.WARNING, 0, buttons.toArray(String[]::new));
    int i = d.open();
    return i >= 0 && i < buttons.size() ? buttons.get(i) : null;
  }

  /** 취소할 수 있는 진행 표시(상태 표시줄·진행 뷰). progressDone이 오거나 사용자가 취소하면 끝난다. 아무 스레드에서나 불러도 된다. */
  void progress(Map<String, Object> p) {
    String id = String.valueOf(p.get("id"));
    ProgressJob job = new ProgressJob(id, String.valueOf(p.get("title")));
    progress.put(id, job);
    job.schedule();
  }

  void progressDone(Map<String, Object> p) {
    ProgressJob job = progress.remove(String.valueOf(p.get("id")));
    if (job != null) job.finish();
  }

  void copy(Map<String, Object> p) {
    Clipboard c = new Clipboard(Ui.display());
    try {
      c.setContents(new Object[] { Ui.str(p, "text") }, new Transfer[] { TextTransfer.getInstance() });
    } finally {
      c.dispose();
    }
  }

  /** 바깥 브라우저로 연다. http(s)만 */
  void openExternal(Map<String, Object> p) throws Exception {
    URI uri = new URI(Ui.str(p, "url"));
    if (!"http".equalsIgnoreCase(uri.getScheme()) && !"https".equalsIgnoreCase(uri.getScheme())) {
      throw new IllegalArgumentException("http(s) 주소만 열 수 있습니다.");
    }
    URL url = uri.toURL();
    PlatformUI.getWorkbench().getBrowserSupport().getExternalBrowser().openURL(url);
  }

  /** 설정 화면을 연다. query가 codeAgent.<키>이면 그 칸으로 간다. */
  void openSettings(Map<String, Object> p) {
    Object query = p.get("query");
    PreferencesUtil.createPreferenceDialogOn(Ui.shell(), SettingsPage.ID, new String[] { SettingsPage.ID }, query).open();
  }

  void focusPanel() throws PartInitException {
    IWorkbenchPage page = Ui.page();
    if (page != null) page.showView(ChatView.ID);
  }

  void dispose() {
    for (ProgressJob j : progress.values()) j.finish();
    progress.clear();
  }

  private final class ProgressJob extends Job {
    private final String id;
    private volatile boolean done;

    ProgressJob(String id, String title) {
      super(title);
      this.id = id;
      setUser(false);
      setPriority(Job.SHORT);
    }

    void finish() {
      done = true;
    }

    @Override
    protected IStatus run(IProgressMonitor monitor) {
      monitor.beginTask(getName(), IProgressMonitor.UNKNOWN);
      try {
        while (!done) {
          if (monitor.isCanceled()) {
            progress.remove(id);
            progressCanceled.accept(id);
            return Status.CANCEL_STATUS;
          }
          Thread.sleep(200);
        }
        return Status.OK_STATUS;
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        return Status.CANCEL_STATUS;
      } finally {
        monitor.done();
      }
    }
  }
}
