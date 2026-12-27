/**
 * Child-process driver that answers HTTP GETs through the real `/library` router, for
 * `tests/integration/library-shared-matcher-parity.spec.js`. The catalog flags are process-wide env vars, and turning
 * them on for the CI backend would change every other catalog spec, so the spec serves the router here instead.
 *
 * Usage: `tsx run-catalog-http.ts <JSON array of { path, query }>`, with `AUTH_BYPASS=true` and `NODE_ENV=test`.
 * Prints one `HTTP_RESULT:[{ status, body }]` line, one entry per request.
 */

import express from 'express';
import type { AddressInfo } from 'node:net';
import { closeDatabaseConnection } from '@wxyc/database';
import errorHandler from '../../apps/backend/middleware/errorHandler.js';
import { library_route } from '../../apps/backend/routes/library.route.js';
import { runDriver } from './run-driver.js';

type Get = { path: string; query: Record<string, string> };

const main = async (): Promise<void> => {
  const requests = JSON.parse(process.argv[2]) as Get[];
  const app = express();
  app.use('/library', library_route);
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;

  const answers = [];
  for (const { path, query } of requests) {
    const response = await fetch(`http://127.0.0.1:${port}${path}?${new URLSearchParams(query).toString()}`, {
      headers: { Authorization: 'Bearer catalog-http-driver' },
    });
    answers.push({ status: response.status, body: (await response.json()) as unknown });
  }
  console.log(`HTTP_RESULT:${JSON.stringify(answers)}`);
  server.close();
  await closeDatabaseConnection();
};

runDriver(main);
