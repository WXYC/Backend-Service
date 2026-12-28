/** Command-line parsing for the encoding repair, split from `job.ts` so it can be tested without running a job. */

export const USAGE =
  'usage: job.js [--manifest <path>] | --execute --expect-deletes <n> --expect-updates <n> --manifest <path>';

export interface Args {
  /** Where to write the JSONL manifest; undefined prints it to stdout. */
  manifest?: string;
  /** Present only for a run that writes: the counts the operator reviewed in the dry run. */
  execute?: { deletes: number; updates: number };
}

const VALUE_FLAGS = ['--manifest', '--expect-deletes', '--expect-updates'];

/**
 * Strict on purpose: an argument that is misspelt, repeated or half-given stops the run.
 *
 * @throws on an unknown or repeated argument, a missing or malformed value, `--execute` without both counts and a
 *   manifest path, or a count without `--execute`
 */
export function parseArgs(argv: string[]): Args {
  const fail = (message: string): never => {
    throw new Error(`${message}. ${USAGE}`);
  };
  const seen = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const takesValue = VALUE_FLAGS.includes(flag);
    if (!takesValue && flag !== '--execute') fail(`unknown argument '${flag}'`);
    if (seen.has(flag)) fail(`${flag} given twice`);
    let value = '';
    if (takesValue) {
      value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) fail(`${flag} needs a value`);
      i += 1;
    }
    seen.set(flag, value);
  }

  const count = (flag: string): number => {
    const value = seen.get(flag)!;
    if (!/^\d+$/.test(value)) fail(`${flag} needs a whole number, got '${value}'`);
    return Number(value);
  };

  const manifest = seen.get('--manifest');
  if (!seen.has('--execute')) {
    if (seen.has('--expect-deletes') || seen.has('--expect-updates')) {
      fail('--expect-deletes and --expect-updates only mean something with --execute');
    }
    return manifest === undefined ? {} : { manifest };
  }
  if (!seen.has('--expect-deletes') || !seen.has('--expect-updates') || manifest === undefined) {
    fail('--execute needs --expect-deletes, --expect-updates and --manifest');
  }
  return { manifest, execute: { deletes: count('--expect-deletes'), updates: count('--expect-updates') } };
}
