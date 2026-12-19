package io.github.doongchoong.codeagent;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Consumer;
import java.util.function.Function;

/**
 * 사이드카와 JSON-RPC 2.0을 줄 단위 JSON(한 줄에 메시지 하나, UTF-8)으로 주고받는다. 규격: docs/sidecar-protocol.md
 * <p>
 * 읽기는 전용 스레드 하나가 맡는다. 요청 처리기는 CompletableFuture를 돌려주므로(UI 스레드에서 끝나도 된다) 읽기 스레드를 막지 않는다.
 */
final class Rpc {
  /** 요청 처리기. 결과(Map·List·String·Number·Boolean·null)를 담은 future를 돌려준다. 실패하면 future를 예외로 끝낸다. */
  interface RequestHandler extends Function<Map<String, Object>, CompletableFuture<Object>> {}

  private final OutputStream out;
  private final Consumer<String> log;
  private final AtomicLong seq = new AtomicLong();
  private final Map<Long, CompletableFuture<Object>> pending = new ConcurrentHashMap<>();
  private final Map<String, RequestHandler> requests = new ConcurrentHashMap<>();
  private final Map<String, Consumer<Map<String, Object>>> notifications = new ConcurrentHashMap<>();
  private volatile boolean closed;
  private volatile Runnable onClose = () -> {};

  Rpc(InputStream in, OutputStream out, Consumer<String> log) {
    this.out = out;
    this.log = log;
    Thread reader = new Thread(() -> readLoop(in), "code-agent-sidecar-reader");
    reader.setDaemon(true);
    reader.start();
  }

  Rpc onRequest(String method, RequestHandler handler) {
    requests.put(method, handler);
    return this;
  }

  Rpc onNotification(String method, Consumer<Map<String, Object>> handler) {
    notifications.put(method, handler);
    return this;
  }

  /** 연결이 끊기면(사이드카가 끝나면) 한 번 부른다. 읽기 스레드에서 불린다. */
  void onClose(Runnable r) {
    onClose = r;
  }

  boolean isClosed() {
    return closed;
  }

  CompletableFuture<Object> request(String method, Map<String, Object> params) {
    CompletableFuture<Object> f = new CompletableFuture<>();
    if (closed) {
      f.completeExceptionally(new IOException("사이드카와 연결이 끊겼습니다."));
      return f;
    }
    long id = seq.incrementAndGet();
    pending.put(id, f);
    if (!write(MiniJson.obj("jsonrpc", "2.0", "id", id, "method", method, "params", params))) {
      pending.remove(id);
      f.completeExceptionally(new IOException("사이드카에 요청을 보내지 못했습니다."));
    }
    return f;
  }

  void notify(String method, Map<String, Object> params) {
    if (!closed) write(MiniJson.obj("jsonrpc", "2.0", "method", method, "params", params));
  }

  /** 한 줄을 통째로 쓴다. 여러 스레드가 동시에 써도 줄이 섞이지 않게 묶는다. */
  private synchronized boolean write(Map<String, Object> msg) {
    if (closed) return false;
    try {
      out.write((MiniJson.write(msg) + "\n").getBytes(StandardCharsets.UTF_8));
      out.flush();
      return true;
    } catch (IOException e) {
      log.accept("사이드카에 쓰지 못함: " + e.getMessage());
      return false;
    }
  }

  private void readLoop(InputStream in) {
    try (BufferedReader r = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
      String line;
      while ((line = r.readLine()) != null) {
        if (!line.isBlank()) dispatch(line);
      }
    } catch (IOException e) {
      if (!closed) log.accept("사이드카 출력을 읽지 못함: " + e.getMessage());
    } finally {
      close();
    }
  }

  void close() {
    if (closed) return;
    closed = true;
    IOException reason = new IOException("사이드카와 연결이 끊겼습니다.");
    for (CompletableFuture<Object> f : pending.values()) f.completeExceptionally(reason);
    pending.clear();
    try {
      out.close();
    } catch (IOException e) {
      // 이미 닫혔다.
    }
    onClose.run();
  }

  @SuppressWarnings("unchecked")
  private void dispatch(String line) {
    Map<String, Object> msg;
    try {
      msg = MiniJson.parseObject(line);
    } catch (IllegalArgumentException e) {
      // 사이드카는 stdout에 프로토콜만 쓴다. 다른 글이 섞였다면 남겨 두고 넘어간다.
      log.accept("사이드카가 JSON이 아닌 줄을 냄: " + line.substring(0, Math.min(200, line.length())));
      return;
    }
    Object method = msg.get("method");
    Object id = msg.get("id");
    Map<String, Object> params = msg.get("params") instanceof Map<?, ?> p ? (Map<String, Object>) p : Map.of();
    if (method == null) {
      CompletableFuture<Object> f = id instanceof Number n ? pending.remove(n.longValue()) : null;
      if (f == null) return;
      if (msg.get("error") instanceof Map<?, ?> err) f.completeExceptionally(new IOException(String.valueOf(err.get("message"))));
      else f.complete(msg.get("result"));
      return;
    }
    String name = String.valueOf(method);
    if (id == null) {
      Consumer<Map<String, Object>> h = notifications.get(name);
      if (h == null) return;
      try {
        h.accept(params);
      } catch (RuntimeException e) {
        log.accept(name + " 처리 실패: " + e);
      }
      return;
    }
    RequestHandler h = requests.get(name);
    if (h == null) {
      write(MiniJson.obj("jsonrpc", "2.0", "id", id, "error", MiniJson.obj("code", -32601, "message", "모르는 요청입니다: " + name)));
      return;
    }
    CompletableFuture<Object> f;
    try {
      f = h.apply(params);
    } catch (RuntimeException e) {
      f = CompletableFuture.failedFuture(e);
    }
    f.whenComplete((result, error) -> {
      if (error == null) {
        write(MiniJson.obj("jsonrpc", "2.0", "id", id, "result", result));
        return;
      }
      Throwable cause = error instanceof CompletionException && error.getCause() != null ? error.getCause() : error;
      String message = cause.getMessage() != null ? cause.getMessage() : cause.toString();
      write(MiniJson.obj("jsonrpc", "2.0", "id", id, "error", MiniJson.obj("code", -32000, "message", message)));
    });
  }
}
