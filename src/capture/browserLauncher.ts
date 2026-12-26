import {spawn, type ChildProcess} from 'node:child_process';
import {existsSync, statSync} from 'node:fs';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import * as http from 'node:http';
import {homedir, tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import {parseLoopbackWsUrl} from './wsClient';

const DEFAULT_LAUNCH_TIMEOUT_MS = 15_000;
const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const POLL_INTERVAL_MS = 100;
const MAX_VERSION_BODY_BYTES = 64 * 1024;
const STDERR_WS_PATTERN = /DevTools listening on (ws:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/[^\s]+)/;

/** Options for launching an isolated Chromium-based browser for traffic capture. */
export interface BrowserLaunchOptions {
  readonly configuredPath?: string;
  readonly startUrl?: string;
  readonly timeoutMs?: number;
}

/** Active browser process and temporary profile directory managed by VSCPost. */
export interface LaunchedBrowser {
  readonly wsUrl: string;
  readonly executablePath: string;
  readonly profileDir: string;
  readonly port: number;
  /** Subscribes to child process exit. Returns an unsubscribe function. */
  onExit(handler: (code: number | null) => void): () => void;
  /** Stops the browser process and deletes the temporary profile directory. */
  dispose(): Promise<void>;
}

function isExecutableFile(candidate: string): boolean {
  try {
    return existsSync(candidate) && statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function platformCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform === 'win32') {
    const roots = [env.LOCALAPPDATA, env.PROGRAMFILES, env['PROGRAMFILES(X86)']].filter(
      (value): value is string => typeof value === 'string' && value.length > 0,
    );
    const relative = [
      join('Google', 'Chrome', 'Application', 'chrome.exe'),
      join('Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join('Chromium', 'Application', 'chrome.exe'),
      join('BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    ];
    const results: string[] = [];
    for (const rel of relative) {
      for (const root of roots) results.push(join(root, rel));
    }
    return results;
  }
  if (platform === 'darwin') {
    const home = homedir();
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      join(home, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
      join(home, 'Applications', 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge'),
      join(home, 'Applications', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
    ];
  }
  const names = [
    'google-chrome',
    'google-chrome-stable',
    'chromium',
    'chromium-browser',
    'microsoft-edge',
    'microsoft-edge-stable',
  ];
  const fixed = [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
    '/usr/bin/microsoft-edge-stable',
    '/snap/bin/chromium',
  ];
  const pathDirs = (env.PATH ?? '').split(delimiter).filter(Boolean);
  const fromPath = pathDirs.flatMap(dir => names.map(name => join(dir, name)));
  return [...fixed, ...fromPath];
}

/**
 * Discovers an installed Chrome, Edge, or Chromium executable.
 * Honors `configuredPath` first when provided.
 */
export function findBrowserExecutable(configuredPath?: string): string | undefined {
  const trimmed = configuredPath?.trim();
  if (trimmed) {
    return isExecutableFile(trimmed) ? trimmed : undefined;
  }
  for (const candidate of platformCandidates(process.platform, process.env)) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Resolves the browser-level CDP WebSocket URL from an already running local browser
 * listening strictly on `http://127.0.0.1:<port>/json/version`.
 */
export function resolveLocalDebuggerUrl(port: number, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS): Promise<string> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.reject(new Error(`Invalid debugging port: ${port}`));
  }
  return new Promise((resolve, reject) => {
    const request = http.get(
      {host: '127.0.0.1', port, path: '/json/version', timeout: timeoutMs},
      response => {
        if (response.statusCode !== 200) {
          response.resume();
          reject(new Error(`Debugger probe returned HTTP ${response.statusCode ?? 'unknown'}.`));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        response.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_VERSION_BODY_BYTES) {
            request.destroy();
            reject(new Error('Debugger version response exceeded size limit.'));
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          try {
            const parsed: unknown = JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
            if (
              typeof parsed !== 'object' ||
              parsed === null ||
              !('webSocketDebuggerUrl' in parsed) ||
              typeof parsed.webSocketDebuggerUrl !== 'string'
            ) {
              reject(new Error('Debugger /json/version response missing webSocketDebuggerUrl.'));
              return;
            }
            // Validate strictly against loopback before trusting the URL.
            parseLoopbackWsUrl(parsed.webSocketDebuggerUrl);
            resolve(parsed.webSocketDebuggerUrl);
          } catch (error) {
            reject(error instanceof Error ? error : new Error('Invalid /json/version JSON payload.'));
          }
        });
      },
    );
    request.on('timeout', () => {
      request.destroy();
      reject(new Error(`Timed out connecting to 127.0.0.1:${port}.`));
    });
    request.on('error', error => reject(error));
  });
}

function sanitizeStartUrl(raw?: string): string {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed === 'about:blank') return 'about:blank';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.toString();
  } catch {
    // Fall through to safe default.
  }
  return 'about:blank';
}

async function readDevToolsActivePort(profileDir: string): Promise<{port: number; wsPath: string} | undefined> {
  const filePath = join(profileDir, 'DevToolsActivePort');
  try {
    const content = await readFile(filePath, 'utf8');
    const lines = content.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (!lines.length) return undefined;
    const port = Number(lines[0]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
    const wsPath = lines[1] && lines[1].startsWith('/') ? lines[1] : '';
    return {port, wsPath};
  } catch {
    return undefined;
  }
}

async function cleanupProfileDir(profileDir: string): Promise<void> {
  try {
    await rm(profileDir, {recursive: true, force: true, maxRetries: 6, retryDelay: 200});
  } catch {
    // Best-effort cleanup; Windows antivirus or delayed browser handles may briefly hold locks.
  }
}

async function stopChildProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.killed) return;
  await new Promise<void>(resolve => {
    const finish = () => {
      clearTimeout(forceTimer);
      clearTimeout(giveUpTimer);
      child.removeListener('exit', finish);
      resolve();
    };
    child.once('exit', finish);
    try {
      child.kill();
    } catch {
      finish();
      return;
    }
    const forceTimer = setTimeout(() => {
      if (child.exitCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Process may have exited concurrently.
        }
      }
    }, 1500);
    forceTimer.unref();
    const giveUpTimer = setTimeout(finish, 3000);
    giveUpTimer.unref();
  });
}

