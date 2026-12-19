package io.github.doongchoong.codeagent;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Consumer;

import org.eclipse.core.filebuffers.FileBuffers;
import org.eclipse.core.filebuffers.IFileBuffer;
import org.eclipse.core.filebuffers.IFileBufferListener;
import org.eclipse.core.filebuffers.ITextFileBuffer;
import org.eclipse.core.filebuffers.ITextFileBufferManager;
import org.eclipse.core.filebuffers.LocationKind;
import org.eclipse.core.resources.IContainer;
import org.eclipse.core.resources.IFile;
import org.eclipse.core.resources.IResource;
import org.eclipse.core.resources.IWorkspaceRoot;
import org.eclipse.core.resources.ResourcesPlugin;
import org.eclipse.core.runtime.CoreException;
import org.eclipse.core.runtime.IPath;
import org.eclipse.core.runtime.Path;
import org.eclipse.jface.text.BadLocationException;
import org.eclipse.jface.text.IDocument;

/**
 * 문서 읽기·고치기(doc/*). 편집기와 같은 파일 버퍼(ITextFileBufferManager)를 쓰므로, 열린 편집기에는 저장 전 내용이 그대로 보인다.
 * 모든 메서드는 UI 스레드에서 부른다(Ui.async).
 * <p>
 * VS Code처럼 에이전트가 고친 내용은 저장하지 않은 채 남긴다. 편집기가 열려 있지 않은 파일은 버퍼를 붙잡아 두어(held)
 * 내용이 사라지지 않게 하고, 저장하거나 되돌려 깨끗해지면 놓는다.
 */
final class Docs {
  /** 파일 위치: 워크스페이스 파일이면 IFile 경로(IFILE), 밖이면 파일 시스템 경로(LOCATION) */
  record Loc(File file, IPath path, LocationKind kind, IFile resource) {}

  private final ITextFileBufferManager manager = FileBuffers.getTextFileBufferManager();
  private final IWorkspaceRoot root = ResourcesPlugin.getWorkspace().getRoot();
  /** 붙잡아 둔 버퍼(위치 → 위치 정보) */
  private final Map<IPath, Loc> held = new HashMap<>();
  /** 내용 갈아 끼우기(되돌리기·다시 읽기) 중인 버퍼. 그 뒤의 '깨끗해짐'은 저장이 아니다. */
  private final Set<IFileBuffer> replacing = Collections.synchronizedSet(new HashSet<>());
  private final IFileBufferListener listener;

  /** @param state 저장 상태가 바뀐 파일(doc/state 알림의 params). 아무 스레드에서나 불린다. */
  Docs(Consumer<Map<String, Object>> state) {
    listener = new IFileBufferListener() {
      @Override
      public void dirtyStateChanged(IFileBuffer buffer, boolean dirty) {
        boolean saved = !dirty && !replacing.contains(buffer);
        send(buffer, dirty, saved);
        if (!dirty) Ui.display().asyncExec(Docs.this::releaseClean);
      }

      @Override
      public void bufferContentAboutToBeReplaced(IFileBuffer buffer) {
        replacing.add(buffer);
      }

      @Override
      public void bufferContentReplaced(IFileBuffer buffer) {
        replacing.remove(buffer);
        send(buffer, buffer.isDirty(), false);
      }

      @Override
      public void bufferDisposed(IFileBuffer buffer) {
        send(buffer, false, false);
      }

      private void send(IFileBuffer buffer, boolean dirty, boolean saved) {
        File f = fileOf(buffer);
        if (f != null) state.accept(MiniJson.obj("abs", f.getAbsolutePath(), "dirty", dirty, "saved", saved));
      }

      @Override
      public void bufferCreated(IFileBuffer buffer) {}

      @Override
      public void stateChanging(IFileBuffer buffer) {}

      @Override
      public void stateValidationChanged(IFileBuffer buffer, boolean isStateValidated) {}

      @Override
      public void underlyingFileMoved(IFileBuffer buffer, IPath path) {}

      @Override
      public void underlyingFileDeleted(IFileBuffer buffer) {}

      @Override
      public void stateChangeFailed(IFileBuffer buffer) {}
    };
    manager.addFileBufferListener(listener);
    // 지금 저장하지 않은 파일을 처음에 한 번 알린다.
    for (IFileBuffer b : manager.getFileBuffers()) {
      File f = fileOf(b);
      if (f != null && b.isDirty()) state.accept(MiniJson.obj("abs", f.getAbsolutePath(), "dirty", true, "saved", false));
    }
  }

  void dispose() {
    manager.removeFileBufferListener(listener);
    for (Loc l : held.values()) disconnect(l);
    held.clear();
  }

  /** 버퍼가 가리키는 디스크 파일 */
  private File fileOf(IFileBuffer buffer) {
    try {
      return buffer.getFileStore() == null ? null : buffer.getFileStore().toLocalFile(0, null);
    } catch (CoreException e) {
      return null;
    }
  }

  /** 절대 경로 → 위치. 열린 프로젝트 안이면 워크스페이스 파일로 다룬다(리소스 트리·마커·편집기와 맞물린다). */
  Loc locate(String abs) {
    File file = new File(abs).getAbsoluteFile();
    for (IFile f : root.findFilesForLocationURI(file.toURI())) {
      if (f.getProject().isOpen()) return new Loc(file, f.getFullPath(), LocationKind.IFILE, f);
    }
    return new Loc(file, Path.fromOSString(file.getPath()), LocationKind.LOCATION, null);
  }

  private ITextFileBuffer buffer(Loc l) {
    return manager.getTextFileBuffer(l.path(), l.kind());
  }

