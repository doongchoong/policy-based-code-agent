package io.github.doongchoong.codeagent;

import org.eclipse.jface.notifications.NotificationPopup;
import org.eclipse.swt.widgets.Display;

/**
 * 오른쪽 아래에 잠깐 뜨는 알림(org.eclipse.jface.notifications의 NotificationPopup 빌더, 이클립스 4.22 무렵부터). 이 번들이나 빌더가
 * 없는 이클립스에서는 부르는 순간 LinkageError가 나므로, 부르는 쪽(Workbench.message)이 잡아 작은 창으로 대신 보인다.
 * 그래서 이 이름은 이 클래스에만 둔다.
 */
final class Notifications {
  private Notifications() {}

  static void show(Display display, String title, String text) {
    NotificationPopup.forDisplay(display).title(title, true).text(text).delay(6000).open();
  }
}
