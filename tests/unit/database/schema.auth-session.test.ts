import { readFileSync } from 'fs';
import { resolve } from 'path';
import { session } from '../../../shared/database/src/schema';

describe('auth_session.role_ceiling schema (BS#3857)', () => {
  it('is a nullable varchar(32), so password sessions carry no ceiling', () => {
    expect(session.roleCeiling.name).toBe('role_ceiling');
    expect(session.roleCeiling.getSQLType()).toBe('varchar(32)');
    expect(session.roleCeiling.notNull).toBe(false);
    expect(session.roleCeiling.hasDefault).toBe(false);
  });

  // better-auth is ESM only, so the service's config object cannot load here: this reads its source.
  it('is declared to better-auth as a session field that clients cannot write', () => {
    const definition = readFileSync(
      resolve(__dirname, '../../../shared/authentication/src/auth.definition.ts'),
      'utf8'
    );

    expect(definition).toMatch(
      /additionalFields:\s*\{\s*(?:\/\/[^\n]*\n\s*)*roleCeiling:\s*\{\s*type:\s*'string',\s*required:\s*false,\s*input:\s*false\s*\}/
    );
  });
});
