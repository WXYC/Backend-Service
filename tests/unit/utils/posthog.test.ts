import { jest } from '@jest/globals';

const mockShutdown = jest.fn<(timeoutMs?: number) => Promise<void>>();
const mockPostHog = jest.fn(() => ({ shutdown: mockShutdown }));
jest.mock('posthog-node', () => ({ PostHog: mockPostHog }));

type PostHogUtils = typeof import('../../../apps/backend/utils/posthog');

describe('Services project PostHog client', () => {
  const saved = { key: process.env.POSTHOG_ERRORS_API_KEY, host: process.env.POSTHOG_HOST };
  let utils: PostHogUtils;

  const restore = (name: string, value: string | undefined) => {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  };

  beforeEach(async () => {
    jest.resetModules();
    mockPostHog.mockClear();
    mockShutdown.mockReset().mockResolvedValue(undefined);
    delete process.env.POSTHOG_ERRORS_API_KEY;
    delete process.env.POSTHOG_HOST;
    utils = await import('../../../apps/backend/utils/posthog');
  });

  afterAll(() => {
    restore('POSTHOG_ERRORS_API_KEY', saved.key);
    restore('POSTHOG_HOST', saved.host);
  });

  it.each([
    ['the default host', undefined, 'https://us.i.posthog.com'],
    ['POSTHOG_HOST', 'https://eu.i.posthog.com', 'https://eu.i.posthog.com'],
  ])('builds one client per process on POSTHOG_ERRORS_API_KEY and %s', (_label, host, expected) => {
    process.env.POSTHOG_ERRORS_API_KEY = 'phc_services';
    restore('POSTHOG_HOST', host);

    const client = utils.getServicesPostHogClient();

    expect(client).not.toBeNull();
    expect(utils.getServicesPostHogClient()).toBe(client);
    expect(mockPostHog).toHaveBeenCalledTimes(1);
    expect(mockPostHog).toHaveBeenCalledWith('phc_services', { host: expected });
  });

  it.each([
    ['unset', undefined],
    ['blank', ''],
  ])('is null when the key is %s', (_label, key) => {
    restore('POSTHOG_ERRORS_API_KEY', key);

    expect(utils.getServicesPostHogClient()).toBeNull();
    expect(mockPostHog).not.toHaveBeenCalled();
  });

  it('shuts the client down with the deadline', async () => {
    process.env.POSTHOG_ERRORS_API_KEY = 'phc_services';
    utils.getServicesPostHogClient();

    await utils.shutdownServicesPostHogClient(2_000);

    expect(mockShutdown).toHaveBeenCalledWith(2_000);
  });

  it('builds no client only to shut it down', async () => {
    process.env.POSTHOG_ERRORS_API_KEY = 'phc_services';

    await utils.shutdownServicesPostHogClient(2_000);

    expect(mockPostHog).not.toHaveBeenCalled();
  });

  it('never rejects, so shutdown goes on', async () => {
    process.env.POSTHOG_ERRORS_API_KEY = 'phc_services';
    utils.getServicesPostHogClient();
    mockShutdown.mockRejectedValue(new Error('timeout'));

    await expect(utils.shutdownServicesPostHogClient(2_000)).resolves.toBeUndefined();
  });
});
