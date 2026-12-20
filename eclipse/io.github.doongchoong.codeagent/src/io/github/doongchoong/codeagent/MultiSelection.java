package io.github.doongchoong.codeagent;

import org.eclipse.jface.text.IMultiTextSelection;
import org.eclipse.jface.text.IRegion;
import org.eclipse.jface.viewers.ISelection;

/**
 * 여러 곳 선택(IMultiTextSelection)은 이클립스 4.22에 생겼다. 그 전 버전에서는 이 이름을 쓰는 코드가 도는 순간 LinkageError가 나므로,
 * 이 이름은 여기(Impl)에만 두고 부르는 쪽(EditorTracker)은 regions()만 쓴다. 없으면 선택 하나만 보낸다.
 */
final class MultiSelection {
  private MultiSelection() {}

  private static volatile boolean missing;

  /** 둘 이상의 선택 영역. 하나뿐이거나 이 기능이 없는 이클립스면 null */
  static IRegion[] regions(ISelection sel) {
    if (missing || sel == null) return null;
    try {
      return Impl.regions(sel);
    } catch (LinkageError e) {
      missing = true;
      return null;
    }
  }

  private static final class Impl {
    static IRegion[] regions(ISelection sel) {
      if (!(sel instanceof IMultiTextSelection multi)) return null;
      IRegion[] r = multi.getRegions();
      return r != null && r.length > 1 ? r : null;
    }
  }
}
