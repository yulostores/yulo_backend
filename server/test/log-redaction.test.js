import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

// A child process, because pino writes straight to stdout and tests run with logging off.
const SCRIPT = `
  const http = await import('node:http');
  const { app } = await import('./app.js');
  const server = http.createServer((req, res) => {
    res.setHeader('Set-Cookie', 'refreshToken=SECRET-SET-COOKIE');
    // Exit once every 'finish' listener has run, pino-http's log line included.
    res.on('finish', () => setImmediate(() => process.exit(0)));
    app(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  await fetch('http://127.0.0.1:' + server.address().port + '/api/no-such-route', {
    headers: { Authorization: 'Bearer SECRET-ACCESS', Cookie: 'refreshToken=SECRET-COOKIE', 'User-Agent': 'log-test' },
  });
`;

test('request logs never hold sign-in tokens or cookies', () => {
  const { stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', SCRIPT], {
    env: { ...process.env, LOG_LEVEL: 'info' },
    encoding: 'utf8',
    timeout: 120_000,
  });
  const line = stdout.split('\n').find((l) => l.includes('"responseTime"'));
  assert.ok(line, `no request log line: ${stderr}`);

  const { req, res } = JSON.parse(line);
  assert.equal(req.headers.authorization, '[Redacted]');
  assert.equal(req.headers.cookie, '[Redacted]');
  assert.equal(res.headers['set-cookie'], '[Redacted]');
  assert.doesNotMatch(stdout, /SECRET/);
  // The rest is still there to find faults with.
  assert.equal(req.headers['user-agent'], 'log-test');
  assert.equal(req.url, '/api/no-such-route');
});
