/* Super Admins configure every clinic but see no clinic's data (bills, payments, jobs) unless a member. */
import { accessibleTenantIds, can, type AuthUser } from '../../src/auth/auth.types';

const superAdmin: AuthUser = { id: 's', email: 's@x', name: 'S', isSuperAdmin: true, memberships: [] };
const superMember: AuthUser = { ...superAdmin, memberships: [{ tenantId: 'c1', role: 'TENANT_ADMIN' }] };
const clinicAdmin: AuthUser = { id: 'a', email: 'a@x', name: 'A', isSuperAdmin: false, memberships: [{ tenantId: 'c1', role: 'TENANT_ADMIN' }] };
const support: AuthUser = { id: 'p', email: 'p@x', name: 'P', isSuperAdmin: false, memberships: [{ tenantId: 'c1', role: 'SUPPORT' }] };

describe('access rules', () => {
  it('a Super Admin cannot see or act on a clinic’s data unless a member', () => {
    for (const p of ['view', 'operate'] as const) expect(can(superAdmin, 'c1', p)).toBe(false);
    expect(accessibleTenantIds(superAdmin)).toEqual([]);
  });
  it('a Super Admin sees and changes any clinic’s configuration, people and status', () => {
    for (const p of ['config-view', 'configure', 'setup', 'people', 'people-view', 'superadmin'] as const) expect(can(superAdmin, 'c1', p)).toBe(true);
  });
  it('a Super Admin who is also a member sees that clinic only', () => {
    expect(can(superMember, 'c1', 'configure')).toBe(true);
    expect(can(superMember, 'c2', 'view')).toBe(false);
    expect(accessibleTenantIds(superMember)).toEqual(['c1']);
  });
  it('clinic roles are unchanged', () => {
    expect(can(clinicAdmin, 'c1', 'configure')).toBe(true);
    expect(can(clinicAdmin, 'c1', 'people')).toBe(true);
    expect(can(support, 'c1', 'view')).toBe(true);
    expect(can(support, 'c1', 'configure')).toBe(false);
    expect(can(support, 'c1', 'config-view')).toBe(true);
    expect(can(support, 'c1', 'setup')).toBe(true);
    expect(can(support, 'c1', 'people')).toBe(false);
    expect(can(support, 'c1', 'people-view')).toBe(true);
    expect(can(clinicAdmin, 'c2', 'view')).toBe(false);
    expect(can(clinicAdmin, 'c1', 'superadmin')).toBe(false);
  });
});
