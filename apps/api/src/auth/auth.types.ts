import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Request } from 'express';

export type Permission = 'view' | 'operate' | 'configure' | 'superadmin';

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
 *  view       Super Admin, Tenant Admin, Support
 *  operate    Super Admin, Tenant Admin, Support (retry jobs, trigger polls)
 *  configure  Super Admin, Tenant Admin (credentials, mappings, settings, users)
 *  superadmin Super Admin only
 */
export const RequirePermission = (p: Permission) => SetMetadata(PERMISSION, p);

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext) => {
  return ctx.switchToHttp().getRequest<AuthedRequest>().user as AuthUser;
});

export function actorOf(req: AuthedRequest) {
  return { userId: req.user?.id, email: req.user?.email, ip: req.ip };
}

/** null = every tenant (Super Admin). */
export function accessibleTenantIds(user: AuthUser): string[] | null {
  return user.isSuperAdmin ? null : user.memberships.map((m) => m.tenantId);
}

export function can(user: AuthUser, tenantId: string, p: Permission): boolean {
  if (user.isSuperAdmin) return true;
  if (p === 'superadmin') return false;
  const m = user.memberships.find((x) => x.tenantId === tenantId);
  if (!m) return false;
  if (p === 'configure') return m.role === 'TENANT_ADMIN';
  return true;
}
