package io.github.doongchoong.codeagent;

import java.math.BigInteger;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 화면과 주고받는 JSON을 읽고 쓰는 작은 도구. 이클립스 설치마다 JSON 라이브러리가 있다고 기댈 수 없어 직접 둔다.
 * 값은 Map(객체, 순서 유지), List(배열), String, Long·Double(숫자), Boolean, null로 다룬다.
 */
final class MiniJson {
  private MiniJson() {}

  /** JSON 글 하나를 읽는다. 모양이 틀리면 IllegalArgumentException. */
  static Object parse(String text) {
    Reader r = new Reader(text);
    r.skipSpace();
    Object v = r.value();
    r.skipSpace();
    if (r.pos != text.length()) throw r.error("끝 뒤에 글이 더 있습니다");
    return v;
  }

  /** JSON 객체를 읽는다. 객체가 아니면 IllegalArgumentException. */
  @SuppressWarnings("unchecked")
  static Map<String, Object> parseObject(String text) {
    Object v = parse(text);
    if (!(v instanceof Map)) throw new IllegalArgumentException("JSON 객체가 아닙니다");
    return (Map<String, Object>) v;
  }

  /** 키와 값을 번갈아 받아 순서를 지킨 객체를 만든다. obj("type", "notice", "text", "…") */
  static Map<String, Object> obj(Object... keyValues) {
    if (keyValues.length % 2 != 0) throw new IllegalArgumentException("키와 값의 짝이 맞지 않습니다");
    Map<String, Object> m = new LinkedHashMap<>();
    for (int i = 0; i < keyValues.length; i += 2) m.put(String.valueOf(keyValues[i]), keyValues[i + 1]);
    return m;
  }

  /** 값 → JSON 글 */
  static String write(Object v) {
    StringBuilder b = new StringBuilder();
    write(b, v);
    return b.toString();
  }

  private static void write(StringBuilder b, Object v) {
    if (v == null) {
      b.append("null");
    } else if (v instanceof String s) {
      quote(b, s);
    } else if (v instanceof Boolean || v instanceof Integer || v instanceof Long || v instanceof BigInteger) {
      b.append(v);
    } else if (v instanceof Number n) {
      double d = n.doubleValue();
      if (Double.isNaN(d) || Double.isInfinite(d)) throw new IllegalArgumentException("JSON에 쓸 수 없는 숫자: " + d);
      b.append(d == Math.rint(d) && Math.abs(d) < 1e15 ? Long.toString((long) d) : Double.toString(d));
    } else if (v instanceof Map<?, ?> m) {
      b.append('{');
      boolean first = true;
      for (Map.Entry<?, ?> e : m.entrySet()) {
        if (!first) b.append(',');
        first = false;
        quote(b, String.valueOf(e.getKey()));
        b.append(':');
        write(b, e.getValue());
      }
      b.append('}');
    } else if (v instanceof Iterable<?> it) {
      b.append('[');
      boolean first = true;
      for (Object x : it) {
        if (!first) b.append(',');
        first = false;
        write(b, x);
      }
      b.append(']');
    } else {
      throw new IllegalArgumentException("JSON에 쓸 수 없는 값: " + v.getClass().getName());
    }
  }

