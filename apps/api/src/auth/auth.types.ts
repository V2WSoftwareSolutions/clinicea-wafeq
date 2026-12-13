import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Request } from 'express';

export type Permission = 'view' | 'operate' | 'configure' | 'superadmin' | 'people' | 'people-view' | 'config-view' | 'invite';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  isSuperAdmin: boolean;
  memberships: { tenantId: string; role: 'TENANT_ADMIN' | 'SUPPORT' }[];
}

export type AuthedRequest = Request & { user?: AuthUser };

export const IS_PUBLIC = 'isPublic';
export const Public = () => SetMetadata(IS_PUBLIC, true);

export const PERMISSION = 'permission';
/**
 * Tenant-scoped permission. The tenant comes from the :tenantId route param (or ?tenantId=).
 *  view        members of that clinic: its DATA (bills, payments, jobs, reconciliation, stock values)
 *  operate     members: act on its data (poll now, re-sync, retry, dismiss, reconcile, post journals)
 *  people-view members: list the clinic's users
 *  people      Tenant Admin: add users with any role, or remove them
 *  config-view Super Admin, members: its CONFIGURATION (details, connections, mappings, settings)
 *  configure   Super Admin, Tenant Admin: change the configuration
 *  invite      Super Admin, Tenant Admin: add a user (a Super Admin may add Clinic Admins only)
 *  superadmin  Super Admin only
 * A Super Admin configures every clinic but sees no clinic's data unless also a member of it.
 */
export const RequirePermission = (p: Permission) => SetMetadata(PERMISSION, p);

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext) => {
  return ctx.switchToHttp().getRequest<AuthedRequest>().user as AuthUser;
});

export function actorOf(req: AuthedRequest) {
  return { userId: req.user?.id, email: req.user?.email, ip: req.ip };
}

/** Clinics whose records this user may see: the ones they are a member of (Super Admins included). */
export function accessibleTenantIds(user: AuthUser): string[] | null {
  return user.memberships.map((m) => m.tenantId);
}

export function can(user: AuthUser, tenantId: string, p: Permission): boolean {
  if (p === 'superadmin') return user.isSuperAdmin;
  const m = user.memberships.find((x) => x.tenantId === tenantId);
  if (p === 'configure' || p === 'invite') return user.isSuperAdmin || m?.role === 'TENANT_ADMIN';
  if (p === 'config-view') return user.isSuperAdmin || !!m;
  if (p === 'people') return m?.role === 'TENANT_ADMIN';
  if (!m) return false;
  return true;
}
