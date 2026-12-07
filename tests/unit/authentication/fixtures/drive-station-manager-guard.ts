/**
 * Driven by protected-account-guard.test.ts in a child process (better-auth is ESM-only, so jest cannot load it).
 * Runs the real better-auth router with an in-memory adapter, `admin()`, `bearer()` and the BS#3822 guard, behind an
 * Express app wired like apps/auth/app.ts: the body parser, the real account-audit mount (so the station-wide turn
 * comes from the real flags in apps/auth/audit-coverage.ts), then `holdTurnAcross(toNodeHandler(auth))`. A second
 * mount skips the audit layer, so a request there holds no turn. Prints one JSON object.
 */
import { betterAuth } from 'better-auth';
import { toNodeHandler } from 'better-auth/node';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { adminPrefixAuditMiddleware, holdTurnAcross } from '../../../../apps/auth/account-audit-middleware';
import { createAuthJsonBodyParser } from '../../../../apps/auth/json-content-type';
import { admin, bearer } from 'better-auth/plugins';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { protectedAccountGuardPlugin } from '../../../../shared/authentication/src/protected-account-guard';

const BASE = 'http://localhost:8082';
process.env.DEFAULT_ORG_SLUG = 'test-org';
const memberRoles = new Map<string, string>();
const auditEvents: Array<{ action: string; outcome: number; errorCode: string | null }> = [];

// Account writes park here while a gate is armed, so the race below can hold the first write open.
let gated = false;
const parked: Array<() => void> = [];

const auth = betterAuth({
  baseURL: `${BASE}/auth`,
  secret: 'a-test-secret-that-is-long-enough-for-better-auth-1234',
  database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
  emailAndPassword: { enabled: true },
  rateLimit: { enabled: false },
  databaseHooks: {
    user: {
      update: {
        before: async () => {
          if (gated) {
            await new Promise<void>((resolve) => parked.push(resolve));
          }
        },
      },
    },
  },
  plugins: [
    admin(),
    bearer(),
    protectedAccountGuardPlugin(() => auth, {
      selectOrgAccounts: async () => {
        const found = await Promise.all(
          [...memberRoles].map(async ([id, memberRole]) => {
            const account = await findUser(id);
            return account
              ? [
                  {
                    userId: id,
                    memberId: `member-${id}`,
                    organizationId: 'org-default',
                    email: `${account.name}@test.wxyc.org`,
                    memberRole,
                    userRole: account.role ?? null,
                    banned: account.banned ?? null,
                    banExpires: account.banExpires ?? null,
                  },
                ]
              : [];
          })
        );
        return found.flat();
      },
    }),
  ],
});

type Account = { name: string; role?: string | null; banned?: boolean | null; banExpires?: Date | null };
const findUser = async (id: string) => (await (await auth.$context).internalAdapter.findUserById(id)) as Account | null;

(globalThis as unknown as { __capabilityFixture: unknown }).__capabilityFixture = {
  auth,
  readCapabilities: () => Promise.resolve([]),
  recordAuditEvent: (event: (typeof auditEvents)[number]) => auditEvents.push(event),
};

const nodeHandler = toNodeHandler(auth);
const app = express();
app.use(createAuthJsonBodyParser());
app.use('/auth/admin', adminPrefixAuditMiddleware());
app.use('/auth', holdTurnAcross(nodeHandler));
app.post('/without-turn/:op', (req, res) => {
  req.url = `/auth/admin/${String(req.params.op)}`;
  return nodeHandler(req, res);
});
const server = app.listen(0);
const port = (server.address() as AddressInfo).port;

