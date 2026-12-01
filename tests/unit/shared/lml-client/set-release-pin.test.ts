/**
 * `setReleasePin`: the client for LML's `PUT /api/v1/library-release-override/{legacy_release_id}`
 * (LML#1522, wxyc-shared#787), the Discogs release picker's pin write (BS#3793, plan BS#3790).
 *
 * What matters: the request carries `LML_PIN_WRITER_API_KEY`, never the shared `LML_API_KEY`; an
 * unset pin-writer key fails before any request rather than falling back to the shared one; the
 * override is per request, so every other call still sends `LML_API_KEY`; and a 409 or 422 keeps
 * LML's reason so the music director can be told why.
 */

import { describe, it, expect, jest, beforeEach, afterAll } from '@jest/globals';

const mockFetch = jest.fn<typeof global.fetch>();
global.fetch = mockFetch;

import {
  LmlAuthError,
  LmlClientError,
  LmlReleasePinRefusedError,
  getRelease,
  setReleasePin,
  type ReleasePinWriteResponse,
} from '@wxyc/lml-client';

const SHARED_KEY = 's'.repeat(16);
const PIN_WRITER_KEY = 'p'.repeat(16);

const respond = (status: number, body: unknown) =>
  mockFetch.mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    json: () => Promise.resolve(body),
  } as unknown as globalThis.Response);

const REQUEST = { discogs_release_id: 530321, source: 'md-user-1', note: null };
const WRITTEN: ReleasePinWriteResponse = {
  legacy_release_id: 39541,
  discogs_release_id: 530321,
  source: 'md-user-1',
  binds: true,
  replaced: { discogs_release_id: 36792451, source: 'alex-l-2026' },
};

const authHeader = (call: number) =>
  (mockFetch.mock.calls[call][1]?.headers as Record<string, string> | undefined)?.Authorization;

describe('setReleasePin', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...originalEnv,
      LIBRARY_METADATA_URL: 'http://lml.test:8000',
      LML_API_KEY: SHARED_KEY,
      LML_PIN_WRITER_API_KEY: PIN_WRITER_KEY,
    };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('PUTs the pin for the legacy release id with the pin-writer key and returns LML’s answer', async () => {
    respond(200, WRITTEN);

    expect(await setReleasePin(39541, REQUEST, { caller: 'release-picker-set-pin' })).toEqual(WRITTEN);

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('http://lml.test:8000/api/v1/library-release-override/39541');
    expect(init?.method).toBe('PUT');
    expect(JSON.parse(init?.body as string)).toEqual(REQUEST);
    expect((init?.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(authHeader(0)).toBe(`Bearer ${PIN_WRITER_KEY}`);
  });

  it.each([
    ['unset', undefined],
    ['empty', ''],
  ])(
    'refuses without a request when LML_PIN_WRITER_API_KEY is %s, never falling back to LML_API_KEY',
    async (_label, value) => {
      if (value === undefined) {
        delete process.env.LML_PIN_WRITER_API_KEY;
      } else {
        process.env.LML_PIN_WRITER_API_KEY = value;
      }

      const outcome = setReleasePin(39541, REQUEST, { caller: 'release-picker-set-pin' });

      await expect(outcome).rejects.toBeInstanceOf(LmlClientError);
      await expect(outcome).rejects.toThrow(/LML_PIN_WRITER_API_KEY is not set/);
      expect(mockFetch).not.toHaveBeenCalled();
    }
  );

  it('leaves every other call on the shared key', async () => {
    respond(200, WRITTEN);
    await setReleasePin(39541, REQUEST, { caller: 'release-picker-set-pin' });
    respond(200, { release_id: 530321 });
    await getRelease(530321);

    expect(authHeader(0)).toBe(`Bearer ${PIN_WRITER_KEY}`);
    expect(authHeader(1)).toBe(`Bearer ${SHARED_KEY}`);
  });

  it.each([
    [409, 'The release-override setting is off.'],
    [422, 'Discogs release 530321 did not resolve.'],
  ])('a %i keeps LML’s reason on a LmlReleasePinRefusedError', async (status, message) => {
    respond(status, { message });

    const outcome = setReleasePin(39541, REQUEST, { caller: 'release-picker-set-pin' });

    await expect(outcome).rejects.toBeInstanceOf(LmlReleasePinRefusedError);
    await expect(outcome).rejects.toMatchObject({ statusCode: status, reason: message });
  });

  it('a refusal body without a message still names the status', async () => {
    respond(409, {});

    await expect(setReleasePin(39541, REQUEST, { caller: 'release-picker-set-pin' })).rejects.toMatchObject({
      statusCode: 409,
      reason: 'LML refused the pin (409)',
    });
  });

  it.each([
    [401, LmlAuthError, 401],
    [403, LmlAuthError, 403],
    [503, LmlClientError, 502],
  ])('a %i surfaces as %p with status %i, like every other LML call', async (status, errorClass, statusCode) => {
    respond(status, { message: 'nope' });

    const outcome = setReleasePin(39541, REQUEST, { caller: 'release-picker-set-pin' });

    await expect(outcome).rejects.toBeInstanceOf(errorClass);
    await expect(outcome).rejects.toMatchObject({ statusCode });
    await expect(outcome).rejects.not.toBeInstanceOf(LmlReleasePinRefusedError);
  });
});
