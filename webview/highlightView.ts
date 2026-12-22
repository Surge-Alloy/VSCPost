import {DEFAULT_HIGHLIGHT_PREFERENCES, findHighlightRanges, highlightLimitNotice, type HighlightPreferences} from '../src/highlight';

/** Renders a bounded read-only preview using text nodes only. */
export function renderHighlightedText(root: HTMLElement, text: string, preferences: HighlightPreferences = DEFAULT_HIGHLIGHT_PREFERENCES): string {
  const content = document.createDocumentFragment();
  let cursor = 0;
  const ranges = findHighlightRanges(text, preferences);
  for (const range of ranges) {
    content.append(text.slice(cursor, range.start));
    const mark = document.createElement('mark');
    mark.className = `vscpost-highlight vscpost-highlight-${range.category}`;
    if (range.strong) mark.classList.add('vscpost-highlight-strong');
    mark.textContent = text.slice(range.start, range.end);
    content.append(mark);
    cursor = range.end;
  }
  content.append(text.slice(cursor));
  root.replaceChildren(content);
  return highlightLimitNotice(text, ranges.length, preferences);
}
