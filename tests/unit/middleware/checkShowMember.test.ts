import { jest } from '@jest/globals';
import type { Request, Response, NextFunction } from 'express';

const mockGetDJsInCurrentShow = jest.fn<() => Promise<{ id: string }[]>>();

jest.mock('../../../apps/backend/services/flowsheet.service', () => ({
  getDJsInCurrentShow: mockGetDJsInCurrentShow,
}));

import {
  openShowMemberUnlessNamed,
  rowWriteCaller,
  showMemberMiddleware,
} from '../../../apps/backend/middleware/checkShowMember';

function createMockReqResNext(userId: string) {
  const req = {
    auth: { id: userId },
  } as unknown as Request;

  const statusMock = jest.fn().mockReturnThis();
  const jsonMock = jest.fn().mockReturnThis();
  const res = {
    status: statusMock,
    json: jsonMock,
    locals: {},
  } as unknown as Response;

  const next = jest.fn() as unknown as NextFunction;

  return { req, res, next, statusMock, jsonMock };
}

describe('showMemberMiddleware', () => {
  const originalAuthBypass = process.env.AUTH_BYPASS;
  const originalNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    delete process.env.AUTH_BYPASS;
    delete process.env.NODE_ENV;
  });

  afterAll(() => {
    if (originalAuthBypass !== undefined) {
      process.env.AUTH_BYPASS = originalAuthBypass;
    } else {
      delete process.env.AUTH_BYPASS;
    }
    if (originalNodeEnv !== undefined) {
      process.env.NODE_ENV = originalNodeEnv;
    } else {
      delete process.env.NODE_ENV;
    }
  });

  describe('AUTH_BYPASS gating (BS#1097)', () => {
    it('does NOT short-circuit when AUTH_BYPASS=true but NODE_ENV is unset', async () => {
      process.env.AUTH_BYPASS = 'true';
      delete process.env.NODE_ENV;
      mockGetDJsInCurrentShow.mockResolvedValue([{ id: 'dj-alice' }]);

      const { req, res, next, statusMock } = createMockReqResNext('dj-charlie');

      await showMemberMiddleware(req, res, next);

      // Bypass must not engage outside dev/test — the real authz check runs.
      expect(statusMock).toHaveBeenCalledWith(400);
      expect(next).not.toHaveBeenCalled();
    });

    it('does NOT short-circuit when AUTH_BYPASS=true and NODE_ENV=production', async () => {
      process.env.AUTH_BYPASS = 'true';
      process.env.NODE_ENV = 'production';
      mockGetDJsInCurrentShow.mockResolvedValue([{ id: 'dj-alice' }]);

      const { req, res, next, statusMock } = createMockReqResNext('dj-charlie');

      await showMemberMiddleware(req, res, next);

      expect(statusMock).toHaveBeenCalledWith(400);
      expect(next).not.toHaveBeenCalled();
    });

    it('does NOT short-circuit when AUTH_BYPASS=true and NODE_ENV=test (BS#1533)', async () => {
      // The integration env runs with AUTH_BYPASS=true + NODE_ENV=test; the
      // membership check must run for real there so the deployed middleware
      // chain is exercised. Only NODE_ENV=development keeps the hatch.
      process.env.AUTH_BYPASS = 'true';
      process.env.NODE_ENV = 'test';
      mockGetDJsInCurrentShow.mockResolvedValue([{ id: 'dj-alice' }]);

      const { req, res, next, statusMock } = createMockReqResNext('dj-charlie');

      await showMemberMiddleware(req, res, next);

      expect(statusMock).toHaveBeenCalledWith(400);
      expect(next).not.toHaveBeenCalled();
    });

    it('short-circuits when AUTH_BYPASS=true and NODE_ENV=development', async () => {
      process.env.AUTH_BYPASS = 'true';
      process.env.NODE_ENV = 'development';

      const { req, res, next, statusMock } = createMockReqResNext('dj-charlie');

      await showMemberMiddleware(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(statusMock).not.toHaveBeenCalled();
    });
  });

  it('rejects a DJ who is not in the current show', async () => {
    mockGetDJsInCurrentShow.mockResolvedValue([{ id: 'dj-alice' }, { id: 'dj-bob' }]);

    const { req, res, next, statusMock, jsonMock } = createMockReqResNext('dj-charlie');

    await showMemberMiddleware(req, res, next);

    expect(statusMock).toHaveBeenCalledWith(400);
    expect(jsonMock).toHaveBeenCalledWith({
      message: 'Bad Request: DJ not a member of show',
    });
    expect(next).not.toHaveBeenCalled();
  });

  it('allows a DJ who is in the current show', async () => {
    mockGetDJsInCurrentShow.mockResolvedValue([{ id: 'dj-alice' }, { id: 'dj-bob' }]);

    const { req, res, next, statusMock } = createMockReqResNext('dj-alice');

    await showMemberMiddleware(req, res, next);

    expect(next).toHaveBeenCalled();
    expect(statusMock).not.toHaveBeenCalled();
  });

  it('rejects when there are no DJs in the current show', async () => {
    mockGetDJsInCurrentShow.mockResolvedValue([]);

    const { req, res, next, statusMock } = createMockReqResNext('dj-alice');

    await showMemberMiddleware(req, res, next);

    expect(statusMock).toHaveBeenCalledWith(400);
    expect(next).not.toHaveBeenCalled();
  });

  it('calls next(error) when getDJsInCurrentShow throws', async () => {
    const dbError = new Error('DB connection lost');
    mockGetDJsInCurrentShow.mockRejectedValue(dbError);

    const { req, res, next, statusMock } = createMockReqResNext('dj-alice');

    await showMemberMiddleware(req, res, next);

    expect(next).toHaveBeenCalledWith(dbError);
    expect(statusMock).not.toHaveBeenCalled();
  });
});

