import { session } from '../../../shared/database/src/schema';

describe('auth_session.role_ceiling schema (BS#3857)', () => {
  it('is a nullable varchar(32), so password sessions carry no ceiling', () => {
    expect(session.roleCeiling.name).toBe('role_ceiling');
    expect(session.roleCeiling.getSQLType()).toBe('varchar(32)');
    expect(session.roleCeiling.notNull).toBe(false);
    expect(session.roleCeiling.hasDefault).toBe(false);
  });
});
