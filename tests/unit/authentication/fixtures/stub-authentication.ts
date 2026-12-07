/**
 * Stands in for `@wxyc/authentication`, `@wxyc/database`, `@wxyc/observability` and `drizzle-orm` when
 * drive-capability-guard.ts or drive-station-manager-guard.ts bundles the real apps/auth/account-audit-middleware.ts
 * (the BS#3717 turn queue). The middleware reads the session through `auth.api.getSession` and the subject's
 * capabilities through a drizzle select; here both are answered by the fixture's in-memory better-auth instance, so
 * the queue, `holdTurnAcross` and the guard plugins all run for real. A fixture that sets `recordAuditEvent` receives
 * each audit row.
 */
type Fixture = {
  auth: { api: { getSession: (input: { headers: Headers }) => Promise<unknown> } };
  readCapabilities: (id: string) => Promise<string[]>;
  recordAuditEvent?: (event: never) => void;
};
const fixture = (): Fixture => (globalThis as unknown as { __capabilityFixture: Fixture }).__capabilityFixture;

export const auth = { api: { getSession: (input: { headers: Headers }) => fixture().auth.api.getSession(input) } };
export const deriveStationSignupIpHash = (): string | null => null;
export const eq = (_column: unknown, value: unknown): unknown => value;
export const user = { id: 'id', capabilities: 'capabilities' };
export const db = {
  select: () => ({
    from: () => ({
      where: (id: string) => ({
        limit: async () => [{ capabilities: await fixture().readCapabilities(id) }],
      }),
    }),
  }),
};
export const recordAccountAuditEvent = (event: never): Promise<void> =>
  Promise.resolve(fixture().recordAuditEvent?.(event));
export const getErrorReporter = () => ({ captureException: (): void => undefined });
export const parseBearerToken = (header: string | undefined): string | null => header?.replace(/^Bearer /, '') ?? null;
export { capabilityTurn } from '../../../../shared/authentication/src/capability-turn';
