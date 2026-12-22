import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import net from 'node:net';
import { connect as connectTls, type TLSSocket } from 'node:tls';
import { join } from 'node:path';

async function listen(server: net.Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}

// Test-only proxy: both its listener and sole permissible target are loopback fixtures.
function fixedTunnel(targetPort: number) {
  const server = http.createServer((_req, res) => res.writeHead(405).end());
  server.on('connect', (req, peer, head) => {
    if (req.url !== `localhost:${targetPort}` || head.length) {
      peer.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const origin = net.connect(targetPort, '127.0.0.1');
    origin.once('connect', () => {
      peer.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      peer.pipe(origin).pipe(peer);
    });
    origin.once('error', () => peer.destroy());
    origin.once('close', () => peer.destroy());
    peer.once('error', () => origin.destroy());
    peer.once('close', () => origin.destroy());
  });
  return server;
}

function connectTunnel(port: number, authority: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: authority, method: 'CONNECT', agent: false });
    req.setTimeout(3000, () => req.destroy(new Error('CONNECT timed out')));
    req.once('error', reject);
    req.once('connect', (res, socket, head) => {
      if (res.statusCode !== 200 || head.length) { socket.destroy(); reject(new Error('CONNECT refused')); }
      else { socket.setTimeout(0); resolve(socket); }
    });
    req.end();
  });
}

async function h2Request(port: number, socket: TLSSocket) {
  if (socket.alpnProtocol !== 'h2') throw new Error('Explicit HTTP/2 was not negotiated');
  const session = http2.connect(`https://localhost:${port}`, { createConnection: () => socket });
  session.on('error', () => {}); // The active request stream also receives the failure.
  session.setTimeout(3000, () => session.destroy(new Error('HTTP/2 timed out')));
  try {
    const request = session.request({ ':path': '/' });
    const header = once(request, 'response');
    request.end();
    const [headers] = await header;
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    assert.equal(headers[':status'], 200);
    assert.equal(Buffer.concat(chunks).toString(), 'authorized via h2');
  } finally { session.destroy(); }
}

export async function verifyTlsTransport(fixtures: string) {
  const fixture = (name: string) => readFileSync(join(fixtures, name));
  const key = fixture('loopback-key.pem');
  const cert = fixture('loopback-cert.pem');
  const client = { key: fixture('loopback-client-key.pem'), cert: fixture('loopback-client-cert.pem') };
  const origin = http2.createSecureServer({ key, cert, ca: client.cert, requestCert: true, rejectUnauthorized: true });
  origin.on('stream', stream => {
    const peer = stream.session?.socket as TLSSocket | undefined;
    if (!peer?.authorized) { stream.respond({ ':status': 403 }); stream.end(); return; }
    stream.respond({ ':status': 200 });
    stream.end('authorized via h2');
  });
  const h1 = https.createServer({ key, cert, ALPNProtocols: ['http/1.1'] }, (_req, res) => res.end('h1'));
  const originPort = await listen(origin);
  const proxy = fixedTunnel(originPort);
  async function withTls(port: number, options: { tunnelPort?: number; clientCert?: boolean; alpn: string[] }, run: (socket: TLSSocket) => Promise<void>) {
    const raw = options.tunnelPort ? await connectTunnel(options.tunnelPort, `localhost:${port}`) : undefined;
    const socket = connectTls({ host: '127.0.0.1', port, socket: raw, servername: 'localhost', ca: cert,
      rejectUnauthorized: true, ALPNProtocols: options.alpn, ...(options.clientCert ? client : {}) });
    socket.on('error', () => {});
    const timeout = setTimeout(() => socket.destroy(new Error('TLS probe timed out')), 3000);
    try {
      await once(socket, 'secureConnect');
      assert.equal(socket.authorized, true);
      await run(socket);
    } finally { clearTimeout(timeout); socket.destroy(); }
  }
  try {
    const proxyPort = await listen(proxy);
    const h1Port = await listen(h1);
    for (const tunnelPort of [undefined, proxyPort]) {
      for (const alpn of [['h2'], ['h2', 'http/1.1']]) {
        await withTls(originPort, { tunnelPort, clientCert: true, alpn }, socket => h2Request(originPort, socket));
      }
    }
    await assert.rejects(withTls(originPort, { tunnelPort: proxyPort, alpn: ['h2'] }, socket => h2Request(originPort, socket)),
      (error: NodeJS.ErrnoException) => /^(ERR_SSL|ERR_HTTP2|ECONNRESET)/.test(error.code ?? ''));
    await withTls(h1Port, { alpn: ['h2', 'http/1.1'] }, async socket => {
      assert.equal(socket.alpnProtocol, 'http/1.1');
      await assert.rejects(h2Request(h1Port, socket), /not negotiated/);
    });
  } finally {
    await Promise.all([proxy, h1, origin].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  }
}