describe('rowWriteCaller (BS#3438)', () => {
  const originalAuthBypass = process.env.AUTH_BYPASS;
  const originalNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    if (originalAuthBypass !== undefined) process.env.AUTH_BYPASS = originalAuthBypass;
    else delete process.env.AUTH_BYPASS;
    if (originalNodeEnv !== undefined) process.env.NODE_ENV = originalNodeEnv;
    else delete process.env.NODE_ENV;
  });

  const caller = (canManageFlowsheet: boolean) => ({ id: 'dj-alice', canManageFlowsheet });

  it.each([
    ['AUTH_BYPASS=true under NODE_ENV=development', 'true', 'development', { auth: { id: 'dj-alice' } }, null],
    ['AUTH_BYPASS=true under NODE_ENV=test', 'true', 'test', { auth: { id: 'dj-alice' } }, caller(false)],
    ['no bypass, id on req.auth', undefined, 'production', { auth: { id: 'dj-alice' } }, caller(false)],
    ['no bypass, a dj role', undefined, 'production', { auth: { id: 'dj-alice', role: 'dj' } }, caller(false)],
    [
      'no bypass, a musicDirector role',
      undefined,
      'production',
      { auth: { id: 'dj-alice', role: 'musicDirector' } },
      caller(true),
    ],
    [
      'no bypass, a stationManager role',
      undefined,
      'production',
      { auth: { id: 'dj-alice', role: 'stationManager' } },
      caller(true),
    ],
    [
      'no bypass, an unrecognized role',
      undefined,
      'production',
      { auth: { id: 'dj-alice', role: 'nope' } },
      caller(false),
    ],
    ['no bypass, no identity at all', undefined, 'production', {}, { id: '', canManageFlowsheet: false }],
  ])('%s', (_name, bypass, nodeEnv, reqFields, expected) => {
    if (bypass === undefined) {
      delete process.env.AUTH_BYPASS;
    } else {
      process.env.AUTH_BYPASS = bypass;
    }
    process.env.NODE_ENV = nodeEnv;

    expect(rowWriteCaller(reqFields as Request, { locals: {} } as Response)).toEqual(expected);
  });
});

describe('openShowMemberUnlessNamed (BS#2701)', () => {
  test.each([
    ['no body', undefined, false],
    ['a body that names no show', { message: 'Talkset' }, false],
    ['a body that names a show', { show_id: 5 }, true],
    // Not a usable id, but the controller answers for it: it must not fall through to the open show.
    ['a null show_id', { show_id: null }, true],
  ])('%s', async (_name, body, passes) => {
    mockGetDJsInCurrentShow.mockReset().mockResolvedValue([{ id: 'dj-alice' }]);
    const { req, res, next, statusMock } = createMockReqResNext('dj-charlie');
    req.body = body;

    await openShowMemberUnlessNamed(req, res, next);

    expect((next as unknown as jest.Mock).mock.calls.length).toBe(passes ? 1 : 0);
    expect(mockGetDJsInCurrentShow).toHaveBeenCalledTimes(passes ? 0 : 1);
    if (!passes) {
      expect(statusMock).toHaveBeenCalledWith(400);
    }
  });
});
