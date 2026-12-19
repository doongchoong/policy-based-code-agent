package io.github.doongchoong.codeagent;

import org.eclipse.core.commands.AbstractHandler;
import org.eclipse.core.commands.ExecutionEvent;

/** 편집기에서 고른 줄을 입력창에 첨부한다(편집기 오른쪽 클릭 메뉴, Ctrl+Alt+K / Cmd+Alt+K). VS Code의 codeAgent.attachSelection과 같다. */
public class AttachSelectionHandler extends AbstractHandler {
  @Override
  public Object execute(ExecutionEvent event) {
    Sidecar.get().command("host/attachFromEditor");
    return null;
  }
}
