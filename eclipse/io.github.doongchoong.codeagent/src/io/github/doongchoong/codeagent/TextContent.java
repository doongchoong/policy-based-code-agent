package io.github.doongchoong.codeagent;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;

import org.eclipse.compare.IEncodedStreamContentAccessor;
import org.eclipse.compare.ITypedElement;
import org.eclipse.core.resources.IEncodedStorage;
import org.eclipse.core.runtime.IPath;
import org.eclipse.jface.resource.ImageDescriptor;
import org.eclipse.swt.graphics.Image;
import org.eclipse.ui.IPersistableElement;
import org.eclipse.ui.IStorageEditorInput;

/**
 * 메모리에 있는 글(변경 세트의 원본·제안 내용). 비교 화면의 한쪽(ITypedElement)으로도, 읽기 전용 편집기의 입력(IStorageEditorInput)으로도 쓴다.
 * 디스크 파일이 아니므로 저장할 수 없다.
 */
final class TextContent implements ITypedElement, IEncodedStreamContentAccessor, IEncodedStorage, IStorageEditorInput {
  private final String name;
  /** 파일 이름(확장자로 비교 화면의 문법 색을 고른다) */
  private final String fileName;
  private final String text;

  TextContent(String name, String fileName, String text) {
    this.name = name;
    this.fileName = fileName;
    this.text = text;
  }

  @Override
  public String getName() {
    return name;
  }

  @Override
  public Image getImage() {
    return null;
  }

  /** 비교 화면은 이 값(확장자)으로 내용 비교기·문법 색을 고른다. */
  @Override
  public String getType() {
    int dot = fileName.lastIndexOf('.');
    return dot >= 0 && dot < fileName.length() - 1 ? fileName.substring(dot + 1) : ITypedElement.TEXT_TYPE;
  }

  @Override
  public InputStream getContents() {
    return new ByteArrayInputStream(text.getBytes(StandardCharsets.UTF_8));
  }

  @Override
  public String getCharset() {
    return StandardCharsets.UTF_8.name();
  }

  @Override
  public IPath getFullPath() {
    return null;
  }

  @Override
  public boolean isReadOnly() {
    return true;
  }

  @Override
  public TextContent getStorage() {
    return this;
  }

  @Override
  public boolean exists() {
    return false;
  }

  @Override
  public ImageDescriptor getImageDescriptor() {
    return ImageDescriptor.getMissingImageDescriptor();
  }

  @Override
  public IPersistableElement getPersistable() {
    return null;
  }

  @Override
  public String getToolTipText() {
    return name;
  }

  @Override
  public <T> T getAdapter(Class<T> adapter) {
    return null;
  }

  /** 같은 글을 다시 열면 이미 연 편집기를 쓴다. */
  @Override
  public boolean equals(Object o) {
    return o instanceof TextContent t && t.name.equals(name) && t.text.equals(text);
  }

  @Override
  public int hashCode() {
    return name.hashCode() * 31 + text.hashCode();
  }
}
