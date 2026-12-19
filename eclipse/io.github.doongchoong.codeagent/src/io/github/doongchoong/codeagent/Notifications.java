package io.github.doongchoong.codeagent;

import org.eclipse.jface.notifications.NotificationPopup;
import org.eclipse.swt.widgets.Display;

/**
 * 오른쪽 아래에 잠깐 뜨는 알림(org.eclipse.jface.notifications). 이 번들이 없는 이클립스에서는 부르는 순간 LinkageError가 나므로,
 * 부르는 쪽(Workbench.message)이 잡아 로그로 돌린다. 그래서 이 클래스만 따로 둔다.
 */
final class Notifications {
  private Notifications() {}

  static void show(Display display, String title, String text) {
    NotificationPopup.forDisplay(display).title(title, true).text(text).delay(6000).open();
  }
}
