// Real requirePermissions with a mocked jose, as album-reviews-permissions.route.test.ts does: the stub in
// tests/mocks/authentication.mock.ts never sets req.auth, and the role is read from the verified token.
process.env.BETTER_AUTH_JWKS_URL = 'https://test.example.com/.well-known/jwks.json';
process.env.BETTER_AUTH_ISSUER = 'https://test.example.com';
process.env.BETTER_AUTH_AUDIENCE = 'https://test.example.com';
delete process.env.AUTH_BYPASS;

jest.mock('jose', () => ({
  createRemoteJWKSet: jest.fn(() => jest.fn()),
  jwtVerify: jest.fn(),
  decodeJwt: jest.fn(),
}));
// The seam's `roleToAuthorization` lives in auth.roles, beside the middleware's export; the ceiling the route caps at
// lives in device-authorization.
jest.mock('@wxyc/authentication', () => ({
  ...jest.requireActual('../../../shared/authentication/src/device-authorization'),
  ...jest.requireActual('../../../shared/authentication/src/auth.roles'),
  ...jest.requireActual('../../../shared/authentication/src/auth.middleware'),
}));

import express from 'express';
import { jwtVerify } from 'jose';
import request from 'supertest';
import type { Audience } from '../../../apps/backend/config/featureAccess';
import type { FeatureAudience } from '@wxyc/shared/dtos';
import { feature_access_route } from '../../../apps/backend/routes/feature-access.route';
import { ACCESS_CASES, givenAudience, restoreAudience } from '../../utils/feature-access';
import type { Equal } from '../../utils/type-equal';

const mockedJwtVerify = jwtVerify as jest.MockedFunction<typeof jwtVerify>;
const mockMemberAccount = jest.fn();
jest.mock('../../../apps/backend/services/intake.service', () => ({
  memberAccount: (...args: unknown[]) => mockMemberAccount(...args),
}));

/** What `memberAccount` reads: the account's `auth_member` roles and its `auth_user.capabilities`, in one query. */
const account = (roles: string[], capabilities: string[] = []) => ({
  roles,
  username: 'dj-user',
  email: 'dj@wxyc.org',
  capabilities,
});

const app = express();
app.use(express.json());
app.use('/feature-access', feature_access_route);

/** The token as minted: `claimed` is the capabilities claim, which the route must not read. */
const signIn = (role: string | undefined, claimed: string[] = [], roleCeiling?: string) =>
  mockedJwtVerify.mockResolvedValue({
    payload: {
      sub: 'test-user-id',
      email: 'test@wxyc.org',
      capabilities: claimed,
      ...(role ? { role } : {}),
      ...(roleCeiling === undefined ? {} : { roleCeiling }),
    },
    protectedHeader: { alg: 'RS256' },
    key: {} as never,
  });
const get = () => request(app).get('/feature-access').set('Authorization', 'Bearer test-token');

beforeEach(() => {
  jest.clearAllMocks();
  givenAudience(undefined);
  mockMemberAccount.mockResolvedValue(account(['dj']));
});

afterAll(restoreAudience);

