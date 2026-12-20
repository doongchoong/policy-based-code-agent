package io.github.doongchoong.codeagent;

import java.io.File;
import java.net.URI;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.function.Consumer;

import org.eclipse.core.resources.IFile;
import org.eclipse.core.resources.IProject;
import org.eclipse.core.resources.IResource;
import org.eclipse.core.resources.ResourcesPlugin;
import org.eclipse.core.runtime.Adapters;
import org.eclipse.jface.text.BadLocationException;
import org.eclipse.jface.text.IDocument;
import org.eclipse.jface.text.IRegion;
import org.eclipse.jface.text.ITextOperationTarget;
import org.eclipse.jface.text.ITextSelection;
import org.eclipse.jface.text.ITextViewer;
import org.eclipse.jface.text.ITextViewerExtension5;
import org.eclipse.jface.viewers.ISelection;
import org.eclipse.jface.viewers.IStructuredSelection;
import org.eclipse.ui.IEditorInput;
import org.eclipse.ui.IEditorReference;
import org.eclipse.ui.ISelectionListener;
import org.eclipse.ui.IURIEditorInput;
import org.eclipse.ui.IPartListener2;
import org.eclipse.ui.IWorkbenchPage;
import org.eclipse.ui.IWorkbenchPart;
import org.eclipse.ui.IWorkbenchPartReference;
import org.eclipse.ui.IWorkbenchWindow;
import org.eclipse.ui.PartInitException;
import org.eclipse.ui.ide.ResourceUtil;
import org.eclipse.ui.texteditor.ITextEditor;

/**
 * 지금 보고 있는 파일 편집기와 작업 폴더를 따라가 사이드카에 알린다(editor/changed, folder/changed). UI 스레드에서만 돈다.
 * <ul>
 * <li>채팅 뷰에 포커스가 가도 마지막 파일 편집기를 가리킨다(VS Code와 같다).</li>
 * <li>작업 폴더: 그 편집기 파일의 프로젝트 → 탐색기에서 고른 프로젝트 → 열린 첫 프로젝트(이름 순). 대화는 시작할 때의 폴더를 끝까지 쓴다.</li>
 * </ul>
 */
final class EditorTracker implements IPartListener2, ISelectionListener {
  private final Consumer<Map<String, Object>> editorChanged;
  private final Consumer<Map<String, Object>> folderChanged;
  private IWorkbenchWindow window;
  private ITextEditor last;
  private IProject selectedProject;
  private boolean scheduled;
  private String lastEditorJson = "";
  private Map<String, Object> folder;

  EditorTracker(Consumer<Map<String, Object>> editorChanged, Consumer<Map<String, Object>> folderChanged) {
    this.editorChanged = editorChanged;
    this.folderChanged = folderChanged;
  }

  void install(IWorkbenchWindow w) {
    window = w;
    if (w == null) return;
    w.getPartService().addPartListener(this);
    w.getSelectionService().addPostSelectionListener(this);
    IWorkbenchPage page = w.getActivePage();
    if (page != null) last = textEditor(page.getActiveEditor());
    folder = computeFolder();
  }

  void dispose() {
    if (window == null) return;
    window.getPartService().removePartListener(this);
    window.getSelectionService().removePostSelectionListener(this);
    window = null;
  }

  /** 지금 작업 폴더({name, root}). 없으면 null */
  Map<String, Object> folder() {
    return folder;
  }

  /** 편집기 정보를 지금 한 번 보낸다(화면을 다시 붙였을 때 등). */
  void sendNow() {
    lastEditorJson = "";
    flush();
  }

  private static ITextEditor textEditor(IWorkbenchPart part) {
    if (part == null) return null;
    ITextEditor e = Adapters.adapt(part, ITextEditor.class);
    return e != null && fileOf(e.getEditorInput()) != null ? e : null;
  }

