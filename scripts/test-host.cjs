const { resolve } = require('node:path');
const {mkdtempSync, mkdirSync, createWriteStream, readFileSync, existsSync} = require('node:fs');
const {spawn, spawnSync} = require('node:child_process');
const { runTests, downloadAndUnzipVSCode } = require('@vscode/test-electron');
const root = resolve(__dirname, '../.vscode-test');
mkdirSync(root, {recursive: true});
if (process.platform === 'win32' && process.argv[2] !== '--isolated') {
  const log = resolve(mkdtempSync(resolve(root, 'isolated-')), 'host.log');
  const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', resolve(__dirname, 'test-desktop.ps1'), process.execPath, log], {stdio: 'inherit', windowsHide: true});
  if (existsSync(log)) process.stdout.write(readFileSync(log));
  if (run.error) console.error(run.error);
  process.exit(run.status ?? 1);
}
if (process.platform === 'win32') {
  const check = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', resolve(__dirname, 'test-desktop.ps1'), '-VerifyDesktop'], {windowsHide: true});
  if (check.status !== 0) {
    console.error('Host tests require the isolated test desktop.');
    process.exit(1);
  }
}
const profile = mkdtempSync(resolve(root, 'window-test-'));
const logStream = process.argv[2] === '--isolated' ? createWriteStream(process.argv[3]) : undefined;

// The normal test launcher forces trust off. Use a disposable workspace for the trust transition.
async function runHost() {
const version = process.env.VSCODE_TEST_VERSION || 'stable';
// Keep Windows test binaries outside the checkout; profiles and logs remain per run.
const executable = process.env.VSCODE_TEST_EXECUTABLE || await downloadAndUnzipVSCode({version,
  ...(process.platform === 'win32' ? {cachePath: resolve(require('node:os').tmpdir(), 'vscpost-electron-cache')} : {})});
if (process.env.VSCPOST_TRUST_TEST === '1') {
  const workspace = mkdtempSync(resolve(root, 'trust-workspace-'));
  mkdirSync(resolve(profile, 'User'));
  require('node:fs').writeFileSync(resolve(profile, 'User/settings.json'), JSON.stringify({'security.workspace.trust.startupPrompt': 'never', 'workbench.startupEditor': 'none'}));
  await new Promise((done, fail) => {
    const child = spawn(executable, [workspace, '--new-window', ...(process.platform === 'linux' ? ['--no-sandbox'] : []), '--locale=en', '--disable-extensions', '--disable-gpu', '--skip-welcome', '--skip-release-notes', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', `--user-data-dir=${profile}`, `--extensions-dir=${resolve(profile, 'extensions')}`, `--extensionDevelopmentPath=${resolve(__dirname,'..')}`, `--extensionTestsPath=${resolve(__dirname,'../.test-dist/host.cjs')}`], {windowsHide: true, env: {...process.env, VSCPOST_TEST_PROFILE: profile}});
    child.stdout.pipe(logStream ?? process.stdout, {end:false}); child.stderr.pipe(logStream ?? process.stderr,{end:false});
    child.once('error',fail); child.once('exit',code=>code===0 ? done() : fail(new Error(`Host exit ${code}`)));
  });
  return;
}
// --extensionTestsPath uses in-memory storage. Launch an isolated development
// host with a second, test-only extension for real profile persistence checks.
const historyTest = process.env.VSCPOST_HISTORY_TEST === '1';
if (historyTest || process.env.VSCPOST_PAD_TEST === '1') {
  const workspace = mkdtempSync(resolve(root, 'pad-workspace-'));
  const driver = mkdtempSync(resolve(root, 'pad-driver-'));
  const fs = require('node:fs');
  fs.copyFileSync(resolve(__dirname, '../.test-dist/padPersistence.cjs'), resolve(driver, 'main.cjs'));
  fs.writeFileSync(resolve(driver, 'package.json'), JSON.stringify({name: 'pad-test-driver', publisher: 'vscpost-test',
    version: '0.0.1', engines: {vscode: '^1.100.0'}, activationEvents: ['onStartupFinished'], main: './main.cjs'}));
  for (const phase of ['first', 'reopen', 'deleted']) {
    const marker = resolve(driver, phase + '.txt');
    await new Promise((done, fail) => {
      const child = spawn(executable, [workspace, '--new-window', ...(process.platform === 'linux' ? ['--no-sandbox'] : []), '--disable-workspace-trust', '--disable-extensions',
        '--disable-gpu', '--skip-welcome', '--skip-release-notes', '--disable-updates', '--disable-telemetry',
        '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', `--user-data-dir=${profile}`,
        `--extensions-dir=${resolve(profile, 'extensions')}`, `--extensionDevelopmentPath=${resolve(__dirname, '..')}`,
        `--extensionDevelopmentPath=${driver}`], {windowsHide: true, timeout: 60000,
        env: {...process.env, VSCPOST_TEST_PROFILE:profile, VSCPOST_PAD_PHASE:phase, VSCPOST_TEST_CLIPBOARD:'1'}});
      child.stdout.pipe(logStream ?? process.stdout, {end:false}); child.stderr.pipe(logStream ?? process.stderr, {end:false});
      child.once('error', fail); child.once('exit', code => code === 0 ? done() : fail(new Error(`Pad driver exit ${code}`)));
    });
    const result = existsSync(marker) ? readFileSync(marker, 'utf8') : 'no result';
    if (result !== 'passed') throw new Error(`Persistence ${phase}: ${result}`);
    (logStream ?? process.stdout).write(`[VSCPost host] ${historyTest ? 'history' : 'scratchpad'} persistence ${phase}: passed\n`);
  }
  return;
}
if (process.env.VSCPOST_NETWORK_TEST === '1') {
  mkdirSync(resolve(profile, 'User'));
  require('node:fs').writeFileSync(resolve(profile, 'User/settings.json'), JSON.stringify({'http.systemCertificates':false, 'http.systemCertificatesV2':false}));
  // Use a deterministic trust store for this process only. The localhost certificate
  // is trusted too, so using it for the IP endpoint must fail hostname validation.
  const ca = resolve(profile, 'loopback-ca.pem');
  require('node:fs').writeFileSync(ca, ['a2-cert.pem', 'loopback-cert.pem'].map(name =>
    readFileSync(resolve(__dirname, '../test/fixtures', name), 'utf8')).join('\n'));
  process.env.NODE_EXTRA_CA_CERTS = ca;
  process.env.NO_PROXY = process.env.no_proxy = 'localhost,127.0.0.1';
}
await runTests({
  stdout: logStream, stderr: logStream,
  extensionDevelopmentPath: resolve(__dirname, '..'),
  extensionTestsPath: resolve(__dirname, '../.test-dist/host.cjs'),
  version, vscodeExecutablePath: executable,
  extensionTestsEnv: {VSCPOST_TEST_NODE: process.execPath, VSCPOST_TEST_PROFILE: profile, VSCPOST_TEST_CLIPBOARD:'1', TEMP: profile, TMP: profile, TMPDIR: profile},
  launchArgs: ['--disable-extensions', '--disable-telemetry', '--disable-gpu', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', `--user-data-dir=${profile}`]
});
}
runHost().catch(error => {
  if (logStream) logStream.write(String(error) + '\n'); else console.error(error);
  process.exitCode = 1;
}).finally(() => logStream?.end());
