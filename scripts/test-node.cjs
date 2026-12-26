const { spawnSync } = require('node:child_process');
const { resolve } = require('node:path');
const child = spawnSync(process.execPath, ['--test', '.test-dist/downloadControls.test.cjs', '.test-dist/highlight.test.cjs', '.test-dist/lineEndings.test.cjs', '.test-dist/render.test.cjs', '.test-dist/exchange.test.cjs', '.test-dist/eventStream.test.cjs', '.test-dist/formBody.test.cjs', '.test-dist/upload.test.cjs', '.test-dist/fileTool.test.cjs', '.test-dist/fileCodec.test.cjs', '.test-dist/transport.test.cjs', '.test-dist/protocol.test.cjs', '.test-dist/tls-probe.test.cjs', '.test-dist/prototype-codecs.test.cjs', '.test-dist/radix.test.cjs', '.test-dist/morse.test.cjs', '.test-dist/rc4.test.cjs', '.test-dist/hover.test.cjs', '.test-dist/requestLibrary.test.cjs', '.test-dist/scratchpad.test.cjs', '.test-dist/captureWs.test.cjs', '.test-dist/captureProtocol.test.cjs', '.test-dist/captureSession.test.cjs'], {
  stdio: 'inherit', env: { ...process.env, NODE_EXTRA_CA_CERTS: resolve('test/fixtures/loopback-cert.pem') }
});
if (child.error) throw child.error;
process.exitCode = child.status ?? 1;
