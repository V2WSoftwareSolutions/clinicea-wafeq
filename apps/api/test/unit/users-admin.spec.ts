/* The /api/users endpoints manage Super Admin accounts only: a Super Admin must not be able to reset,
 * switch off or create a clinic user (that would let them sign in as one and see clinic data). */
import { ForbiddenException } from '@nestjs/common';
import type { AuthedRequest } from '../../src/auth/auth.types';
import { UsersController } from '../../src/users/users.controller';

function setup() {
  const users = new Map([
    ['clinic', { id: 'clinic', email: 'ca@x.test', isSuperAdmin: false }],
    ['sa2', { id: 'sa2', email: 'sa2@x.test', isSuperAdmin: true }],
  ]);
  const updates: unknown[] = [];
  const created: { isSuperAdmin: boolean }[] = [];
  const revoked: string[] = [];
  const prisma = {
    user: {
      findUnique: async ({ where }: { where: { id?: string; email?: string } }) => (where.id ? (users.get(where.id) ?? null) : null),
      update: async (a: unknown) => (updates.push(a), a),
      create: async ({ data }: { data: { isSuperAdmin: boolean } }) => (created.push(data), { id: 'n', ...data }),
    },
    refreshToken: { updateMany: async () => ({ count: 1 }) },
  };
  const redis = { client: { set: async (k: string) => (revoked.push(k), 'OK') } };
  const ctl = new UsersController(prisma as never, { record: async () => undefined } as never, redis as never);
  const req = { user: { id: 'sa1', email: 'sa1@x.test', isSuperAdmin: true, memberships: [] }, ip: '127.0.0.1' } as unknown as AuthedRequest;
  return { ctl, req, updates, created, revoked };
}

describe('Super Admin account management', () => {
  it('cannot reset or switch off a clinic user', async () => {
    const { ctl, req, updates } = setup();
    await expect(ctl.update('clinic', { password: 'new-password-1' }, req)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(ctl.update('clinic', { isActive: false }, req)).rejects.toBeInstanceOf(ForbiddenException);
    expect(updates).toHaveLength(0);
  });
  it('can reset another Super Admin, and their open sessions end at once', async () => {
    const { ctl, req, updates, revoked } = setup();
    await ctl.update('sa2', { password: 'new-password-1' }, req);
    expect(updates).toHaveLength(1);
    expect(revoked).toEqual(['tokens-revoked:sa2']);
  });
  it('creates Super Admin accounts only', async () => {
    const { ctl, req, created } = setup();
    await ctl.create({ email: 'new@x.test', name: 'New', password: 'long-enough-1' }, req);
    expect(created[0]?.isSuperAdmin).toBe(true);
  });
});
