import { BadRequestException, Body, Controller, Get, Param, Patch, Post, Req } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import { IsBoolean, IsEmail, IsOptional, IsString, MinLength } from 'class-validator';
import { AuditService } from '../audit/audit.service';
import { AuthService } from '../auth/auth.service';
import { actorOf, AuthedRequest, AuthUser, CurrentUser, RequirePermission } from '../auth/auth.types';
import { PrismaService } from '../common/prisma.service';

class CreateUserDto {
  @IsEmail() email!: string;
  @IsString() @MinLength(2) name!: string;
  @IsString() @MinLength(10) password!: string;
  @IsOptional() @IsBoolean() isSuperAdmin?: boolean;
}
class UpdateUserDto {
  @IsOptional() @IsBoolean() isActive?: boolean;
  @IsOptional() @IsBoolean() isSuperAdmin?: boolean;
  @IsOptional() @IsString() @MinLength(10) password?: string;
}
class PasswordDto {
  @IsString() current!: string;
  @IsString() @MinLength(10) next!: string;
}

@Controller('api/users')
export class UsersController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  @RequirePermission('superadmin')
  async list() {
    const users = await this.prisma.user.findMany({ include: { memberships: { include: { tenant: { select: { name: true } } } } }, orderBy: { email: 'asc' } });
    return users.map((u) => ({
      id: u.id,
      email: u.email,
      name: u.name,
      isSuperAdmin: u.isSuperAdmin,
      isActive: u.isActive,
      lastLoginAt: u.lastLoginAt,
      memberships: u.memberships.map((m) => ({ tenantId: m.tenantId, tenant: m.tenant.name, role: m.role })),
    }));
  }

  @Post()
  @RequirePermission('superadmin')
  async create(@Body() dto: CreateUserDto, @Req() req: AuthedRequest) {
    const email = dto.email.toLowerCase().trim();
    if (await this.prisma.user.findUnique({ where: { email } })) throw new BadRequestException('A user with this email exists');
    const u = await this.prisma.user.create({ data: { email, name: dto.name, isSuperAdmin: !!dto.isSuperAdmin, passwordHash: await AuthService.hashPassword(dto.password) } });
    await this.audit.record('user.created', { actor: actorOf(req), target: email, details: { isSuperAdmin: !!dto.isSuperAdmin } });
    return { id: u.id, email: u.email };
  }

  @Patch(':id')
  @RequirePermission('superadmin')
  async update(@Param('id') id: string, @Body() dto: UpdateUserDto, @Req() req: AuthedRequest) {
    if (id === req.user?.id && (dto.isActive === false || dto.isSuperAdmin === false)) throw new BadRequestException("You can't demote or deactivate yourself");
    const data: Record<string, unknown> = {};
    if (dto.isActive !== undefined) data.isActive = dto.isActive;
    if (dto.isSuperAdmin !== undefined) data.isSuperAdmin = dto.isSuperAdmin;
    if (dto.password) data.passwordHash = await AuthService.hashPassword(dto.password);
    await this.prisma.user.update({ where: { id }, data });
    if (dto.isActive === false || dto.password) await this.prisma.refreshToken.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date(), expiresAt: new Date() } });
    await this.audit.record('user.updated', { actor: actorOf(req), target: id, details: { ...dto, password: dto.password ? 'changed' : undefined } });
    return { ok: true };
  }

  @Post('me/password')
  async changePassword(@CurrentUser() user: AuthUser, @Body() dto: PasswordDto, @Req() req: AuthedRequest) {
    const u = await this.prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    if (!(await bcrypt.compare(dto.current, u.passwordHash))) throw new BadRequestException('Current password is wrong');
    await this.prisma.user.update({ where: { id: user.id }, data: { passwordHash: await AuthService.hashPassword(dto.next) } });
    // End every other session (expired too, so the refresh grace window can't revive them). The current
    // page keeps its short-lived access token and is asked to sign in again when it runs out.
    await this.prisma.refreshToken.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date(), expiresAt: new Date() } });
    await this.audit.record('user.password_changed', { actor: actorOf(req), target: user.email });
    return { ok: true };
  }
}
