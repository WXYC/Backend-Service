import { describe, expect, it } from '@jest/globals';

import { parseArgs } from '../../../../jobs/library-label-backfill/args';

describe('parseArgs', () => {
  it.each([
    [['--manifest', '/out/a.jsonl'], { mode: 'apply', execute: false, manifest: '/out/a.jsonl' }],
    [['--execute', '--manifest', '/out/a.jsonl'], { mode: 'apply', execute: true, manifest: '/out/a.jsonl' }],
    [['--undo', '/out/a.jsonl'], { mode: 'undo', execute: false, manifest: '/out/a.jsonl' }],
    [['--undo', '/out/a.jsonl', '--execute'], { mode: 'undo', execute: true, manifest: '/out/a.jsonl' }],
  ])('reads %j', (argv, args) => {
    expect(parseArgs(argv)).toEqual(args);
  });

  it.each([
    [[], /--manifest/],
    [['--execute'], /--manifest/],
    [['--manifest'], /needs a value/],
    [['--undo', '--execute'], /needs a value/],
    [['--manifest', 'a', '--undo', 'b'], /either/],
    [['--manifest', 'a', '--manifest', 'b'], /twice/],
    [['--manifest', 'a', '--force'], /unknown/],
  ])('refuses %j', (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(message);
  });
});