describe('GET /feature-access', () => {
  it.each(ACCESS_CASES)(
    'at audience %s, role %s, capabilities %j answers can_see %s',
    async (audience, role, capabilities, canSee) => {
      givenAudience(audience);
      signIn(role);
      mockMemberAccount.mockResolvedValue(account([role], capabilities));

      const response = await get();

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ reviews: { audience, can_see: canSee } });
    }
  );

  it('reads capabilities from the column, so a grant made after the token was minted shows at once', async () => {
    givenAudience('staff');
    signIn('dj', []);
    expect((await get()).body.reviews.can_see).toBe(false);

    mockMemberAccount.mockResolvedValue(account(['dj'], ['reviews_beta']));
    expect((await get()).body.reviews.can_see).toBe(true);
  });

  it('ignores a capability the token claims but the column no longer holds', async () => {
    givenAudience('staff');
    signIn('dj', ['reviews_beta']);
    expect((await get()).body.reviews.can_see).toBe(false);
  });

  it('judges the account by its strongest membership role, whatever role the token carries (BS#3652)', async () => {
    givenAudience('staff');
    mockMemberAccount.mockResolvedValue(account(['dj', 'musicDirector']));
    for (const tokenRole of ['dj', 'member', undefined]) {
      signIn(tokenRole);
      expect((await get()).body.reviews.can_see).toBe(true);
    }
  });

  it("does not lift an account above its memberships on the strength of its token's role (BS#3652)", async () => {
    givenAudience('staff');
    signIn('musicDirector');
    mockMemberAccount.mockResolvedValue(account(['dj']));
    expect((await get()).body.reviews.can_see).toBe(false);
  });

  // A QR session's token carries `roleCeiling`; the account read from the database is judged under it (BS#3861). Any
  // other value than 'dj' is never minted, and still caps at 'dj' (BS#3974).
  it.each`
    session              | roles                      | capabilities        | ceiling             | audience      | canSee
    ${'station manager'} | ${['stationManager']}      | ${[]}               | ${'dj'}             | ${'staff'}    | ${false}
    ${'music director'}  | ${['dj', 'musicDirector']} | ${[]}               | ${'dj'}             | ${'staff'}    | ${false}
    ${'station manager'} | ${['stationManager']}      | ${[]}               | ${undefined}        | ${'staff'}    | ${true}
    ${'station manager'} | ${['stationManager']}      | ${[]}               | ${'dj'}             | ${'everyone'} | ${true}
    ${'DJ'}              | ${['dj']}                  | ${['reviews_beta']} | ${'dj'}             | ${'staff'}    | ${false}
    ${'DJ'}              | ${['dj']}                  | ${['reviews_beta']} | ${undefined}        | ${'staff'}    | ${true}
    ${'member'}          | ${['member']}              | ${[]}               | ${'dj'}             | ${'everyone'} | ${false}
    ${'no membership'}   | ${[]}                      | ${[]}               | ${'dj'}             | ${'everyone'} | ${false}
    ${'station manager'} | ${['stationManager']}      | ${[]}               | ${'stationManager'} | ${'staff'}    | ${false}
  `(
    '$session with ceiling $ceiling, capabilities $capabilities, at $audience answers can_see $canSee',
    async ({ roles, capabilities, ceiling, audience, canSee }) => {
      givenAudience(audience);
      signIn('dj', [], ceiling);
      mockMemberAccount.mockResolvedValue(account(roles, capabilities));

      expect((await get()).body).toEqual({ reviews: { audience, can_see: canSee } });
    }
  );

  // The cap is `'dj'` alone (BS#3974): the token's own role does not lower it further.
  it.each(['member', undefined])(
    "judges a capped token whose role is %s at its account's role, capped at 'dj'",
    async (tokenRole) => {
      givenAudience('everyone');
      signIn(tokenRole, [], 'dj');
      mockMemberAccount.mockResolvedValue(account(['dj']));
      expect((await get()).body).toEqual({ reviews: { audience: 'everyone', can_see: true } });
    }
  );

  it('judges a token with a null ceiling as uncapped, capabilities included', async () => {
    givenAudience('staff');
    mockedJwtVerify.mockResolvedValue({
      payload: { sub: 'test-user-id', role: 'dj', roleCeiling: null },
      protectedHeader: { alg: 'RS256' },
      key: {} as never,
    });
    mockMemberAccount.mockResolvedValue(account(['dj'], ['reviews_beta']));
    expect((await get()).body).toEqual({ reviews: { audience: 'staff', can_see: true } });
  });

  it('answers can_see false for an account with no membership, which has no role', async () => {
    givenAudience('everyone');
    signIn('dj');
    mockMemberAccount.mockResolvedValue(account([]));
    expect((await get()).body).toEqual({ reviews: { audience: 'everyone', can_see: false } });
  });

  it('answers can_see false for an anonymous session, which carries no role', async () => {
    givenAudience('everyone');
    signIn(undefined);
    mockMemberAccount.mockResolvedValue(account([]));
    expect((await get()).body).toEqual({ reviews: { audience: 'everyone', can_see: false } });
  });

  it("reads the signed-in account's memberships and capabilities once per request", async () => {
    signIn('dj');
    await get();
    expect(mockMemberAccount).toHaveBeenCalledTimes(1);
    expect(mockMemberAccount).toHaveBeenCalledWith('test-user-id');
  });

  it('is not cached by a browser or a shared cache', async () => {
    signIn('dj');
    expect((await get()).headers['cache-control']).toBe('private, no-store');
  });

  it('requires a bearer token', async () => {
    const response = await request(app).get('/feature-access');
    expect(response.status).toBe(401);
    expect(mockMemberAccount).not.toHaveBeenCalled();
  });
});

/** Compile-time pin: the registry's `Audience` is the contract's `FeatureAudience`. */
const audiencePin: Equal<Audience, FeatureAudience> = true;

it("uses the contract's FeatureAudience as the registry Audience", () => {
  expect(audiencePin).toBe(true);
});
