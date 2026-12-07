import { describe, it, expect } from '@jest/globals';
import express from 'express';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { listenOnLoopback } from './fixtures/listen-on-loopback';

// The `drive-*.ts` fixtures call their own server at 127.0.0.1, so each server has to be bound there.
describe('better-auth fixture servers bind the address they are called on', () => {
  const dir = resolve(__dirname, 'fixtures');
  const fixtures = readdirSync(dir).filter((name) => name.startsWith('drive-'));

  it('listens on 127.0.0.1 and reports the port', async () => {
    const { server, port } = await listenOnLoopback(express());
    const address = server.address();
    server.close();

    expect(address).toMatchObject({ address: '127.0.0.1', port });
  });

  it.each(fixtures)('%s starts its server through the helper', (name) => {
    const source = readFileSync(resolve(dir, name), 'utf8');

    expect(source).toContain('await listenOnLoopback(app)');
    expect(source).not.toMatch(/\.listen\(/);
  });
});
