package io.github.doongchoong.codeagent;

import java.util.LinkedHashMap;
import java.util.Map;

import org.eclipse.jface.dialogs.MessageDialog;
import org.eclipse.jface.preference.PreferencePage;
import org.eclipse.swt.SWT;
import org.eclipse.swt.layout.GridData;
import org.eclipse.swt.layout.GridLayout;
import org.eclipse.swt.widgets.Button;
import org.eclipse.swt.widgets.Combo;
import org.eclipse.swt.widgets.Composite;
import org.eclipse.swt.widgets.Control;
import org.eclipse.swt.widgets.Label;
import org.eclipse.swt.widgets.Text;
import org.eclipse.ui.IWorkbench;
import org.eclipse.ui.IWorkbenchPreferencePage;
import org.osgi.service.prefs.BackingStoreException;

/**
 * 환경설정 → 정책 기반 코드 에이전트. 칸은 node/settings.json(VS Code 설정과 같은 목록)에서 만든다.
 * 원격 설정이 값을 주면 원격 값이 앞선다(core가 정한다). 여기 값은 이 사용자의 로컬 값이다.
 */
public class SettingsPage extends PreferencePage implements IWorkbenchPreferencePage {
  public static final String ID = "io.github.doongchoong.codeagent.settings";
  private static final int WIDTH = 520;

  private final Map<Settings.Entry, Control> fields = new LinkedHashMap<>();
  private Text nodePath;
  /** 설정 화면을 열며 받은 검색어(codeAgent.<키>). 그 칸으로 간다. */
  private Object data;

  @Override
  public void init(IWorkbench workbench) {
    setDescription("에이전트 설정입니다. 원격 설정(configUrl)이 값을 주면 그 값이 앞섭니다. 목록은 한 줄에 하나씩 씁니다.");
  }

  @Override
  protected Control createContents(Composite parent) {
    Composite box = new Composite(parent, SWT.NONE);
    box.setLayout(new GridLayout(1, false));
    for (Settings.Entry e : Settings.schema()) fields.put(e, field(box, e));
    if (fields.isEmpty()) label(box, "설정 목록(node/settings.json)이 플러그인에 없습니다. npm run eclipse:prepare로 플러그인을 다시 만드세요.", false);

    heading(box, "Node 실행 파일");
    nodePath = new Text(box, SWT.SINGLE | SWT.BORDER);
    nodePath.setLayoutData(wide());
    nodePath.setText(Settings.instance().get(Settings.NODE_PATH, ""));
    label(box, "에이전트 코어를 돌릴 Node.js(18 이상) 경로. 비우면 PATH와 흔한 설치 위치에서 찾습니다. 바꾸면 이클립스를 다시 시작해야 적용됩니다.", true);

    heading(box, "API 토큰");
    Composite buttons = new Composite(box, SWT.NONE);
    buttons.setLayout(new GridLayout(2, false));
    Button set = new Button(buttons, SWT.PUSH);
    set.setText("API 토큰 설정…");
    set.addListener(SWT.Selection, ev -> run(() -> Token.prompt(getShell())));
    Button clear = new Button(buttons, SWT.PUSH);
    clear.setText("토큰 지우기");
    clear.addListener(SWT.Selection, ev -> run(() -> {
      Token.clear();
      MessageDialog.openInformation(getShell(), Workbench.TITLE, "토큰을 지웠습니다.");
    }));
    label(box, "LLM API에 보낼 토큰(Bearer)입니다. 이클립스 보안 저장소에 암호화해 두고, LLM API와 같은 출처인 주소에만 보냅니다.", true);
    focusQuery();
    return box;
  }

  private Control field(Composite box, Settings.Entry e) {
    String now = Settings.current(e);
    Control c;
    if (!e.choices().isEmpty()) {
      heading(box, e.key());
      Combo combo = new Combo(box, SWT.READ_ONLY);
      combo.setItems(e.choices().toArray(String[]::new));
      combo.select(Math.max(0, e.choices().indexOf(now)));
      c = combo;
    } else if ("boolean".equals(e.type())) {
      Button check = new Button(box, SWT.CHECK);
      check.setText(e.key());
      check.setFont(org.eclipse.jface.resource.JFaceResources.getBannerFont());
      check.setSelection("true".equals(now.trim()));
      c = check;
    } else if ("array".equals(e.type())) {
      heading(box, e.key());
      Text t = new Text(box, SWT.MULTI | SWT.BORDER | SWT.V_SCROLL | SWT.WRAP);
      GridData gd = wide();
      gd.heightHint = t.getLineHeight() * 6;
      t.setLayoutData(gd);
      t.setText(now);
      c = t;
    } else {
      heading(box, e.key());
      Text t = new Text(box, SWT.SINGLE | SWT.BORDER);
      t.setText(now);
      c = t;
    }
    if (!(c instanceof Text t && (t.getStyle() & SWT.MULTI) != 0)) c.setLayoutData(wide());
    label(box, e.description(), true);
    return c;
  }

