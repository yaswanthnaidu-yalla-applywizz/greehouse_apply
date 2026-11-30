import { lookup } from 'node:dns/promises';
import net, { isIP, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { isAllowedAtsHostname, isDisallowedNetworkAddress, type AssistantAts } from './jobUrl.js';

export type ProxyAddressResolver = (hostname: string) => Promise<string[]>;
export type ProxyTunnelConnector = (address: string, port: number) => Socket;

export interface PinnedConnectProxyOptions {
  expectedAts: AssistantAts;
  resolve?: ProxyAddressResolver;
  connect?: ProxyTunnelConnector;
  onRequestLine?: (line: string) => void;
}

export interface PinnedConnectProxy {
  readonly url: string;
  close(): Promise<void>;
}

const systemResolver: ProxyAddressResolver = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map(({ address }) => address);

function reject(socket: net.Socket, status: number, reason: string): void {
  if (!socket.destroyed) {
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }
}

function parseAuthority(authority: string): { hostname: string; port: number } | null {
  const match = /^([a-z0-9.-]+):([0-9]{1,5})$/i.exec(authority);
  if (!match) return null;
  const hostname = match[1].toLowerCase().replace(/\.$/, '');
  const port = Number(match[2]);
  if (
    !hostname || hostname.length > 253 || isIP(hostname) || port !== 443 ||
    hostname.split('.').some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
  ) return null;
  return { hostname, port };
}

async function handleConnect(
  client: net.Socket,
  requestLine: string,
  expectedAts: AssistantAts,
  resolve: ProxyAddressResolver,
  connect: ProxyTunnelConnector,
): Promise<void> {
  const match = /^CONNECT\s+(\S+)\s+HTTP\/1\.[01]$/i.exec(requestLine);
  const authority = match ? parseAuthority(match[1]) : null;
  if (!authority) {
    reject(client, 403, 'Forbidden');
    return;
  }
  // This boundary also covers WSS/CONNECT, which Playwright page routes do
  // not reliably intercept. Arbitrary public hosts are not tunnel targets.
  if (!isAllowedAtsHostname(authority.hostname, expectedAts)) {
    reject(client, 403, 'Forbidden');
    return;
  }

  let addresses: string[];
  try {
    addresses = await resolve(authority.hostname);
  } catch {
    reject(client, 502, 'Bad Gateway');
    return;
  }
  if (addresses.length === 0 || addresses.some(isDisallowedNetworkAddress)) {
    reject(client, 403, 'Forbidden');
    return;
  }

  // Connect to the exact IP that passed validation. Do not pass the hostname
  // to net.connect(), which would perform a second, rebinding-prone lookup.
  let upstream: net.Socket;
  try {
    upstream = connect(addresses[0], authority.port);
  } catch {
    reject(client, 502, 'Bad Gateway');
    return;
  }
  const finish = () => {
    client.destroy();
    upstream.destroy();
  };
  upstream.once('error', () => {
    reject(client, 502, 'Bad Gateway');
    upstream.destroy();
  });
  upstream.once('connect', () => {
    if (client.destroyed) {
      upstream.destroy();
      return;
    }
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    client.setTimeout(0);
    upstream.setTimeout(0);
    client.pipe(upstream);
    upstream.pipe(client);
  });
  client.once('error', finish);
  client.once('close', () => upstream.destroy());
  upstream.once('close', () => client.destroy());
  upstream.setTimeout(15000, () => upstream.destroy(new Error('CONNECT timeout')));
}

export async function startPinnedConnectProxy(options: PinnedConnectProxyOptions): Promise<PinnedConnectProxy> {
  if (!options.expectedAts) throw new Error('An ATS hostname allowlist is required for the assistant proxy.');
  const resolve = options.resolve ?? systemResolver;
  const connect = options.connect ?? ((address, port) => net.connect({ host: address, port }));
  const server = net.createServer((client) => {
    client.setTimeout(10000, () => client.destroy());
    let buffered = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length > 16_384) {
        client.off('data', onData);
        reject(client, 431, 'Request Header Fields Too Large');
        return;
      }
      const end = buffered.indexOf('\r\n');
      if (end === -1) return;
      client.off('data', onData);
      const line = buffered.subarray(0, end).toString('ascii');
      options.onRequestLine?.(line);
      void handleConnect(client, line, options.expectedAts, resolve, connect);
    };
    client.on('data', onData);
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolveClose, rejectClose) =>
      server.close((error) => error ? rejectClose(error) : resolveClose())),
  };
}
