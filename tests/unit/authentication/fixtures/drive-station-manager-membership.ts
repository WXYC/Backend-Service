/**
 * Driven by protected-account-guard.test.ts in a child process (better-auth is ESM-only, so jest cannot load it).
 * The BS#3823 twin of drive-station-manager-guard.ts: the real `organization()` plugin with WXYC's roles, `bearer()`
 * and self-service deletion, behind the real flat-mount audit layer (so the station-wide turn comes from the real flags
 * in apps/auth/audit-coverage.ts). `user.deleteUser` is enabled here, unlike in auth.definition.ts, so that a refused
 * `/delete-user` differs from a permitted one. `/without-turn/*` skips the audit layer. Prints one JSON object.
 */
import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { toNodeHandler } from 'better-auth/node';
import { admin, bearer, organization } from 'better-auth/plugins';
import { defaultRoles } from 'better-auth/plugins/organization/access';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { holdTurnAcross, mountAuthenticatedAccountAudit } from '../../../../apps/auth/account-audit-middleware';
import { createAuthJsonBodyParser } from '../../../../apps/auth/json-content-type';
import { WXYCRoles } from '../../../../shared/authentication/src/auth.roles';
import {
  protectedAccountGuardPlugin,
  type GuardAuth,
} from '../../../../shared/authentication/src/protected-account-guard';

const BASE = 'http://localhost:8082';
const PASSWORD = 'testpassword123';
process.env.DEFAULT_ORG_SLUG = 'test-org';

type Row = Record<string, any>;
const tables: Record<string, Row[]> = {
  user: [],
  session: [],
  account: [],
  verification: [],
  organization: [],
  member: [],
  invitation: [],
};

const auth = betterAuth({
  baseURL: `${BASE}/auth`,
  secret: 'a-test-secret-that-is-long-enough-for-better-auth-1234',
  database: memoryAdapter(tables),
  emailAndPassword: { enabled: true },
  rateLimit: { enabled: false },
  user: { deleteUser: { enabled: true } },
  plugins: [
    admin(),
    bearer(),
    protectedAccountGuardPlugin(() => auth as unknown as GuardAuth, {
      selectOrgAccounts: (slug) => {
        const org = tables.organization.find((row) => row.slug === slug);
        const rows = tables.member
          .filter((member) => member.organizationId === org?.id)
          .flatMap((member) => {
            const user = tables.user.find((row) => row.id === member.userId);
            return user
              ? [
                  {
                    userId: user.id,
                    memberId: member.id,
                    organizationId: member.organizationId,
                    email: user.email,
                    memberRole: member.role,
                    userRole: user.role ?? null,
                    banned: user.banned ?? null,
                    banExpires: user.banExpires ?? null,
                  },
                ]
              : [];
          });
        return Promise.resolve(rows);
      },
    }),
    // No WXYC role holds `organization: ['delete']`, so `deleter` is a fixture-only role that does.
    organization({ roles: { ...WXYCRoles, deleter: defaultRoles.owner } }),
  ],
});

(globalThis as unknown as { __capabilityFixture: unknown }).__capabilityFixture = {
  auth,
  readCapabilities: () => Promise.resolve([]),
};

const nodeHandler = toNodeHandler(auth);
const app = express();
app.use(createAuthJsonBodyParser());
mountAuthenticatedAccountAudit(app);
app.use('/auth', holdTurnAcross(nodeHandler));
app.post('/without-turn/*path', (req, res) => {
  req.url = req.url.replace('/without-turn', '/auth');
  return nodeHandler(req, res);
});
const server = app.listen(0);
const port = (server.address() as AddressInfo).port;

const adapter = (await auth.$context).adapter;
const createOrg = async (slug: string) =>
  ((await adapter.create({ model: 'organization', data: { name: slug, slug, createdAt: new Date() } })) as Row).id;
const addMember = async (organizationId: string, userId: string, role: string) =>
  (
    (await adapter.create({
      model: 'member',
      data: { organizationId, userId, role, createdAt: new Date() },
    })) as Row
  ).id as string;

const defaultOrg = (await createOrg('test-org')) as string;

async function signUp(name: string, memberRole: string | null, userRole: string | null) {
  const post = (path: string) =>
    auth.handler(
      new Request(`${BASE}/auth${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: BASE },
        body: JSON.stringify({ email: `${name}@test.wxyc.org`, password: PASSWORD, name }),
      })
    );
  const id = ((await (await post('/sign-up/email')).json()) as { user: { id: string } }).user.id;
  await (await auth.$context).internalAdapter.updateUser(id, { role: userRole });
  const memberId = memberRole ? await addMember(defaultOrg, id, memberRole) : '';
  const token = (await post('/sign-in/email')).headers.get('set-auth-token') as string;
  return { id, token, memberId, email: `${name}@test.wxyc.org` };
}
type Person = Awaited<ReturnType<typeof signUp>>;

// A station manager membership lets the operator use the organization routes, but without the admin flag it never counts.
const operator = await signUp('operator', 'stationManager', null);
const solo = await signUp('solo', 'stationManager', 'admin');
const bystander = await signUp('bystander', 'dj', null);
const plain = await signUp('plain', 'dj', null);
const outsider = await signUp('outsider', null, null);
const deleter = await signUp('deleter', 'deleter', null);

const send = async (mount: 'auth' | 'without-turn', path: string, body: unknown, caller: Person) => {
  const res = await fetch(`http://127.0.0.1:${port}/${mount}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE, authorization: `Bearer ${caller.token}` },
    body: JSON.stringify(body),
  });
  const parsed = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
  return { status: res.status, code: parsed?.code ?? null, message: parsed?.message ?? null };
};