  /** 편집기 입력의 디스크 파일. 디스크 파일이 아니면 null */
  static File fileOf(IEditorInput input) {
    if (input == null) return null;
    IFile f = ResourceUtil.getFile(input);
    if (f != null && f.getLocation() != null) return f.getLocation().toFile();
    if (input instanceof IURIEditorInput u) {
      URI uri = u.getURI();
      if (uri != null && "file".equals(uri.getScheme())) return new File(uri);
    }
    return null;
  }

  @Override
  public void partActivated(IWorkbenchPartReference ref) {
    ITextEditor e = textEditor(ref.getPart(false));
    if (e != null) last = e;
    schedule();
  }

  @Override
  public void partClosed(IWorkbenchPartReference ref) {
    IWorkbenchPart part = ref.getPart(false);
    if (part != null && (part == last || Adapters.adapt(part, ITextEditor.class) == last)) {
      IWorkbenchPage page = ref.getPage();
      last = page == null ? null : textEditor(page.getActiveEditor());
    }
    schedule();
  }

  @Override
  public void partOpened(IWorkbenchPartReference ref) {
    schedule();
  }

  @Override
  public void partBroughtToTop(IWorkbenchPartReference ref) {
    schedule();
  }

  @Override
  public void partInputChanged(IWorkbenchPartReference ref) {
    schedule();
  }

  // 아래 셋은 쓰지 않지만 비워서라도 둔다. IPartListener2의 기본 메서드는 최근 버전에만 있어서, 빼면 오래된 이클립스에서 부를 때 오류가 난다.

  @Override
  public void partDeactivated(IWorkbenchPartReference ref) {}

  @Override
  public void partHidden(IWorkbenchPartReference ref) {}

  @Override
  public void partVisible(IWorkbenchPartReference ref) {}

  @Override
  public void selectionChanged(IWorkbenchPart part, ISelection selection) {
    if (selection instanceof IStructuredSelection s && !s.isEmpty()) {
      IResource r = Adapters.adapt(s.getFirstElement(), IResource.class);
      if (r != null && r.getProject() != null && r.getProject().isOpen()) selectedProject = r.getProject();
    }
    schedule();
  }

  /** 짧은 사이에 여러 번 와도 한 번만 보낸다. */
  private void schedule() {
    if (scheduled || window == null) return;
    scheduled = true;
    window.getShell().getDisplay().timerExec(100, () -> {
      scheduled = false;
      if (window != null) flush();
    });
  }

  private void flush() {
    Map<String, Object> next = computeFolder();
    if (!Objects.equals(next, folder)) {
      folder = next;
      folderChanged.accept(MiniJson.obj("folder", folder));
    }
    Map<String, Object> info = last == null ? null : editorInfo(last);
    Map<String, Object> msg = MiniJson.obj("editor", info, "openFiles", openFiles());
    String json = MiniJson.write(msg);
    if (json.equals(lastEditorJson)) return;
    lastEditorJson = json;
    editorChanged.accept(msg);
  }

  private Map<String, Object> computeFolder() {
    IProject p = null;
    if (last != null) {
      IFile f = ResourceUtil.getFile(last.getEditorInput());
      if (f != null) p = f.getProject();
    }
    if (p == null && selectedProject != null && selectedProject.isOpen()) p = selectedProject;
    if (p == null) {
      p = Arrays.stream(ResourcesPlugin.getWorkspace().getRoot().getProjects())
          .filter(x -> x.isOpen() && x.getLocation() != null)
          .min(Comparator.comparing(IProject::getName))
          .orElse(null);
    }
    if (p == null || p.getLocation() == null) return null;
    return MiniJson.obj("name", p.getName(), "root", p.getLocation().toOSString());
  }

  /** 편집기에 열린 디스크 파일(절대 경로) */
  List<String> openFiles() {
    List<String> out = new ArrayList<>();
    IWorkbenchPage page = window == null ? null : window.getActivePage();
    if (page == null) return out;
    for (IEditorReference ref : page.getEditorReferences()) {
      try {
        File f = fileOf(ref.getEditorInput());
        if (f != null) out.add(f.getAbsolutePath());
      } catch (PartInitException e) {
        // 아직 복원하지 않은 편집기
      }
    }
    return out;
  }

