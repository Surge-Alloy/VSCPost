/** A visible text run or a non-source line-ending marker. */
export type LineEndingSegment =
  | {kind: 'text'; text: string; sourceStart: number; sourceEnd: number}
  | {kind: 'ending'; ending: 'cr' | 'lf' | 'crlf'; sourceStart: number; sourceEnd: number};

/** A source-preserving projection for rendering line-ending markers. */
export interface LineEndingView {
  segments: LineEndingSegment[];
  boundaryUnknown: boolean;
}

/**
 * Splits actual CR, LF and CRLF sequences without treating literal backslashes
 * or soft wrapping as line endings. Segment offsets always refer to the input.
 * When a preview ends at a truncated boundary with CR, its pairing with a
 * following LF is unknown, so the final separator is left undecorated.
 */
export function projectLineEndings(text: string, truncated = false): LineEndingView {
  const segments: LineEndingSegment[] = [];
  let runStart = 0;
  let index = 0;
  let boundaryUnknown = false;

  while (index < text.length) {
    const current = text[index];
    if (current !== '\r' && current !== '\n') {
      index++;
      continue;
    }

    if (current === '\r' && index === text.length - 1 && truncated) {
      boundaryUnknown = true;
      break;
    }

    if (runStart < index) segments.push({kind: 'text', text: text.slice(runStart, index), sourceStart: runStart, sourceEnd: index});
    const crlf = current === '\r' && text[index + 1] === '\n';
    const end = index + (crlf ? 2 : 1);
    segments.push({kind: 'ending', ending: crlf ? 'crlf' : current === '\r' ? 'cr' : 'lf', sourceStart: index, sourceEnd: end});
    index = end;
    runStart = end;
  }

  if (runStart < text.length) segments.push({kind: 'text', text: text.slice(runStart), sourceStart: runStart, sourceEnd: text.length});
  return {segments, boundaryUnknown};
}
