import { resolve } from 'node:path';
import { test } from 'node:test';
import { verifyTlsTransport } from './tls-probe';

test('W1 TLS probe: HTTP/2 ALPN with mTLS directly and through a fixed loopback CONNECT tunnel', { timeout: 15000 }, async () => {
  await verifyTlsTransport(resolve('test/fixtures'));
});
