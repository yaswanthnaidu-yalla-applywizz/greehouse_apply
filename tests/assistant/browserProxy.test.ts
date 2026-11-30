import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import net from 'node:net';
import test from 'node:test';
import { launchAssistantBrowser } from '../../src/assistant/secureBrowser.js';
import { guardAssistantPageRequests } from '../../src/assistant/secureBrowser.js';
import { startPinnedConnectProxy } from '../../src/assistant/pinnedConnectProxy.js';

test('Chromium sends loopback HTTP through the configured proxy instead of reaching it directly', async () => {
  let directRequests = 0;
  let proxyRequestLine = '';
  const target = net.createServer((socket) => {
    directRequests++;
    socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
  });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  const targetPort = (target.address() as net.AddressInfo).port;
  const proxy = await startPinnedConnectProxy({
    expectedAts: 'greenhouse',
    onRequestLine: (line) => { proxyRequestLine = line; },
  });
  let browser;
  try {
    browser = await launchAssistantBrowser(proxy);
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${targetPort}/private`, { timeout: 5000 }).catch(() => null);
    assert.equal(directRequests, 0, 'Chromium must not connect directly to a loopback destination');
    assert.match(proxyRequestLine, /^GET http:\/\/127\.0\.0\.1:/);
  } finally {
    await browser?.close();
    await proxy.close();
    await new Promise<void>((resolve, reject) => target.close((error) => error ? reject(error) : resolve()));
  }
});

test('Chromium does not fall back to direct loopback access when its proxy is unavailable', async () => {
  let directRequests = 0;
  const target = net.createServer((socket) => {
    directRequests++;
    socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
  });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  const targetPort = (target.address() as net.AddressInfo).port;
  const unavailableProxy = await startPinnedConnectProxy({ expectedAts: 'greenhouse' });
  const proxyUrl = unavailableProxy.url;
  await unavailableProxy.close();
  let browser;
  try {
    browser = await launchAssistantBrowser({ url: proxyUrl, close: async () => undefined });
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${targetPort}/private`, { timeout: 3000 }).catch(() => null);
    assert.equal(directRequests, 0, 'proxy failure must not open a direct connection');
  } finally {
    await browser?.close();
    await new Promise<void>((resolve, reject) => target.close((error) => error ? reject(error) : resolve()));
  }
});

test('Chromium WebRTC does not send unproxied UDP to a loopback STUN fixture', async () => {
  const udp = dgram.createSocket('udp4');
  let datagrams = 0;
  udp.on('message', () => { datagrams++; });
  await new Promise<void>((resolve) => udp.bind(0, '127.0.0.1', resolve));
  const stunPort = (udp.address() as dgram.AddressInfo).port;
  const proxy = await startPinnedConnectProxy({ expectedAts: 'greenhouse' });
  let browser;
  try {
    browser = await launchAssistantBrowser(proxy);
    const page = await browser.newPage();
    await page.evaluate(async (port) => {
      const peer = new RTCPeerConnection({ iceServers: [{ urls: `stun:127.0.0.1:${port}` }] });
      peer.createDataChannel('probe');
      await peer.setLocalDescription(await peer.createOffer());
      await new Promise((resolve) => setTimeout(resolve, 1200));
      peer.close();
    }, stunPort);
    assert.equal(datagrams, 0, 'WebRTC must not send unproxied UDP outside the pinned proxy');
  } finally {
    await browser?.close();
    await proxy.close();
    await new Promise<void>((resolve) => udp.close(() => resolve()));
  }
});

test('assistant browser policy blocks unsupported navigation before proxy networking', async () => {
  const proxyRequests: string[] = [];
  const proxy = await startPinnedConnectProxy({ expectedAts: 'greenhouse', onRequestLine: (line) => proxyRequests.push(line) });
  let browser;
  try {
    browser = await launchAssistantBrowser(proxy);
    const page = await browser.newPage();
    await guardAssistantPageRequests(page, 'greenhouse', async () => ['93.184.216.34']);
    await assert.rejects(page.goto('https://untrusted.invalid/private', { timeout: 3000 }));
    const assetPage = await browser.newPage();
    await guardAssistantPageRequests(assetPage, 'greenhouse', async () => ['93.184.216.34']);
    await assetPage.setContent('<img src="https://assets.invalid/pixel.png">');
    await assetPage.waitForTimeout(150);
    assert.deepEqual(proxyRequests, [], 'untrusted navigation and third-party assets must be stopped before proxy networking');
  } finally {
    await browser?.close();
    await proxy.close();
  }
});
