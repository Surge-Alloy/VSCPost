import {projectLineEndings} from '../src/lineEndings';

/** Controls a visual line-ending mirror without changing the editor value. */
export interface LineEndingEditor {
  /** Refreshes the mirror after a programmatic value change. */
  refresh(): void;
  /** Hides the complete editor, including the mirror and its minimum height. */
  setVisible(visible: boolean): void;
  /** Enables or disables line-ending decorations. */
  setEnabled(enabled: boolean): void;
}

/**
 * Adds an inert visual mirror behind a textarea. The textarea remains the only
 * editable and selectable source. Browser textarea values normalize CRLF/CR
 * to LF, so callers must provide the preserved source when it is available.
 */
export function lineEndingEditor(textarea: HTMLTextAreaElement, readSource: () => string): LineEndingEditor {
  const frame = document.createElement('div');
  frame.className = 'line-ending-editor';
  textarea.replaceWith(frame);

  const mirror = document.createElement('pre');
  mirror.className = 'line-ending-mirror';
  mirror.setAttribute('aria-hidden', 'true');
  frame.append(mirror, textarea);

  let enabled = true;

  function draw(): void {
    mirror.replaceChildren();
    mirror.hidden = !enabled;
    textarea.classList.toggle('line-ending-source', enabled);
    if (!enabled) return;

    const source = readSource();
    const content = document.createDocumentFragment();
    for (const segment of projectLineEndings(source).segments) {
      if (segment.kind === 'text') {
        content.append(segment.text);
        continue;
      }
      const marker = document.createElement('span');
      marker.className = 'line-ending-marker';
      marker.setAttribute('aria-hidden', 'true');
      marker.dataset.label = segment.ending === 'crlf' ? '\\r\\n' : segment.ending === 'cr' ? '\\r' : '\\n';
      content.append(marker, source.slice(segment.sourceStart, segment.sourceEnd));
    }
    mirror.append(content);
    mirror.scrollTop = textarea.scrollTop;
    mirror.scrollLeft = textarea.scrollLeft;
  }

  textarea.addEventListener('input', draw);
  textarea.addEventListener('scroll', () => {
    mirror.scrollTop = textarea.scrollTop;
    mirror.scrollLeft = textarea.scrollLeft;
  });
  textarea.addEventListener('focus', draw);
  textarea.addEventListener('blur', draw);
  draw();

  return {
    setVisible(visible: boolean): void {frame.hidden = textarea.hidden = !visible;},
    refresh: draw,
    setEnabled(value: boolean): void {enabled = value; draw();}
  };
}