const until = async (done: () => boolean, ms = 2000) => {
  for (const start = Date.now(); !done() && Date.now() - start < ms;) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

async function signUp(name: string, memberRole: string, userRole: string | null) {
  const post = (path: string) =>
    auth.handler(
      new Request(`${BASE}/auth${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: BASE },
        body: JSON.stringify({ email: `${name}@test.wxyc.org`, password: 'testpassword123', name }),
      })
    );
  const id = ((await (await post('/sign-up/email')).json()) as { user: { id: string } }).user.id;
  await (await auth.$context).internalAdapter.updateUser(id, { role: userRole });
  memberRoles.set(id, memberRole);
  const token = (await post('/sign-in/email')).headers.get('set-auth-token') as string;
  return { id, token };
}

// The caller holds the admin flag without a station manager membership, so it never counts as one.
const operator = await signUp('operator', 'dj', 'admin');
const solo = await signUp('solo', 'stationManager', 'admin');
const bystander = await signUp('bystander', 'dj', null);
// A signed-in account without the admin flag: the admin plugin refuses it every guarded route.
const plain = await signUp('plain', 'dj', null);

const send = async (path: string, body: unknown, token = operator.token) => {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE, authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const parsed = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
  return { status: res.status, code: parsed.code, message: parsed.message };
};

const sendAudited = async (op: string, body: unknown) => {
  const seen = auditEvents.length;
  const response = await send(`/auth/admin/${op}`, body);
  await until(() => auditEvents.length > seen);
  return { ...response, auditErrorCode: auditEvents[seen]?.errorCode ?? null };
};

const state = async (id: string) => {
  const found = await findUser(id);
  return found && { name: found.name, role: found.role ?? null, banned: found.banned ?? false };
};

const writes: Record<string, (userId: string) => unknown> = {
  'set-role': (userId) => ({ userId, role: 'user' }),
  'update-user': (userId) => ({ userId, data: { role: 'user' } }),
  'ban-user': (userId) => ({ userId }),
  'remove-user': (userId) => ({ userId }),
};

const out: Record<string, unknown> = {};
const lastManager: Record<string, unknown> = {};
const withoutTurn: Record<string, unknown> = {};
const nonAdmin: Record<string, unknown> = {};
const secondManager: Record<string, unknown> = {};

for (const [op, body] of Object.entries(writes)) {
  lastManager[op] = { ...(await sendAudited(op, body(solo.id))), after: await state(solo.id) };
  withoutTurn[op] = { ...(await send(`/without-turn/${op}`, body(bystander.id))), after: await state(bystander.id) };
  // The same caller aims at the last station manager and at an ordinary account; the answers must not differ.
  nonAdmin[op] = {
    onLastManager: await send(`/auth/admin/${op}`, body(solo.id), plain.token),
    onOrdinary: await send(`/auth/admin/${op}`, body(bystander.id), plain.token),
    after: [await state(solo.id), await state(bystander.id)],
  };
}
out['nonAdmin'] = nonAdmin;
out['lastManager'] = lastManager;
out['withoutTurn'] = withoutTurn;
out['arrayUserId'] = await sendAudited('remove-user', { userId: [solo.id] });
out['rename'] = await send('/without-turn/update-user', { userId: bystander.id, data: { name: 'Renamed' } });

try {
  await auth.api.setRole({
    body: { userId: bystander.id, role: 'user' },
    headers: new Headers({ authorization: `Bearer ${operator.token}` }),
  });
  out['direct'] = { status: 200 };
} catch (error) {
  const e = error as { statusCode?: number; body?: { code?: string } };
  out['direct'] = { status: e.statusCode, code: e.body?.code };
}

for (const [op, body] of Object.entries(writes)) {
  const spare = await signUp(`spare-${op}`, 'stationManager', 'admin');
  secondManager[op] = (await sendAudited(op, body(spare.id))).status;
  memberRoles.delete(spare.id);
}
out['secondManager'] = secondManager;

// Two requests each ban one of the last two station managers. The first parks at its write while holding the
// station-wide turn, so the second cannot read the accounts until that write has landed.
const other = await signUp('other', 'stationManager', 'admin');
gated = true;
const first = send('/auth/admin/ban-user', { userId: solo.id });
await until(() => parked.length === 1);
const second = send('/auth/admin/ban-user', { userId: other.id });
await until(() => parked.length === 2, 300);
gated = false;
parked.splice(0).forEach((release) => release());
out['race'] = {
  statuses: [(await first).status, (await second).status],
  secondCode: (await second).code,
  banned: [(await state(solo.id))?.banned, (await state(other.id))?.banned],
};

server.close();
console.log(`RESULT ${JSON.stringify(out)}`);
process.exit(0);