  /**
   * 글을 JSON 문자열로 쓴다. U+2028·U+2029도 이스케이프한다:
   * JSON으로는 맞지만 browser.execute("codeAgent.receive(" + json + ")")처럼 JS 코드에 끼우면 줄바꿈이 되기 때문이다.
   */
  private static void quote(StringBuilder b, String s) {
    b.append('"');
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      switch (c) {
        case '"' -> b.append("\\\"");
        case '\\' -> b.append("\\\\");
        case '\n' -> b.append("\\n");
        case '\r' -> b.append("\\r");
        case '\t' -> b.append("\\t");
        case '\b' -> b.append("\\b");
        case '\f' -> b.append("\\f");
        default -> {
          if (c < 0x20 || c == '\u2028' || c == '\u2029') b.append(String.format("\\u%04x", (int) c));
          else b.append(c);
        }
      }
    }
    b.append('"');
  }

  private static final class Reader {
    final String s;
    int pos;

    Reader(String s) {
      this.s = s;
    }

    IllegalArgumentException error(String what) {
      return new IllegalArgumentException("JSON을 읽지 못함(" + pos + "번째 글자): " + what);
    }

    void skipSpace() {
      while (pos < s.length() && " \t\r\n".indexOf(s.charAt(pos)) >= 0) pos++;
    }

    char peek() {
      if (pos >= s.length()) throw error("글이 일찍 끝났습니다");
      return s.charAt(pos);
    }

    void expect(char c) {
      if (peek() != c) throw error("'" + c + "'가 와야 합니다");
      pos++;
    }

    Object value() {
      char c = peek();
      return switch (c) {
        case '{' -> object();
        case '[' -> array();
        case '"' -> string();
        case 't' -> literal("true", Boolean.TRUE);
        case 'f' -> literal("false", Boolean.FALSE);
        case 'n' -> literal("null", null);
        default -> {
          if (c == '-' || (c >= '0' && c <= '9')) yield number();
          throw error("값이 와야 합니다");
        }
      };
    }

    Object literal(String word, Object v) {
      if (!s.startsWith(word, pos)) throw error(word + "가 와야 합니다");
      pos += word.length();
      return v;
    }

    Map<String, Object> object() {
      expect('{');
      Map<String, Object> m = new LinkedHashMap<>();
      skipSpace();
      if (peek() == '}') {
        pos++;
        return m;
      }
      while (true) {
        skipSpace();
        if (peek() != '"') throw error("키는 문자열이어야 합니다");
        String key = string();
        skipSpace();
        expect(':');
        skipSpace();
        m.put(key, value());
        skipSpace();
        char c = peek();
        pos++;
        if (c == '}') return m;
        if (c != ',') throw error("',' 또는 '}'가 와야 합니다");
      }
    }

    List<Object> array() {
      expect('[');
      List<Object> list = new ArrayList<>();
      skipSpace();
      if (peek() == ']') {
        pos++;
        return list;
      }
      while (true) {
        skipSpace();
        list.add(value());
        skipSpace();
        char c = peek();
        pos++;
        if (c == ']') return list;
        if (c != ',') throw error("',' 또는 ']'가 와야 합니다");
      }
    }

    String string() {
      expect('"');
      StringBuilder b = new StringBuilder();
      while (true) {
        char c = peek();
        pos++;
        if (c == '"') return b.toString();
        if (c < 0x20) throw error("문자열 안에 제어 문자가 있습니다");
        if (c != '\\') {
          b.append(c);
          continue;
        }
        char e = peek();
        pos++;
        switch (e) {
          case '"', '\\', '/' -> b.append(e);
          case 'n' -> b.append('\n');
          case 'r' -> b.append('\r');
          case 't' -> b.append('\t');
          case 'b' -> b.append('\b');
          case 'f' -> b.append('\f');
          case 'u' -> {
            if (pos + 4 > s.length()) throw error("\\u 뒤에 16진수 네 자리가 와야 합니다");
            try {
              b.append((char) Integer.parseInt(s.substring(pos, pos + 4), 16));
            } catch (NumberFormatException ex) {
              throw error("\\u 뒤에 16진수 네 자리가 와야 합니다");
            }
            pos += 4;
          }
          default -> throw error("모르는 이스케이프 \\" + e);
        }
      }
    }

    Object number() {
      int start = pos;
      if (s.charAt(pos) == '-') pos++;
      while (pos < s.length() && "0123456789+-.eE".indexOf(s.charAt(pos)) >= 0) pos++;
      String t = s.substring(start, pos);
      try {
        if (t.indexOf('.') < 0 && t.indexOf('e') < 0 && t.indexOf('E') < 0) {
          BigInteger n = new BigInteger(t);
          return n.bitLength() < 64 ? (Object) n.longValue() : (Object) n.doubleValue();
        }
        return Double.parseDouble(t);
      } catch (NumberFormatException ex) {
        throw error("숫자가 아닙니다: " + t);
      }
    }
  }
}
