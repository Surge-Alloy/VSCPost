/** Supported semantic highlight groups for read-only result previews. */
export type HighlightCategory = 'contest' | 'auth' | 'result' | 'path' | 'encoding' | 'system' | 'database';

/** User-controlled display preferences; matching never changes source text. */
export interface HighlightPreferences {
  readonly enabled: boolean;
  readonly categories: Readonly<Record<HighlightCategory, boolean>>;
}

/** UTF-16 range in the original preview, suitable for DOM text-node slicing. */
export interface HighlightRange {
  readonly start: number;
  readonly end: number;
  readonly category: HighlightCategory;
  readonly strong: boolean;
}

export const DEFAULT_HIGHLIGHT_PREFERENCES: HighlightPreferences = {
  enabled: true,
  categories: {contest: true, auth: true, result: true, path: true, encoding: true, system: true, database: true},
};

/** Reads only the declared highlight keys from a host configuration adapter. */
export function readHighlightPreferences(read: (key: string, defaultValue: boolean) => boolean): HighlightPreferences {
  return {
    enabled: read('highlights.enabled', true),
    categories: {
      contest: read('highlights.categories.contest', true), auth: read('highlights.categories.auth', true),
      result: read('highlights.categories.result', true), path: read('highlights.categories.path', true),
      encoding: read('highlights.categories.encoding', true), system: read('highlights.categories.system', true),
      database: read('highlights.categories.database', true),
    },
  };
}

const MAX_SCAN_BYTES = 256 * 1024;
const MAX_RANGES = 2000;
const FLAGS = /\b(?:nssctf|dasctf|flag|ctf)\{[^{}\r\n]+\}/giu;
const CONTEST_WORDS = /\b(?:nssctf|nss|xctf|qwb|suctf|hitcon|0ctf|starctf|rwctf|dicectf|idek|buu|bugku|ctfshow|geek|defcon|dasctf)\b/giu;
const PATHS = /(?<![A-Za-z0-9_])(?:\/etc\/passwd|\/var\/www|\/root|\.env|\.git|www\.zip|flag\.(?:php|txt)|index\.php|passwd|shadow|config|backup|upload)(?![A-Za-z0-9_])/giu;
const WORDS: Readonly<Record<Exclude<HighlightCategory, 'contest' | 'path'>, readonly string[]>> = {
  auth: ['token', 'secret', 'apikey', 'password', 'passwd', 'pwd', 'cookie', 'session', 'jwt', 'bearer', 'auth', 'admin', 'root', 'uid', 'role', 'privilege', 'key'],
  result: ['success', 'correct', 'congratulations', 'welcome', 'invalid', 'wrong', 'error', 'fail', 'forbidden', 'unauthorized', 'deny', 'allow', 'hint', 'answer', 'result'],
  encoding: ['base64', 'hex', 'rot13', 'urlencode', 'unicode', 'ascii', 'gzip', 'zlib', 'md5', 'sha1', 'sha256', 'hash', 'salt', 'encode', 'decode'],
  system: ['whoami', 'id', 'ls', 'cat', 'shell', 'exec', 'system', 'cmd', 'phpinfo', 'debug', 'trace', 'stack', 'exception'],
  database: ['database', 'information_schema', 'union', 'select', 'sql', 'mysql', 'syntax', 'column', 'table'],
};
const SHORT_WORDS = new Set(['id', 'ls', 'key']);

/** Validates Webview messages without trusting host or persisted settings. */
export function isHighlightPreferences(value: unknown): value is HighlightPreferences {
  if (typeof value !== 'object' || value === null || !('enabled' in value) || typeof value.enabled !== 'boolean' ||
      !('categories' in value) || typeof value.categories !== 'object' || value.categories === null) return false;
  const categories = value.categories;
  return 'contest' in categories && typeof categories.contest === 'boolean' &&
    'auth' in categories && typeof categories.auth === 'boolean' &&
    'result' in categories && typeof categories.result === 'boolean' &&
    'path' in categories && typeof categories.path === 'boolean' &&
    'encoding' in categories && typeof categories.encoding === 'boolean' &&
    'system' in categories && typeof categories.system === 'boolean' &&
    'database' in categories && typeof categories.database === 'boolean';
}

function boundedPrefix(text: string): string {
  let end = 0;
  let bytes = 0;
  while (end < text.length) {
    const code = text.charCodeAt(end);
    const pair = code >= 0xD800 && code <= 0xDBFF && end + 1 < text.length && text.charCodeAt(end + 1) >= 0xDC00 && text.charCodeAt(end + 1) <= 0xDFFF;
    const size = pair ? 4 : code <= 0x7F ? 1 : code <= 0x7FF ? 2 : code >= 0xD800 && code <= 0xDFFF ? 3 : 3;
    if (bytes + size > MAX_SCAN_BYTES) break;
    bytes += size; end += pair ? 2 : 1;
  }
  return text.slice(0, end);
}

/** Explains when visible text extends beyond the bounded decoration scan. */
export function highlightLimitNotice(source: string, rangeCount: number, preferences: HighlightPreferences): string {
  if (!preferences.enabled) return '';
  if (boundedPrefix(source).length < source.length) return '高亮仅覆盖前 256 KiB。';
  return rangeCount >= MAX_RANGES ? '命中较多，高亮最多显示 2,000 处。' : '';
}

function addMatches(ranges: HighlightRange[], text: string, pattern: RegExp, category: HighlightCategory, strong = false): void {
  pattern.lastIndex = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index;
    ranges.push({start, end: start + match[0].length, category, strong});
  }
}

/** Finds bounded, non-overlapping local decorations; offsets are UTF-16 and never rewrite text. */
export function findHighlightRanges(source: string, preferences: HighlightPreferences, structured = false): readonly HighlightRange[] {
  if (!preferences.enabled || source.length === 0) return [];
  const text = boundedPrefix(source);
  const candidates: HighlightRange[] = [];
  if (preferences.categories.contest) {
    addMatches(candidates, text, FLAGS, 'contest', true);
    addMatches(candidates, text, CONTEST_WORDS, 'contest');
  }
  if (preferences.categories.path) addMatches(candidates, text, PATHS, 'path');
  for (const category of Object.keys(WORDS) as (keyof typeof WORDS)[]) {
    if (!preferences.categories[category]) continue;
    const words = WORDS[category];
    const ordinary = words.filter(word => !SHORT_WORDS.has(word));
    if (ordinary.length) addMatches(candidates, text, new RegExp(`\\b(?:${ordinary.join('|')})\\b`, 'giu'), category);
    if (structured) {
      for (const word of words.filter(item => SHORT_WORDS.has(item))) {
        addMatches(candidates, text, new RegExp(`"${word}"(?=\\s*:)`, 'giu'), category);
      }
    }
  }
  candidates.sort((left, right) => left.start - right.start || right.end - left.end || Number(right.strong) - Number(left.strong));
  const result: HighlightRange[] = [];
  let end = -1;
  for (const candidate of candidates) {
    if (candidate.start < end) continue;
    result.push(candidate); end = candidate.end;
    if (result.length >= MAX_RANGES) break;
  }
  return result;
}