type Op = (target: Person) => [path: string, body: unknown, caller: Person];
const ops: Record<string, Op> = {
  'update-member-role': (target) => [
    '/organization/update-member-role',
    { organizationId: defaultOrg, memberId: target.memberId, role: 'dj' },
    operator,
  ],
  'remove-member by id': (target) => [
    '/organization/remove-member',
    { organizationId: defaultOrg, memberIdOrEmail: target.memberId },
    operator,
  ],
  'remove-member by email': (target) => [
    '/organization/remove-member',
    { organizationId: defaultOrg, memberIdOrEmail: target.email },
    operator,
  ],
  leave: (target) => ['/organization/leave', { organizationId: defaultOrg }, target],
  delete: () => ['/organization/delete', { organizationId: defaultOrg }, deleter],
  'update slug': () => ['/organization/update', { organizationId: defaultOrg, data: { slug: 'renamed' } }, operator],
  'delete-user': (target) => ['/delete-user', { password: PASSWORD }, target],
};

const standing = () => ({
  slug: tables.organization.find((row) => row.id === defaultOrg)?.slug ?? null,
  memberRole: tables.member.find((row) => row.id === solo.memberId)?.role ?? null,
  account: tables.user.some((row) => row.id === solo.id),
});

const out: Record<string, any> = { lastManager: {}, withoutTurn: {}, refusedCaller: {}, secondManager: {} };

for (const [name, op] of Object.entries(ops)) {
  out.lastManager[name] = { ...(await send('auth', ...op(solo))), after: standing() };
  out.withoutTurn[name] = (await send('without-turn', ...op(solo))).code;
}

// Callers the organization plugin refuses: whoever they aim at, they get the plugin's answer.
for (const [who, caller] of Object.entries({ plain, outsider })) {
  for (const name of ['update-member-role', 'remove-member by id', 'delete', 'update slug']) {
    // update-member-role lets the creator role past a "no", so a member gets the verdict there (see the guard).
    if (who === 'plain' && name === 'update-member-role') {
      continue;
    }
    const [path, body] = ops[name](solo);
    const [, otherBody] = ops[name](bystander);
    out.refusedCaller[`${who} ${name}`] = {
      onLastManager: await send('auth', path, body, caller),
      onOrdinary: await send('auth', path, otherBody, caller),
    };
  }
}

out.stationManagerDelete = {
  ...(await send('auth', '/organization/delete', { organizationId: defaultOrg }, operator)),
  after: standing(),
};

out.unresolved = {
  'remove-member': (
    await send(
      'auth',
      '/organization/remove-member',
      { organizationId: defaultOrg, memberIdOrEmail: 'nobody@test.wxyc.org' },
      operator
    )
  ).code,
  'update-member-role': (
    await send(
      'auth',
      '/organization/update-member-role',
      { organizationId: defaultOrg, memberId: 'no-such-member', role: 'dj' },
      operator
    )
  ).code,
};

out.rename = (
  await send('without-turn', '/organization/update', { organizationId: defaultOrg, data: { name: 'New' } }, operator)
).status;

const otherOrg = (await createOrg('other-org')) as string;
await addMember(otherOrg, operator.id, 'deleter');
const otherMember = await addMember(otherOrg, bystander.id, 'dj');
const otherWrite = async (path: string, body: object) =>
  (await send('auth', path, { organizationId: otherOrg, ...body }, operator)).status;
out.otherOrg = [
  await otherWrite('/organization/update-member-role', { memberId: otherMember, role: 'member' }),
  await otherWrite('/organization/remove-member', { memberIdOrEmail: otherMember }),
  await otherWrite('/organization/update', { data: { slug: 'other-renamed' } }),
  await otherWrite('/organization/delete', {}),
];

for (const name of ['update-member-role', 'remove-member by id', 'remove-member by email', 'leave', 'delete-user']) {
  const spare = await signUp(`spare-${name.replaceAll(' ', '-')}`, 'stationManager', 'admin');
  out.secondManager[name] = (await send('auth', ...ops[name](spare))).status;
  tables.member = tables.member.filter((row) => row.userId !== spare.id);
}

server.close();
console.log(`RESULT ${JSON.stringify(out)}`);
process.exit(0);
