package io.github.doongchoong.codeagent;

import java.io.IOException;

import org.eclipse.equinox.security.storage.ISecurePreferences;
import org.eclipse.equinox.security.storage.SecurePreferencesFactory;
import org.eclipse.equinox.security.storage.StorageException;
import org.eclipse.jface.dialogs.InputDialog;
import org.eclipse.jface.window.Window;
import org.eclipse.swt.SWT;
import org.eclipse.swt.widgets.Shell;

/**
 * API 토큰. 이클립스 보안 저장소(Secure Storage)에 암호화해 둔다(맥은 키체인이 암호를 지킨다).
 * VS Code의 API 키 방식(src/vsc/auth/apiKey.ts)과 같다: 사람이 넣고, LLM API와 같은 출처에만 보낸다(사이드카가 지킨다).
 * 보안 저장소는 처음 쓸 때 암호를 묻는 창을 띄울 수 있어 UI 스레드에서 부른다.
 */
final class Token {
  private static final String KEY = "token";

  private Token() {}

  private static ISecurePreferences node() {
    return SecurePreferencesFactory.getDefault().node(Settings.qualifier());
  }

  /** 저장한 토큰. 없거나 비었으면 null */
  static String get() throws StorageException {
    String v = node().get(KEY, null);
    return v == null || v.isBlank() ? null : v;
  }

  static void set(String value) throws StorageException, IOException {
    ISecurePreferences n = node();
    n.put(KEY, value.trim(), true);
    n.flush();
  }

  static void clear() throws IOException {
    ISecurePreferences n = node();
    n.remove(KEY);
    n.flush();
  }

  /** 토큰을 묻고 저장한다. 저장했으면 true */
  static boolean prompt(Shell shell) throws StorageException, IOException {
    InputDialog d = new InputDialog(shell, "API 토큰",
        "LLM API에 보낼 토큰(Bearer)입니다. 이클립스 보안 저장소에 암호화해 두고, LLM API와 같은 출처인 주소에만 보냅니다.", "", null) {
      @Override
      protected int getInputTextStyle() {
        return SWT.SINGLE | SWT.BORDER | SWT.PASSWORD;
      }
    };
    if (d.open() != Window.OK) return false;
    set(d.getValue());
    return true;
  }
}
