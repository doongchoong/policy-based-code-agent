package io.github.doongchoong.codeagent;

import java.io.IOException;
import java.io.InputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import org.eclipse.core.runtime.Platform;
import org.eclipse.core.runtime.preferences.DefaultScope;
import org.eclipse.core.runtime.preferences.IEclipsePreferences;
import org.eclipse.core.runtime.preferences.IEclipsePreferences.IPreferenceChangeListener;
import org.eclipse.core.runtime.preferences.InstanceScope;
import org.osgi.framework.Bundle;
import org.osgi.framework.FrameworkUtil;
import org.osgi.service.prefs.BackingStoreException;

/**
 * 에이전트 설정. 값은 이클립스 환경설정(플러그인 이름 아래)에 글로 둔다. 목록은 줄마다 하나씩 쓴다.
 * <ul>
 * <li>키·종류·기본값·설명은 node/settings.json(scripts/eclipse-node.mjs가 package.json에서 만든다)에서 읽는다. VS Code와 같은 목록이다.</li>
 * <li>값을 찾는 순서: 사용자 값(인스턴스) → 배포 기본값(-pluginCustomization이 넣은 기본 범위) → 없으면 사이드카가 core 기본값을 쓴다.</li>
 * <li>글을 제 종류(숫자·참거짓·목록)로 바꾸는 일은 사이드카가 한다(src/sidecar/remoteIde.ts의 pickSettings).</li>
 * </ul>
 */
final class Settings {
  /** 사이드카에 넘기지 않는 이클립스 전용 설정: Node 실행 파일 경로 */
  static final String NODE_PATH = "nodePath";

  /** 설정 하나. type은 VS Code 설정 정의의 type(string·number·boolean·array) */
  record Entry(String key, String type, String defaultText, List<String> choices, String description) {}

  private static List<Entry> schema;

  private Settings() {}

  static String qualifier() {
    return FrameworkUtil.getBundle(Settings.class).getSymbolicName();
  }

  static IEclipsePreferences instance() {
    return InstanceScope.INSTANCE.getNode(qualifier());
  }

  /** 설정 목록(node/settings.json). 없으면 빈 목록 */
  @SuppressWarnings("unchecked")
  static synchronized List<Entry> schema() {
    if (schema != null) return schema;
    List<Entry> out = new ArrayList<>();
    Bundle bundle = FrameworkUtil.getBundle(Settings.class);
    URL url = bundle.getEntry("node/settings.json");
    if (url != null) {
      try (InputStream in = url.openStream()) {
        Map<String, Object> doc = MiniJson.parseObject(new String(in.readAllBytes(), StandardCharsets.UTF_8));
        for (Object o : (List<Object>) doc.get("settings")) {
          Map<String, Object> m = (Map<String, Object>) o;
          List<String> choices = new ArrayList<>();
          if (m.get("enum") instanceof List<?> l) for (Object c : l) choices.add(String.valueOf(c));
          out.add(new Entry(String.valueOf(m.get("key")), String.valueOf(m.get("type")), String.valueOf(m.getOrDefault("default", "")), choices,
              String.valueOf(m.getOrDefault("description", ""))));
        }
      } catch (IOException | RuntimeException e) {
        ChatView.warn("설정 목록(node/settings.json)을 읽지 못함: " + e);
      }
    }
    schema = List.copyOf(out);
    return schema;
  }

  /** 값이 있는 키만(사용자 값 또는 배포 기본값). 사이드카의 initialize·settings/changed에 넘긴다. */
  static Map<String, Object> read() {
    Map<String, Object> out = new LinkedHashMap<>();
    for (Entry e : schema()) {
      String v = Platform.getPreferencesService().getString(qualifier(), e.key(), null, null);
      if (v != null) out.put(e.key(), v);
    }
    return out;
  }

  /** 지금 값(설정 화면에 보일 글) */
  static String current(Entry e) {
    String v = Platform.getPreferencesService().getString(qualifier(), e.key(), null, null);
    return v != null ? v : defaultText(e);
  }

  /** 기본값: 배포 기본값이 있으면 그것, 없으면 core 기본값 */
  static String defaultText(Entry e) {
    String v = DefaultScope.INSTANCE.getNode(qualifier()).get(e.key(), null);
    return v != null ? v : e.defaultText();
  }

  /** 사용자 값을 바꾼다. 기본값과 같으면 사용자 값을 지운다(배포 기본값이 바뀌면 따라가게). */
  static void put(Entry e, String text) {
    if (text.equals(defaultText(e))) instance().remove(e.key());
    else instance().put(e.key(), text);
  }

  /** 사이드카의 settings/update: 값(글·숫자·참거짓·목록)을 글로 바꿔 사용자 값에 둔다. */
  static void update(String key, Object value) throws BackingStoreException {
    Entry e = schema().stream().filter(x -> x.key().equals(key)).findFirst().orElseThrow(() -> new IllegalArgumentException("모르는 설정입니다: " + key));
    put(e, toText(value));
    instance().flush();
  }

  static String toText(Object value) {
    if (value == null) return "";
    if (value instanceof List<?> l) {
      List<String> lines = new ArrayList<>();
      for (Object x : l) lines.add(String.valueOf(x));
      return String.join("\n", lines);
    }
    if (value instanceof Double d && d == Math.rint(d)) return Long.toString(d.longValue());
    return String.valueOf(value);
  }

  /** 사용자 값이 바뀌면 부른다. 돌려준 Runnable로 그만 듣는다. */
  static Runnable listen(Runnable onChange) {
    IPreferenceChangeListener l = event -> onChange.run();
    instance().addPreferenceChangeListener(l);
    return () -> instance().removePreferenceChangeListener(l);
  }

  static String nodePath() {
    return Platform.getPreferencesService().getString(qualifier(), NODE_PATH, "", null).trim();
  }
}
