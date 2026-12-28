import * as fs from 'fs';
import * as path from 'path';
import { deviceSessionAuthOptions } from '../../../shared/authentication/src/device-session-options';

// Without an explicit session config, better-auth defaults to
// expiresIn = 7 days, updateAge = 1 day. Sessions only stay alive while the
// roll-forward keeps extending expiresAt under the same token, so the
// backend pins these values explicitly so the implicit defaults don't
// silently shorten sessions again (BS#966).

// Evaluate a multiplication-only integer expression like "60 * 60 * 24 * 365".
// Avoids the Function constructor (banned by no-implied-eval).
function evalMultiplication(expression: string): number {
  return expression
    .split('*')
    .map((factor) => factor.replace(/_/g, '').trim())
    .reduce((product, factor) => {
      const value = Number(factor);
      if (!Number.isFinite(value)) {
        throw new Error(`Unparseable factor '${factor}' in '${expression}'`);
      }
      return product * value;
    }, 1);
}

describe('auth.definition.ts session configuration', () => {
  const authDefPath = path.resolve(__dirname, '../../../shared/authentication/src/auth.definition.ts');
  let source: string;

  beforeAll(() => {
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    source = fs.readFileSync(authDefPath, 'utf-8');
  });

  it('takes its session settings from deviceSessionAuthOptions', () => {
    expect(source).toMatch(/session:\s*\{\s*\.\.\.deviceSession\.session,/);
  });

  it('sets expiresIn to at least 30 days', () => {
    const { session } = deviceSessionAuthOptions({
      readDeviceFlowCap: () => Promise.resolve(null),
      onError: () => {},
      getErrorReporter: () => ({ captureException: () => {} }),
    });
    expect(session.expiresIn).toBeGreaterThanOrEqual(30 * 24 * 60 * 60);
  });

  it('sets updateAge to no more than 1 day so renewal happens daily on use', () => {
    const match = source.match(/session:\s*\{[\s\S]*?updateAge:\s*([0-9*\s_]+?)[,\n}]/);
    if (match === null) {
      throw new Error('session.updateAge not found in auth.definition.ts');
    }
    const seconds = evalMultiplication(match[1]);
    const oneDaySeconds = 24 * 60 * 60;
    expect(seconds).toBeLessThanOrEqual(oneDaySeconds);
  });
});