/**
 * Launches a Chromium-family browser in an isolated temporary profile directory with
 * loopback-only CDP remote debugging enabled (`127.0.0.1` + ephemeral port).
 */
export async function launchCaptureBrowser(options?: BrowserLaunchOptions): Promise<LaunchedBrowser> {
  const configured = options?.configuredPath?.trim();
  const executablePath = findBrowserExecutable(configured);
  if (!executablePath) {
    throw new Error(
      configured
        ? `配置的浏览器路径不存在或不可用：${configured}`
        : '未找到可用的 Chrome / Edge / Chromium 浏览器，请在设置 vscpost.capture.browserPath 中手动指定路径。',
    );
  }

  const profileDir = await mkdtemp(join(tmpdir(), 'vscpost-capture-'));
  const startUrl = sanitizeStartUrl(options?.startUrl);
  const timeoutMs = options?.timeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS;
  const args = [
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-background-networking',
    startUrl,
  ];

  const child = spawn(executablePath, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: false,
  });

  const exitHandlers = new Set<(code: number | null) => void>();
  let exited = false;
  let exitCode: number | null = null;
  let stderrUrl: string | undefined;
  let stderrBuf = '';

  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    if (stderrUrl) return;
    stderrBuf = (stderrBuf + chunk).slice(-8192);
    const match = STDERR_WS_PATTERN.exec(stderrBuf);
    if (match) stderrUrl = match[1];
  });

  child.on('exit', code => {
    exited = true;
    exitCode = code;
    for (const handler of [...exitHandlers]) {
      handler(code);
    }
  });

  let spawnError: Error | undefined;
  child.once('error', error => {
    spawnError = error;
    exited = true;
  });

  const deadline = Date.now() + timeoutMs;
  let resolvedWsUrl: string | undefined;
  let resolvedPort = 0;

  try {
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError;
      if (exited) {
        throw new Error(`抓包浏览器在调试端口就绪前退出（退出码 ${exitCode ?? 'unknown'}）。`);
      }
      if (stderrUrl) {
        const parsed = parseLoopbackWsUrl(stderrUrl);
        resolvedWsUrl = stderrUrl;
        resolvedPort = parsed.port;
        break;
      }
      const active = await readDevToolsActivePort(profileDir);
      if (active) {
        resolvedPort = active.port;
        if (active.wsPath) {
          const candidate = `ws://127.0.0.1:${active.port}${active.wsPath}`;
          parseLoopbackWsUrl(candidate);
          resolvedWsUrl = candidate;
          break;
        }
        try {
          resolvedWsUrl = await resolveLocalDebuggerUrl(active.port, 1500);
          break;
        } catch {
          // HTTP debugging endpoint may still be binding; retry until deadline.
        }
      }
      await new Promise<void>(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
    }

    if (!resolvedWsUrl) {
      throw new Error('等待抓包浏览器开放本机调试端口超时。');
    }
  } catch (error) {
    await stopChildProcess(child);
    await cleanupProfileDir(profileDir);
    throw error;
  }

  let disposePromise: Promise<void> | undefined;
  return {
    wsUrl: resolvedWsUrl,
    executablePath,
    profileDir,
    port: resolvedPort,
    onExit(handler) {
      if (exited) {
        handler(exitCode);
        return () => {};
      }
      exitHandlers.add(handler);
      return () => exitHandlers.delete(handler);
    },
    dispose() {
      if (!disposePromise) {
        disposePromise = (async () => {
          await stopChildProcess(child);
          await cleanupProfileDir(profileDir);
        })();
      }
      return disposePromise;
    },
  };
}
