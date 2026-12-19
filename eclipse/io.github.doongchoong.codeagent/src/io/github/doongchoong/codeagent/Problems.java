package io.github.doongchoong.codeagent;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import org.eclipse.core.resources.IMarker;
import org.eclipse.core.resources.IResource;
import org.eclipse.core.resources.ResourcesPlugin;
import org.eclipse.core.runtime.CoreException;
import org.eclipse.core.runtime.IPath;
import org.eclipse.core.runtime.jobs.Job;

/**
 * 문제 목록(problems/*): 워크스페이스의 문제 마커. 이클립스는 저장해서 빌드한 뒤에 마커를 고친다
 * (저장하지 않은 편집기 내용의 오류는 편집기 표시만 있고 마커가 없다). 그래서 VS Code보다 늦게 반영될 수 있다.
 */
final class Problems {
  /** 한 번에 넘기는 최대 개수(사이드카가 다시 작업 폴더·막힌 경로로 거른다) */
  private static final int MAX = 5000;

  private Problems() {}

  static List<Map<String, Object>> list() throws CoreException {
    List<Map<String, Object>> out = new ArrayList<>();
    for (IMarker m : ResourcesPlugin.getWorkspace().getRoot().findMarkers(IMarker.PROBLEM, true, IResource.DEPTH_INFINITE)) {
      IPath loc = m.getResource().getLocation();
      if (loc == null || m.getResource().getType() != IResource.FILE) continue;
      String severity = switch (m.getAttribute(IMarker.SEVERITY, -1)) {
        case IMarker.SEVERITY_ERROR -> "error";
        case IMarker.SEVERITY_WARNING -> "warning";
        case IMarker.SEVERITY_INFO -> "info";
        default -> null;
      };
      String message = m.getAttribute(IMarker.MESSAGE, null);
      if (severity == null || message == null) continue;
      Map<String, Object> p = MiniJson.obj("abs", loc.toOSString(), "line", Math.max(1, m.getAttribute(IMarker.LINE_NUMBER, 1)), "column", 1,
          "severity", severity, "message", message);
      String source = m.getAttribute(IMarker.SOURCE_ID, null);
      if (source != null && !source.isBlank()) p.put("source", source);
      int id = m.getAttribute("id", -1);
      if (id >= 0) p.put("code", Integer.toString(id));
      out.add(p);
      if (out.size() >= MAX) break;
    }
    return out;
  }

  /** 고친 직후 빌드가 마커를 고칠 때까지 잠깐 기다린다(최대 3초). UI 스레드가 아닌 곳에서 부른다. */
  static void settle() throws InterruptedException {
    long end = System.currentTimeMillis() + 3000;
    Thread.sleep(500);
    while (System.currentTimeMillis() < end && building()) Thread.sleep(100);
  }

  private static boolean building() {
    return Job.getJobManager().find(ResourcesPlugin.FAMILY_AUTO_BUILD).length > 0
        || Job.getJobManager().find(ResourcesPlugin.FAMILY_MANUAL_BUILD).length > 0;
  }
}
