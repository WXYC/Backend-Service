/** Command-line parsing for the label fill, split from `apply.ts` so it can be tested without running it. */

export const USAGE = 'usage: apply.js [--execute] --manifest <path> | apply.js [--execute] --undo <manifest>';

export interface Args {
  mode: 'apply' | 'undo';
  /** Without it, nothing is written to the database. */
  execute: boolean;
  /** For `apply`, the file to create; for `undo`, the file to read. */
  manifest: string;
}

const VALUE_FLAGS = ['--manifest', '--undo'];

/**
 * Strict on purpose: an argument that is misspelt, repeated or half-given stops the run.
 *
 * @throws on an unknown or repeated argument, a missing value, or not exactly one of `--manifest` and `--undo`
 */
export function parseArgs(argv: readonly string[]): Args {
  const fail = (message: string): never => {
    throw new Error(`${message}. ${USAGE}`);
  };
  const seen = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const takesValue = VALUE_FLAGS.includes(flag);
    if (!takesValue && flag !== '--execute') {
      fail(`unknown argument '${flag}'`);
    }
    if (seen.has(flag)) {
      fail(`${flag} given twice`);
    }
    let value = '';
    if (takesValue) {
      value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        fail(`${flag} needs a value`);
      }
      i += 1;
    }
    seen.set(flag, value);
  }
  if (seen.has('--manifest') === seen.has('--undo')) {
    fail('give either --manifest or --undo');
  }
  const mode = seen.has('--undo') ? 'undo' : 'apply';
  return { mode, execute: seen.has('--execute'), manifest: seen.get(mode === 'undo' ? '--undo' : '--manifest')! };
}
