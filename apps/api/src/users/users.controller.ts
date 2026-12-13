import { BadRequestException, Body, Controller, ForbiddenException, Get, NotFoundException, Param, Patch, Post, Req } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import { IsBoolean, IsEmail, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { AuditService } from '../audit/audit.service';
import { AuthService, revokeAccessTokens } from '../auth/auth.service';
import { RedisService } from '../common/redis.service';
import { actorOf, AuthedRequest, AuthUser, CurrentUser, RequirePermission } from '../auth/auth.types';
import { PrismaService } from '../common/prisma.service';

class CreateUserDto {
  @IsEmail() email!: string;
  @IsString() @MinLength(2) @MaxLength(120) name!: string;
  @IsString() @MinLength(10) @MaxLength(72) password!: string;
}
class UpdateUserDto {
  @IsOptional() @IsBoolean() isActive?: boolean;
  @IsOptional() @IsString() @MinLength(10) @MaxLength(72) password?: string;
}
class PasswordDto {
  @IsString() @MaxLength(72) current!: string;
  @IsString() @MinLength(10) @MaxLength(72) next!: string;
}

/*
 * These endpoints manage Super Admin accounts only. A clinic's users are added and removed by its
 * Clinic Admin (tenants/:id/members); a Super Admin cannot create, reset or switch off a clinic user,
 * which would otherwise let them sign in as that user and see the clinic's data.
 */

@Controller('api/users')
export class UsersController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly redis: RedisService,
  ) {}

  @Get()
  @RequirePermission('superadmin')
  async list() {
    // Super Admin accounts only: a clinic's users belong to that clinic and are managed by its Clinic Admin.
    const users = await this.prisma.user.findMany({ where: { isSuperAdmin: true }, orderBy: { email: 'asc' } });
    return users.map((u) => ({ id: u.id, email: u.email, name: u.name, isSuperAdmin: u.isSuperAdmin, isActive: u.isActive, lastLoginAt: u.lastLoginAt }));
  }

  @Post()
  @RequirePermission('superadmin')
  async create(@Body() dto: CreateUserDto, @Req() req: AuthedRequest) {
    const email = dto.email.toLowerCase().trim();
    if (await this.prisma.user.findUnique({ where: { email } })) throw new BadRequestException('Someone with this email already has an account.');
    const u = await this.prisma.user.create({ data: { email, name: dto.name, isSuperAdmin: true, passwordHash: await AuthService.hashPassword(dto.password) } });
    await this.audit.record('user.created', { actor: actorOf(req), target: email, details: { isSuperAdmin: true } });
    return { id: u.id, email: u.email };
  }

  @Patch(':id')
  @RequirePermission('superadmin')
  async update(@Param('id') id: string, @Body() dto: UpdateUserDto, @Req() req: AuthedRequest) {
    if (id === req.user?.id && dto.isActive === false) throw new BadRequestException('You can’t switch off your own account.');
    const target = await this.prisma.user.findUnique({ where: { id } });
    if (!target) throw new NotFoundException('This account no longer exists. Refresh the page.');
    if (!target.isSuperAdmin) throw new ForbiddenException('Clinic users are managed by their Clinic Admin.');
    const data: Record<string, unknown> = {};
    if (dto.isActive !== undefined) data.isActive = dto.isActive;
    if (dto.password) data.passwordHash = await AuthService.hashPassword(dto.password);
    await this.prisma.user.update({ where: { id }, data });
    if (dto.isActive === false || dto.password) {
      await this.prisma.refreshToken.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date(), expiresAt: new Date() } });
      await revokeAccessTokens(this.redis, id);
    }
    await this.audit.record('user.updated', { actor: actorOf(req), target: id, details: { ...dto, password: dto.password ? 'changed' : undefined } });
    return { ok: true };
  }

  @Post('me/password')
  async changePassword(@CurrentUser() user: AuthUser, @Body() dto: PasswordDto, @Req() req: AuthedRequest) {
    const u = await this.prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    if (!(await bcrypt.compare(dto.current, u.passwordHash))) throw new BadRequestException('Your current password is not correct.');
    await this.prisma.user.update({ where: { id: user.id }, data: { passwordHash: await AuthService.hashPassword(dto.next) } });
    // End every session, this page included (expired too, so the refresh grace window can't revive them).
    await this.prisma.refreshToken.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date(), expiresAt: new Date() } });
    await revokeAccessTokens(this.redis, user.id);
    await this.audit.record('user.password_changed', { actor: actorOf(req), target: user.email });
    return { ok: true };
  }
}