  /** 열려 있는 문서의 내용(편집기·버퍼). 없으면 null(사이드카가 디스크에서 읽는다). */
  String openText(String abs) {
    ITextFileBuffer b = buffer(locate(abs));
    return b == null ? null : b.getDocument().get();
  }

  /** 편집기에 열린 내용, 없으면 디스크 내용(파일 인코딩대로). 파일이 없으면 FileNotFoundException */
  String read(String abs) throws CoreException, IOException {
    Loc l = locate(abs);
    ITextFileBuffer b = buffer(l);
    if (b != null) return b.getDocument().get();
    if (!l.file().isFile()) throw new FileNotFoundException("파일이 없습니다: " + abs);
    manager.connect(l.path(), l.kind(), null);
    try {
      return buffer(l).getDocument().get();
    } finally {
      manager.disconnect(l.path(), l.kind(), null);
    }
  }

  /** 버퍼를 붙잡고 문서를 돌려준다. */
  private IDocument hold(Loc l) throws CoreException {
    if (!held.containsKey(l.path())) {
      manager.connect(l.path(), l.kind(), null);
      held.put(l.path(), l);
    }
    return buffer(l).getDocument();
  }

  private void disconnect(Loc l) {
    try {
      manager.disconnect(l.path(), l.kind(), null);
    } catch (CoreException e) {
      // 이미 놓였다.
    }
  }

  /** 깨끗해진(저장·되돌림) 버퍼를 놓는다. */
  private void releaseClean() {
    held.values().removeIf(l -> {
      ITextFileBuffer b = buffer(l);
      if (b != null && b.isDirty()) return false;
      disconnect(l);
      return true;
    });
  }

  /** 붙잡아 둔 버퍼 중 저장하지 않은 파일(이클립스를 닫을 때 묻는다) */
  List<File> heldDirty() {
    List<File> out = new ArrayList<>();
    for (Loc l : held.values()) {
      ITextFileBuffer b = buffer(l);
      if (b != null && b.isDirty()) out.add(l.file());
    }
    return out;
  }

  /** [start, end)를 text로 바꾼다(UTF-16 위치, 저장하지 않음). 범위가 틀리면 false */
  boolean replace(String abs, int start, int end, String text) throws CoreException {
    Loc l = locate(abs);
    if (!l.file().isFile()) return false;
    IDocument doc = hold(l);
    if (start < 0 || end < start || end > doc.getLength()) return false;
    try {
      doc.replace(start, end - start, text);
      return true;
    } catch (BadLocationException e) {
      return false;
    } finally {
      releaseClean();
    }
  }

  /** 새 파일을 만든다(빈 파일을 디스크에 만들고 내용은 저장하지 않은 채 둔다). 이미 있으면 false */
  boolean create(String abs, String text) throws CoreException, IOException {
    File file = new File(abs).getAbsoluteFile();
    if (file.exists()) return false;
    Files.createDirectories(file.getParentFile().toPath());
    Files.createFile(file.toPath());
    refresh(file.getParentFile());
    if (!text.isEmpty()) hold(locate(abs)).set(text);
    return true;
  }

  boolean save(String abs) throws CoreException {
    ITextFileBuffer b = buffer(locate(abs));
    if (b == null) return true;
    b.commit(null, true);
    releaseClean();
    return true;
  }

  /** 지운다. 워크스페이스 파일은 로컬 기록에 남겨 되살릴 수 있다. 없으면 true */
  boolean delete(String abs) throws CoreException, IOException {
    Loc l = locate(abs);
    if (!l.file().exists()) return true;
    Loc h = held.remove(l.path());
    if (h != null) disconnect(h);
    if (l.resource() != null) l.resource().delete(IResource.KEEP_HISTORY, null);
    else {
      Files.delete(l.file().toPath());
      refresh(l.file().getParentFile());
    }
    return true;
  }

  /** 옮긴다. 대상이 있거나, 저장하지 않은 변경이 있으면 false */
  boolean rename(String from, String to) throws CoreException, IOException {
    Loc src = locate(from);
    File dest = new File(to).getAbsoluteFile();
    if (!src.file().isFile() || dest.exists()) return false;
    ITextFileBuffer b = buffer(src);
    if (b != null && b.isDirty()) return false;
    Loc h = held.remove(src.path());
    if (h != null) disconnect(h);
    Files.createDirectories(dest.getParentFile().toPath());
    refresh(dest.getParentFile());
    IContainer destParent = container(dest.getParentFile());
    if (src.resource() != null && destParent != null) {
      // 워크스페이스 안에서 옮기면 열린 편집기도 따라간다.
      src.resource().move(destParent.getFullPath().append(dest.getName()), IResource.KEEP_HISTORY, null);
    } else {
      Files.move(src.file().toPath(), dest.toPath());
      refresh(src.file().getParentFile());
      refresh(dest.getParentFile());
    }
    return true;
  }

  /** 폴더에 맞는 워크스페이스 컨테이너(열린 프로젝트 안). 없으면 null */
  private IContainer container(File dir) {
    for (IContainer c : root.findContainersForLocationURI(dir.toURI())) {
      if (c.getType() != IResource.ROOT && c.getProject().isOpen()) return c;
    }
    return null;
  }

  /** 디스크에서 바꾼 뒤 워크스페이스가 알게 한다(가장 가까운 워크스페이스 폴더부터). */
  private void refresh(File dir) throws CoreException {
    for (File d = dir; d != null; d = d.getParentFile()) {
      IContainer c = container(d);
      if (c != null) {
        c.refreshLocal(IResource.DEPTH_INFINITE, null);
        return;
      }
    }
  }
}
