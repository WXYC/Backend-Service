/**
 * The request line stays on its own search while the shared catalog matcher is on: identical `artist` and `title` go
 * through `requestLine.controller.ts` to `library.service.ts`'s both-mode cascade, not to the matcher.
 */
import { jest } from '@jest/globals';
import type { Request, Response } from 'express';
import { db } from '../../mocks/database.mock';
import { renderSql } from '../../utils/render-sql';

jest.mock('../../../apps/backend/services/requestLine/index', () => ({
  parseOnly: jest.fn(),
  getConfig: jest.fn(),
  isParsingEnabled: jest.fn(),
  processRequest: jest.fn(),
}));
jest.mock('../../../apps/backend/services/slack/index', () => ({ postTextToSlack: jest.fn() }));

import { searchLibraryEndpoint } from '../../../apps/backend/controllers/requestLine.controller';
import { resetConfig as resetSharedMatcherConfig } from '../../../apps/backend/config/catalogSharedMatcher';

const execute = db.execute as unknown as jest.Mock<(query: unknown) => Promise<unknown[]>>;

describe('GET /library/search with CATALOG_SHARED_MATCHER_ENABLED', () => {
  const original = process.env.CATALOG_SHARED_MATCHER_ENABLED;

  afterAll(() => {
    if (original === undefined) delete process.env.CATALOG_SHARED_MATCHER_ENABLED;
    else process.env.CATALOG_SHARED_MATCHER_ENABLED = original;
    resetSharedMatcherConfig();
  });

  it('searches identical artist and title as it does with the flag off', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const statements = async (flag: string) => {
      process.env.CATALOG_SHARED_MATCHER_ENABLED = flag;
      resetSharedMatcherConfig();
      execute.mockReset();
      execute.mockResolvedValue([]);
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      const req = { query: { artist: 'Stereolab', title: 'Stereolab' }, method: 'GET' };
      await searchLibraryEndpoint(req as unknown as Request, res as unknown as Response, jest.fn());
      expect(res.status).toHaveBeenCalledWith(200);
      return execute.mock.calls.map((call) => renderSql(call[0]));
    };
    await statements('false'); // the first search also runs the memoized health checks
    const off = await statements('false');
    const on = await statements('true');

    expect(on).toEqual(off);
    expect(on.join(' ')).toContain('search_doc');
    expect(on.join(' ')).not.toContain('MATERIALIZED');
  });
});
