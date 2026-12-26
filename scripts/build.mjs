import { build, context } from 'esbuild';

const watch = process.argv.includes('--watch');
const common = { bundle: true, logLevel: 'info', legalComments: 'none' };
const builds = [
  { ...common, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js', platform: 'node', target: 'node20', external: ['vscode'], minify: true },
  { ...common, entryPoints: ['webview/main.ts'], outfile: 'dist/webview/main.js', platform: 'browser', target: 'es2022', minify: true },
  { ...common, entryPoints: ['webview/sidebar.ts'], outfile: 'dist/webview/sidebar.js', platform: 'browser', target: 'es2022', minify: true },
  { ...common, entryPoints: ['webview/scratchpad.ts'], outfile: 'dist/webview/scratchpad.js', platform: 'browser', target: 'es2022', minify: true },
  { ...common, entryPoints: ['webview/capture.ts'], outfile: 'dist/webview/capture.js', platform: 'browser', target: 'es2022', minify: true },
  ...(!watch ? [{
    ...common, entryPoints: ['test/downloadControls.test.ts', 'test/highlight.test.ts', 'test/render.test.ts', 'test/exchange.test.ts', 'test/eventStream.test.ts', 'test/upload.test.ts', 'test/fileTool.test.ts', 'test/fileCodec.test.ts', 'test/transport.test.ts', 'test/protocol.test.ts', 'test/tls-probe.test.ts', 'test/host.ts', 'test/padPersistence.ts', 'test/bench.ts', 'test/prototype-codecs.test.ts', 'test/radix.test.ts', 'test/morse.test.ts', 'test/rc4.test.ts', 'test/hover.test.ts', 'test/requestLibrary.test.ts', 'test/scratchpad.test.ts', 'test/captureWs.test.ts', 'test/captureProtocol.test.ts', 'test/captureSession.test.ts'],
    outdir: '.test-dist', outExtension: { '.js': '.cjs' }, platform: 'node', target: 'node20', external: ['vscode', 'playwright-core']
  }] : [])
];
if (watch) await Promise.all(builds.map(async options => (await context(options)).watch()));
else await Promise.all(builds.map(options => build(options)));