  /** 편집기 → 사이드카의 EditorInfo(src/host/ide.ts) */
  private static Map<String, Object> editorInfo(ITextEditor e) {
    File file = fileOf(e.getEditorInput());
    if (file == null || e.getDocumentProvider() == null) return null;
    IDocument doc = e.getDocumentProvider().getDocument(e.getEditorInput());
    if (doc == null) return null;
    ITextSelection sel = e.getSelectionProvider() != null && e.getSelectionProvider().getSelection() instanceof ITextSelection t ? t : null;
    try {
      int line = caretLine(e, doc, sel);
      Map<String, Object> info = MiniJson.obj("abs", file.getAbsolutePath(), "languageId", languageId(file.getName()), "line", line, "dirty", e.isDirty());
      List<Object> selections = new ArrayList<>();
      IRegion[] multi = MultiSelection.regions(sel);
      if (multi != null) {
        for (IRegion r : multi) if (r.getLength() > 0) selections.add(lines(doc, r.getOffset(), r.getLength()));
      } else if (sel != null && sel.getLength() > 0) {
        selections.add(lines(doc, sel.getOffset(), sel.getLength()));
      }
      if (sel != null && sel.getLength() > 0 && sel.getText() != null) {
        Map<String, Object> range = lines(doc, sel.getOffset(), sel.getLength());
        range.put("text", sel.getText());
        info.put("selection", range);
      }
      info.put("selections", selections);
      return info;
    } catch (BadLocationException ex) {
      return null;
    }
  }

  /** 커서가 있는 줄(1부터). 접힌 코드가 있어도 문서 기준 위치로 바꾼다. */
  private static int caretLine(ITextEditor e, IDocument doc, ITextSelection sel) throws BadLocationException {
    if (e.getAdapter(ITextOperationTarget.class) instanceof ITextViewer v && v.getTextWidget() != null && !v.getTextWidget().isDisposed()) {
      int w = v.getTextWidget().getCaretOffset();
      int offset = v instanceof ITextViewerExtension5 x ? x.widgetOffset2ModelOffset(w) : w + v.getVisibleRegion().getOffset();
      if (offset >= 0 && offset <= doc.getLength()) return doc.getLineOfOffset(offset) + 1;
    }
    return sel != null && sel.getStartLine() >= 0 ? sel.getStartLine() + 1 : 1;
  }

  /** 선택 → 줄 범위(1부터, 끝 포함). 줄 전체를 고르면 끝이 다음 줄 첫 칸에 걸리는데, 그 줄은 넣지 않는다(VS Code와 같다). */
  private static Map<String, Object> lines(IDocument doc, int offset, int length) throws BadLocationException {
    int startLine = doc.getLineOfOffset(offset);
    int endOffset = offset + length;
    int endLine = doc.getLineOfOffset(endOffset);
    boolean atLineStart = endOffset == doc.getLineOffset(endLine);
    int end = atLineStart && endLine > startLine ? endLine : endLine + 1;
    return MiniJson.obj("start", startLine + 1, "end", end);
  }

  /** 파일 확장자 → VS Code 언어 ID(질문 앞에 붙는 현재 파일 정보에 쓴다) */
  static String languageId(String name) {
    int dot = name.lastIndexOf('.');
    String ext = dot >= 0 ? name.substring(dot + 1).toLowerCase() : "";
    return switch (ext) {
      case "java" -> "java";
      case "js", "mjs", "cjs" -> "javascript";
      case "ts", "mts", "cts" -> "typescript";
      case "py" -> "python";
      case "md" -> "markdown";
      case "kt", "kts" -> "kotlin";
      case "yml", "yaml" -> "yaml";
      case "sh" -> "shellscript";
      case "xml", "json", "html", "css", "sql", "c", "cpp", "go", "rust", "properties" -> ext;
      case "", "txt" -> "plaintext";
      case "rs" -> "rust";
      default -> ext;
    };
  }
}
