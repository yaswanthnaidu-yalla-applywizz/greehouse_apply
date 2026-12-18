import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';
import { startPinnedConnectProxy } from '../../src/assistant/pinnedConnectProxy.js';

async function proxyRequest(proxyUrl: string, line: string): Promise<string> {
  const { port } = new URL(proxyUrl);
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(port), '127.0.0.1');
    let response = '';
    socket.setTimeout(3000, () => socket.destroy(new Error('proxy request timed out')));
    socket.on('connect', () => socket.write(`${line}\r\nHost: fixture.test\r\n\r\n`));
    socket.on('data', (chunk) => {
      response += chunk.toString('ascii');
      if (response.startsWith('HTTP/1.1 200') && response.includes('\r\n\r\n')) {
        socket.destroy();
        resolve(response);
      }
    });
    socket.on('end', () => resolve(response));
    socket.on('error', reject);
  });
}

test('CONNECT rejects any private or mixed DNS answer before opening a socket', async () => {
  let connectCalls = 0;
  const proxy = await startPinnedConnectProxy({
    expectedAts: 'greenhouse',
    resolve: async () => ['93.184.216.34', '10.1.2.3'],
    connect: () => { connectCalls++; throw new Error('must not connect'); },
  });
  try {
    const response = await proxyRequest(proxy.url, 'CONNECT boards.greenhouse.io:443 HTTP/1.1');
    assert.match(response, /^HTTP\/1\.1 403 Forbidden/);
    assert.equal(connectCalls, 0);
  } finally {
    await proxy.close();
  }
});

test('every CONNECT performs a fresh DNS check, catching rebinding before a second socket opens', async () => {
  let lookups = 0;
  let connectCalls = 0;
  const upstream = net.createServer((socket) => socket.on('data', () => undefined));
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const proxy = await startPinnedConnectProxy({
    expectedAts: 'greenhouse',
    resolve: async () => ++lookups === 1 ? ['93.184.216.34'] : ['127.0.0.1'],
    connect: () => {
      connectCalls++;
      return net.connect((upstream.address() as net.AddressInfo).port, '127.0.0.1');
    },
  });
  try {
    assert.match(await proxyRequest(proxy.url, 'CONNECT boards.greenhouse.io:443 HTTP/1.1'), /^HTTP\/1\.1 200/);
    assert.match(await proxyRequest(proxy.url, 'CONNECT boards.greenhouse.io:443 HTTP/1.1'), /^HTTP\/1\.1 403/);
    assert.equal(lookups, 2);
    assert.equal(connectCalls, 1);
  } finally {
    await proxy.close();
    await new Promise<void>((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve()));
  }
});

test('CONNECT passes the validated address, not the hostname, to the socket connector', async () => {
  const upstream = net.createServer((socket) => socket.on('data', () => undefined));
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = (upstream.address() as net.AddressInfo).port;
  let openedAddress = '';
  let openedPort = 0;
  const proxy = await startPinnedConnectProxy({
    expectedAts: 'greenhouse',
    resolve: async () => ['93.184.216.34'],
    connect: (address, port) => {
      openedAddress = address;
      openedPort = port;
      return net.connect(upstreamPort, '127.0.0.1');
    },
  });
  try {
    const response = await proxyRequest(proxy.url, 'CONNECT boards.greenhouse.io:443 HTTP/1.1');
    assert.match(response, /^HTTP\/1\.1 200 Connection Established/);
    assert.equal(openedAddress, '93.184.216.34');
    assert.equal(openedPort, 443);
  } finally {
    await proxy.close();
    await new Promise<void>((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve()));
  }
});

test('proxy refuses HTTP and non-443 CONNECT requests', async () => {
  const proxy = await startPinnedConnectProxy({ expectedAts: 'greenhouse', resolve: async () => ['93.184.216.34'] });
  try {
    assert.match(await proxyRequest(proxy.url, 'GET http://boards.greenhouse.io/ HTTP/1.1'), /^HTTP\/1\.1 403 Forbidden/);
    assert.match(await proxyRequest(proxy.url, 'CONNECT boards.greenhouse.io:80 HTTP/1.1'), /^HTTP\/1\.1 403 Forbidden/);
  } finally {
    await proxy.close();
  }
});

test('proxy blocks arbitrary public CONNECT hosts including WSS tunnel targets', async () => {
  let lookups = 0;
  let connectCalls = 0;
  const proxy = await startPinnedConnectProxy({
    expectedAts: 'greenhouse',
    resolve: async () => { lookups++; return ['93.184.216.34']; },
    connect: () => { connectCalls++; throw new Error('unapproved host must not connect'); },
  });
  try {
    const response = await proxyRequest(proxy.url, 'CONNECT websocket.attacker.example:443 HTTP/1.1');
    assert.match(response, /^HTTP\/1\.1 403 Forbidden/);
    assert.equal(lookups, 0, 'hostname policy must reject before DNS');
    assert.equal(connectCalls, 0);
  } finally {
    await proxy.close();
  }
});
