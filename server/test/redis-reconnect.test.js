import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import jwt from 'jsonwebtoken';

// The real client from config/redis.js against a stand-in Redis that can be stopped and started.
const store = new Map();
const sockets = new Set();
let server;

const reply = ([name, key, value]) => {
  switch (name.toLowerCase()) {
    case 'info':
      return '$9\r\nloading:0\r\n';
    case 'set':
      store.set(key, value);
      return '+OK\r\n';
    case 'get':
      return store.has(key) ? `$${store.get(key).length}\r\n${store.get(key)}\r\n` : '$-1\r\n';
    default:
      return '+OK\r\n';
  }
};

const startRedis = (port = 0) =>
  new Promise((resolve) => {
    server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      socket.on('data', (data) => {
        const lines = data.toString().split('\r\n');
        for (let i = 0; lines[i]?.startsWith('*'); ) {
          const count = Number(lines[i].slice(1));
          socket.write(reply(Array.from({ length: count }, (_, n) => lines[i + 2 + n * 2])));
          i += 1 + count * 2;
        }
      });
    });
    server.listen(port, '127.0.0.1', () => resolve(server.address().port));
  });

const dropConnections = () => sockets.forEach((socket) => socket.destroy());
const stopRedis = () =>
  new Promise((resolve) => {
    server.close(resolve);
    dropConnections();
  });

const port = await startRedis();
process.env.REDIS_URL = `redis://127.0.0.1:${port}`;
const { redis, connectRedis } = await import('../config/redis.js');
const { blacklistToken, generatePartnerTokens, isTokenRevoked } = await import('../services/auth.service.js');

const revoked = (token) => isTokenRevoked(jwt.decode(token), token);
const { accessToken: signedIn } = generatePartnerTokens('partner-1');
const { accessToken: signedOut } = generatePartnerTokens('partner-2');

const waitUntilReady = async () => {
  if (redis.status !== 'ready') await new Promise((resolve) => redis.once('ready', resolve));
};

after(async () => {
  redis.disconnect();
  await stopRedis();
});

test('a dropped connection does not fail signed-in requests', { timeout: 10_000 }, async () => {
  await connectRedis();
  await blacklistToken(signedOut);
  const closed = new Promise((resolve) => redis.once('close', resolve));
  dropConnections();
  await closed;

  assert.equal(await revoked(signedIn), false);
  assert.equal(await revoked(signedOut), true);
});

test('while Redis is down requests fail quickly, and work again once it is back', { timeout: 20_000 }, async () => {
  await waitUntilReady();
  await stopRedis();

  const startedAt = Date.now();
  await assert.rejects(revoked(signedIn));
  assert.ok(Date.now() - startedAt < 6000);

  await startRedis(port);
  await waitUntilReady();
  assert.equal(await revoked(signedIn), false);
  assert.equal(await revoked(signedOut), true);
});

test('a server started while Redis is down recovers by itself', { timeout: 20_000 }, async () => {
  const ended = new Promise((resolve) => redis.once('end', resolve));
  redis.disconnect();
  await ended;
  await stopRedis();
  await connectRedis();

  await startRedis(port);
  await waitUntilReady();
  assert.equal(await revoked(signedIn), false);
});

test('shutdown does not wait for a Redis that is down', { timeout: 10_000 }, async () => {
  const closed = new Promise((resolve) => redis.once('close', resolve));
  await stopRedis();
  await closed;
  await redis.quit();
  await startRedis(port);
});
