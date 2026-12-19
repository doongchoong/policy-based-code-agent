package io.github.doongchoong.codeagent;

import org.eclipse.core.commands.AbstractHandler;
import org.eclipse.core.commands.ExecutionEvent;

/** 새 대화(채팅 뷰 도구 막대) */
public class NewChatHandler extends AbstractHandler {
  @Override
  public Object execute(ExecutionEvent event) {
    Sidecar.get().command("host/newChat");
    return null;
  }
}
