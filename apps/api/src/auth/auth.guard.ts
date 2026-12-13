import { addLogContext } from '../common/logger';
import { CanActivate, ExecutionContext, ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../common/prisma.service';
import { RedisService } from '../common/redis.service';
import { AuthedRequest, can, IS_PUBLIC, Permission, PERMISSION } from './auth.types';

/**
 * Global guard: validates the access token, loads the user and memberships fresh from the
 * database (so a removed membership takes effect immediately), then checks the tenant permission.
 * A tenant the user can't see answers 404, not 403, so tenant IDs can't be probed.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [ctx.getHandler(), ctx.getClass()]);
    if (isPublic) return true;

    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : undefined;
    if (!token) throw new UnauthorizedException('Please sign in.');

    let payload: { sub: string; iat?: number };
    try {
      payload = await this.jwt.verifyAsync(token);
    } catch {
      throw new UnauthorizedException('Your session has ended. Please sign in again.');
    }
    // Tokens issued before a password change or deactivation are refused (see AuthService.revokeAccessTokens).
    const revokedAt = Number((await this.redis.client.get(`tokens-revoked:${payload.sub}`)) ?? 0);
    if (revokedAt && (payload.iat ?? 0) < revokedAt) throw new UnauthorizedException('Your session has ended. Please sign in again.');

    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      include: { memberships: { select: { tenantId: true, role: true } } },
    });
    if (!user || !user.isActive) throw new UnauthorizedException('This account is switched off. Ask your administrator.');
    addLogContext({ userId: user.id });
    req.user = {
      id: user.id,
      email: user.email,
      name: user.name,
      isSuperAdmin: user.isSuperAdmin,
      memberships: user.memberships,
    };

    const permission = this.reflector.getAllAndOverride<Permission>(PERMISSION, [ctx.getHandler(), ctx.getClass()]);
    if (!permission) return true;
    if (permission === 'superadmin') {
      if (!req.user.isSuperAdmin) throw new ForbiddenException('Only a Super Admin can do this.');
      return true;
    }
    const tenantId = (req.params?.tenantId as string | undefined) ?? (req.query?.tenantId as string | undefined);
    if (!tenantId) {
      // Cross-tenant listing endpoints filter by accessible tenants themselves.
      if (permission === 'configure' && !req.user.memberships.some((m) => m.role === 'TENANT_ADMIN')) {
        throw new ForbiddenException();
      }
      return true;
    }
    // A Super Admin reaches every clinic's configuration, never its data (view / operate).
    const configuresAsSuperAdmin = req.user.isSuperAdmin && ['config-view', 'configure', 'invite'].includes(permission);
    if (!configuresAsSuperAdmin && !can(req.user, tenantId, 'view')) throw new NotFoundException('This clinic was not found, or you don’t have access to it.');
    if (!can(req.user, tenantId, permission)) throw new ForbiddenException('You don’t have permission to do this. Ask your Clinic Admin.');
    return true;
  }
}
