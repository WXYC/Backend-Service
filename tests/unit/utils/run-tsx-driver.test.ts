import { runTsxDriver } from '../../utils/run-tsx-driver';

const DRIVER = 'tests/fixtures/print-result-driver.ts';
const OPTIONS = { marker: 'PRINT_RESULT', timeoutMs: 30_000 };

describe('runTsxDriver', () => {
  it.each([
    ['a short answer', 10],
    ['an answer of several MB', 5_000_000],
  ])(
    'returns %s whole',
    (_label, length) => {
      expect(runTsxDriver(DRIVER, [String(length)], OPTIONS)).toHaveLength(length);
    },
    40_000
  );

  it('fails with exit code 1 and the error text when the driver fails', () => {
    expect(() => runTsxDriver(DRIVER, ['10', 'no Stereolab records'], OPTIONS)).toThrow(
      expect.objectContaining({ status: 1, stderr: expect.stringContaining('no Stereolab records') })
    );
  }, 40_000);
});
