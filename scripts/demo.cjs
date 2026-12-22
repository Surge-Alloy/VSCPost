const http = require('node:http');
const server = http.createServer((req, res) => {
  const path = (req.url ?? '/').split('?', 1)[0];
  if (path === '/slow') {
    const timer = setTimeout(() => res.end('done'), 20000);
    res.on('close', () => clearTimeout(timer));
    return;
  }
  if (path === '/encodings') {
    res.writeHead(200, {'Content-Type': 'application/json', 'X-Example': '0x48656c6c6f'});
    res.end(JSON.stringify({message_b64: 'SGVsbG8sIFZTQ1Bvc3Qh', greeting: '%E4%BD%A0%E5%A5%BD', tag_hex: '0x48656c6c6f', token: 'SGVsbG8sIFZTQ1Bvc3Qh'}, null, 2));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ ok: true, method: req.method, path }, null, 2));
});
server.listen(0, '127.0.0.1', () => {
  const base = `http://127.0.0.1:${server.address().port}`;
  console.log(`请求：${base}/hello\n悬浮解码：${base}/encodings\n取消：${base}/slow\n按 Ctrl+C 停止。`);
});
