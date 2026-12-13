import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Request } from 'express';

export type Permission = 'view' | 'operate' | 'configure' | 'superadmin' | 'people' | 'people-view' | 'config-view' | 'setup';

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
 *  operate     members: act on its data (retry, dismiss, reconcile, post journals)
 *  config-view Super Admin, members: its CONFIGURATION (details, connections, mappings, settings)
 *  configure   Super Admin, Tenant Admin: change the configuration
 *  setup       Super Admin, members: setup tools (poll now, re-sync one bill)
 *  people      Super Admin, Tenant Admin (add or remove a clinic's users)
 *  people-view Super Admin, any member (list a clinic's users)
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
  if (p === 'people' || p === 'configure') return user.isSuperAdmin || m?.role === 'TENANT_ADMIN';
  if (p === 'people-view' || p === 'config-view' || p === 'setup') return user.isSuperAdmin || !!m;
  if (!m) return false;
  return true;
}
