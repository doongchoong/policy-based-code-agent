package io.github.doongchoong.codeagent;

import java.io.File;
import java.util.ArrayList;
import java.util.List;

import org.eclipse.core.runtime.Platform;

/**
 * Node 실행 파일 찾기. 환경설정의 'Node 실행 파일'이 있으면 그것만 쓴다.
 * 없으면 PATH와 흔한 설치 위치를 본다. 맥에서 Dock으로 띄운 이클립스는 셸의 PATH를 모르므로 Homebrew 위치를 따로 본다.
 */
final class NodeLocator {
  private NodeLocator() {}

  /** 찾은 경로. 없으면 null */
  static String find() {
    String configured = Settings.nodePath();
    if (!configured.isEmpty()) return new File(configured).canExecute() ? configured : null;
    boolean windows = Platform.OS_WIN32.equals(Platform.getOS());
    String exe = windows ? "node.exe" : "node";
    for (String dir : candidates(windows)) {
      File f = new File(dir, exe);
      if (f.isFile() && f.canExecute()) return f.getAbsolutePath();
    }
    return null;
  }

  private static List<String> candidates(boolean windows) {
    List<String> dirs = new ArrayList<>();
    String path = System.getenv("PATH");
    if (path != null) for (String d : path.split(File.pathSeparator)) if (!d.isBlank()) dirs.add(d);
    if (windows) {
      for (String env : new String[] { "ProgramFiles", "ProgramFiles(x86)" }) {
        String base = System.getenv(env);
        if (base != null) dirs.add(base + "\\nodejs");
      }
    } else {
      dirs.add("/opt/homebrew/bin");
      dirs.add("/usr/local/bin");
      dirs.add("/usr/bin");
      String home = System.getProperty("user.home");
      if (home != null) dirs.add(home + "/.volta/bin");
    }
    return dirs;
  }
}