  private static GridData wide() {
    GridData gd = new GridData(SWT.FILL, SWT.CENTER, true, false);
    gd.widthHint = WIDTH;
    return gd;
  }

  private static void heading(Composite box, String text) {
    Label l = new Label(box, SWT.NONE);
    l.setText(text);
    l.setFont(org.eclipse.jface.resource.JFaceResources.getBannerFont());
    GridData gd = new GridData();
    gd.verticalIndent = 8;
    l.setLayoutData(gd);
  }

  private static void label(Composite box, String text, boolean dim) {
    Label l = new Label(box, SWT.WRAP);
    l.setText(text);
    if (dim) l.setForeground(box.getDisplay().getSystemColor(SWT.COLOR_WIDGET_DARK_SHADOW));
    GridData gd = new GridData(SWT.FILL, SWT.TOP, true, false);
    gd.widthHint = WIDTH;
    l.setLayoutData(gd);
  }

  private static String text(Control c) {
    if (c instanceof Combo combo) return combo.getText();
    if (c instanceof Button b) return Boolean.toString(b.getSelection());
    return ((Text) c).getText().replace("\r\n", "\n").strip();
  }

  private static void set(Control c, String value) {
    if (c instanceof Combo combo) combo.select(Math.max(0, combo.indexOf(value)));
    else if (c instanceof Button b) b.setSelection("true".equals(value.trim()));
    else ((Text) c).setText(value);
  }

  @Override
  public boolean performOk() {
    for (Map.Entry<Settings.Entry, Control> f : fields.entrySet()) {
      String v = text(f.getValue());
      if ("number".equals(f.getKey().type()) && !v.isEmpty() && !isCount(v)) {
        setErrorMessage(f.getKey().key() + ": 0 이상의 숫자를 넣으세요.");
        f.getValue().setFocus();
        return false;
      }
    }
    setErrorMessage(null);
    for (Map.Entry<Settings.Entry, Control> f : fields.entrySet()) Settings.put(f.getKey(), text(f.getValue()));
    String node = nodePath == null ? "" : nodePath.getText().strip();
    if (node.isEmpty()) Settings.instance().remove(Settings.NODE_PATH);
    else Settings.instance().put(Settings.NODE_PATH, node);
    try {
      Settings.instance().flush();
    } catch (BackingStoreException e) {
      setErrorMessage("설정을 저장하지 못했습니다: " + e.getMessage());
      return false;
    }
    return true;
  }

  private static boolean isCount(String v) {
    try {
      return Double.parseDouble(v) >= 0;
    } catch (NumberFormatException e) {
      return false;
    }
  }

  @Override
  protected void performDefaults() {
    for (Map.Entry<Settings.Entry, Control> f : fields.entrySet()) set(f.getValue(), Settings.defaultText(f.getKey()));
    if (nodePath != null) nodePath.setText("");
    super.performDefaults();
  }

  @Override
  public void applyData(Object data) {
    this.data = data;
    focusQuery();
  }

  /** 검색어가 codeAgent.<키>이면 그 칸에 포커스를 준다(오류 문구의 '설정 열기' 버튼). */
  private void focusQuery() {
    if (!(data instanceof String q) || !q.startsWith("codeAgent.")) return;
    String key = q.substring("codeAgent.".length());
    for (Map.Entry<Settings.Entry, Control> f : fields.entrySet()) {
      if (f.getKey().key().equals(key) && !f.getValue().isDisposed()) {
        f.getValue().setFocus();
        return;
      }
    }
  }

  private interface Action {
    void run() throws Exception;
  }

  private void run(Action a) {
    try {
      a.run();
    } catch (Exception e) {
      MessageDialog.openError(getShell(), Workbench.TITLE, e.getMessage() != null ? e.getMessage() : e.toString());
    }
  }
}
