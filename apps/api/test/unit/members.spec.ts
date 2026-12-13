/* Who may add whom to a clinic, and what the clinics list shows a Super Admin. Prisma is faked in memory. */
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { AuthUser, AuthedRequest } from '../../src/auth/auth.types';
import { TenantsController } from '../../src/tenants/tenants.controller';

const superAdmin: AuthUser = { id: 's', email: 'sa@x.test', name: 'S', isSuperAdmin: true, memberships: [] };
const clinicAdmin: AuthUser = { id: 'a', email: 'ca@x.test', name: 'A', isSuperAdmin: false, memberships: [{ tenantId: 'c1', role: 'TENANT_ADMIN' }] };

function setup(users: { id: string; email: string; isSuperAdmin: boolean }[] = [], members: { userId: string; role: string }[] = []) {
  const created: unknown[] = [];
  const upserts: unknown[] = [];
  const prisma = {
    user: {
      findUnique: async ({ where }: { where: { email: string } }) => users.find((u) => u.email === where.email) ?? null,
      create: async ({ data }: { data: { email: string } }) => (created.push(data), { id: 'new', ...data, isSuperAdmin: false }),
    },
    tenantUser: {
      upsert: async (a: unknown) => (upserts.push(a), a),
      count: async ({ where }: { where: { role?: string } }) => members.filter((m) => !where.role || m.role === where.role).length,
      findUnique: async ({ where }: { where: { tenantId_userId: { userId: string } } }) => members.find((m) => m.userId === where.tenantId_userId.userId) ?? null,
      findMany: async ({ where }: { where: { role?: string } }) => members.filter((m) => !where.role || m.role === where.role),
      deleteMany: async () => ({ count: 1 }),
    },
    tenant: {
      findMany: async () => [
        { id: 'c1', name: 'Mine', status: 'ACTIVE', settings: null, clinicea: null, wafeq: null },
        { id: 'c2', name: 'Other', status: 'ACTIVE', settings: null, clinicea: null, wafeq: null },
      ],
    },
    syncJob: {
      groupBy: async ({ where }: { where: { tenantId: { in: string[] } } }) =>
        where.tenantId.in.map((tenantId) => ({ tenantId, status: 'FAILED', _count: 3, _max: { finishedAt: new Date() } })),
    },
  };
  const audit = { record: async () => undefined };
  const ctl = new TenantsController(prisma as never, audit as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  const req = (user: AuthUser) => ({ user, ip: '127.0.0.1' }) as unknown as AuthedRequest;
  return { ctl, req, created, upserts };
}

describe('adding people to a clinic', () => {
  it('a Super Admin cannot add a Clinic Admin once the clinic has one (they decide who has access)', async () => {
    const { ctl, req, upserts } = setup([], [{ userId: 'a', role: 'TENANT_ADMIN' }]);
    await expect(ctl.addMember('c1', { email: 'mine@x.test', role: 'TENANT_ADMIN', name: 'Me', password: 'long-enough-1' }, req(superAdmin))).rejects.toBeInstanceOf(ForbiddenException);
    expect(upserts).toHaveLength(0);
  });
  it('the last Clinic Admin cannot be removed or demoted', async () => {
    const { ctl, req } = setup([{ id: 'b', email: 'b@x.test', isSuperAdmin: false }], [{ userId: 'a', role: 'TENANT_ADMIN' }, { userId: 'b', role: 'TENANT_ADMIN' }]);
    await expect(ctl.removeMember('c1', 'b', req(clinicAdmin))).resolves.toEqual({ ok: true });
    const only = setup([{ id: 'b', email: 'b@x.test', isSuperAdmin: false }], [{ userId: 'b', role: 'TENANT_ADMIN' }]);
    await expect(only.ctl.removeMember('c1', 'b', only.req(clinicAdmin))).rejects.toBeInstanceOf(BadRequestException);
    await expect(only.ctl.addMember('c1', { email: 'b@x.test', role: 'SUPPORT' }, only.req(clinicAdmin))).rejects.toBeInstanceOf(BadRequestException);
  });
  it('a Super Admin can add a Clinic Admin', async () => {
    const { ctl, req, upserts } = setup();
    await ctl.addMember('c1', { email: 'New@Clinic.test', role: 'TENANT_ADMIN', name: 'New', password: 'long-enough-1' }, req(superAdmin));
    expect(upserts).toHaveLength(1);
  });
  it('a Super Admin cannot add Support users (the Clinic Admin does)', async () => {
    const { ctl, req, upserts } = setup();
    await expect(ctl.addMember('c1', { email: 'x@clinic.test', role: 'SUPPORT', name: 'X', password: 'long-enough-1' }, req(superAdmin))).rejects.toBeInstanceOf(ForbiddenException);
    expect(upserts).toHaveLength(0);
  });
  it('nobody can make a Super Admin a clinic member (it would show them clinic data)', async () => {
    const { ctl, req, upserts } = setup([{ id: 's', email: 'sa@x.test', isSuperAdmin: true }]);
    await expect(ctl.addMember('c1', { email: 'sa@x.test', role: 'TENANT_ADMIN' }, req(clinicAdmin))).rejects.toBeInstanceOf(BadRequestException);
    expect(upserts).toHaveLength(0);
  });
  it('a Clinic Admin can add Support users', async () => {
    const { ctl, req, upserts } = setup();
    await ctl.addMember('c1', { email: 'help@clinic.test', role: 'SUPPORT', name: 'Help', password: 'long-enough-1' }, req(clinicAdmin));
    expect(upserts).toHaveLength(1);
  });
  it('a new user needs a name and password, and nothing is created without them', async () => {
    const { ctl, req, created, upserts } = setup();
    await expect(ctl.addMember('c1', { email: 'n@clinic.test', role: 'TENANT_ADMIN' }, req(superAdmin))).rejects.toBeInstanceOf(BadRequestException);
    expect(created).toHaveLength(0);
    expect(upserts).toHaveLength(0);
  });
});

describe('clinics list', () => {
  it('a Super Admin sees every clinic but no sync counts', async () => {
    const rows = await setup().ctl.list(superAdmin);
    expect(rows.map((r) => r.name)).toEqual(['Mine', 'Other']);
    for (const r of rows) expect([r.pending, r.failed, r.lastSuccessAt]).toEqual([null, null, null]);
  });
  it('a member sees the counts of their own clinic', async () => {
    const rows = await setup().ctl.list(clinicAdmin);
    expect(rows.find((r) => r.id === 'c1')?.failed).toBe(3);
  });
});
