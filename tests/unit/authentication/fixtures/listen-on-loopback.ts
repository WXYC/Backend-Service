import type { Express } from 'express';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

/**
 * Starts a fixture's server on 127.0.0.1, the address the fixture calls. A bare `listen(0)` binds the IPv6 wildcard, and
 * macOS can give it a port another process already holds on 127.0.0.1; that process then answers the fixture's requests.
 */
export async function listenOnLoopback(app: Express) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, port: (server.address() as AddressInfo).port };
}
