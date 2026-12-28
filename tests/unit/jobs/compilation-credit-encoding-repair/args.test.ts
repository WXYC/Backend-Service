/**
 * Argument parsing for the encoding repair. Strict: a run writes only when the operator names the counts they reviewed
 * and a file to keep the before-state in.
 */

import { parseArgs } from '../../../../jobs/compilation-credit-encoding-repair/args';

const EXECUTE = ['--execute', '--expect-deletes', '5189', '--expect-updates', '80', '--manifest', 'before.jsonl'];

describe('parseArgs', () => {
  it.each<[string[], object]>([
    [[], {}],
    [['--manifest', 'plan.jsonl'], { manifest: 'plan.jsonl' }],
    [EXECUTE, { manifest: 'before.jsonl', execute: { deletes: 5189, updates: 80 } }],
    [
      ['--manifest', 'before.jsonl', '--expect-updates', '0', '--expect-deletes', '0', '--execute'],
      { manifest: 'before.jsonl', execute: { deletes: 0, updates: 0 } },
    ],
  ])('accepts %j', (argv, expected) => {
    expect(parseArgs(argv)).toEqual(expected);
  });

  it.each<[string[], RegExp]>([
    [['--exceute'], /unknown argument '--exceute'/],
    [['--dry-run'], /unknown argument '--dry-run'/],
    [['--manifest=plan.jsonl'], /unknown argument/],
    [['--manifest'], /--manifest needs a value/],
    [['--manifest', '--execute'], /--manifest needs a value/],
    [['--execute'], /--execute needs --expect-deletes, --expect-updates and --manifest/],
    [EXECUTE.slice(0, 5), /--execute needs --expect-deletes, --expect-updates and --manifest/],
    [['--execute', '--expect-deletes', '1', '--manifest', 'm'], /--execute needs/],
    [['--expect-deletes', '1'], /only mean something with --execute/],
    [['--execute', '--expect-deletes', '-1', '--expect-updates', '0', '--manifest', 'm'], /--expect-deletes needs/],
    [['--execute', '--expect-deletes', '5,189', '--expect-updates', '0', '--manifest', 'm'], /a whole number/],
    [['--execute', '--execute'], /given twice/],
  ])('refuses %j', (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(message);
  });
});
