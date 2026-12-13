import { HttpException, HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import { AuditService } from '../audit/audit.service';
import { CryptoService } from '../common/crypto.service';
import { env } from '../common/env';
import { PrismaService } from '../common/prisma.service';
import { RedisService } from '../common/redis.service';

const LOCK_SECONDS = 15 * 60;
/** A rotated refresh token presented again within this window gets new tokens instead of revoking the family. */
const REUSE_GRACE_MS = 20_000;

// Compared against when the email is unknown, so timing doesn't reveal which emails exist.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 12);

export interface Tokens {
  accessToken: string;
  refreshToken: string;
  refreshExpires: Date;
}

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly crypto: CryptoService,
    private readonly audit: AuditService,
    private readonly redis: RedisService,
  ) {}

  async login(email: string, password: string, ip?: string): Promise<Tokens> {
    const normalized = email.toLowerCase().trim();
    // Per-account lockout on top of the per-IP throttle: stops slow password guessing spread over
    // many IPs. Counted for unknown e-mails too, so the response doesn't reveal which accounts exist.
    const failKey = `login-fail:${this.crypto.sha256(normalized)}`;
    const failures = Number((await this.redis.client.get(failKey)) ?? 0);
    if (failures >= env().LOGIN_MAX_FAILURES) {
      await this.audit.record('auth.login_locked', { actor: { email: normalized, ip } });
      throw new HttpException('Too many failed sign-ins. Try again in 15 minutes.', HttpStatus.TOO_MANY_REQUESTS);
    }
    const user = await this.prisma.user.findUnique({ where: { email: normalized } });
    // Same work and message whether or not the user exists.
    const ok = await bcrypt.compare(password, user?.passwordHash ?? DUMMY_HASH);
    if (!user || !ok || !user.isActive) {
      await this.redis.client.multi().incr(failKey).expire(failKey, LOCK_SECONDS).exec();
      await this.audit.record('auth.login_failed', { actor: { email: normalized, ip } });
      throw new UnauthorizedException('Email or password is incorrect');
    }
    await this.redis.client.del(failKey);
    await this.prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
    await this.audit.record('auth.login', { actor: { userId: user.id, email: user.email, ip } });
    return this.issue(user.id);
  }

  async issue(userId: string): Promise<Tokens> {
    const accessToken = await this.jwt.signAsync({ sub: userId }, { expiresIn: env().ACCESS_TOKEN_TTL_SECONDS });
    const refreshToken = this.crypto.randomToken(48);
    const refreshExpires = new Date(Date.now() + env().REFRESH_TOKEN_TTL_DAYS * 86400_000);
    await this.prisma.refreshToken.create({
      data: { userId, tokenHash: this.crypto.sha256(refreshToken), expiresAt: refreshExpires },
    });
    return { accessToken, refreshToken, refreshExpires };
  }

  /**
   * Rotation: each refresh token works once. Reuse of a spent token revokes the whole family,
   * except within a short grace window after rotation: a reload or a dropped response can lose the
   * new cookie and send the old token again moments later, which is not an attack. Logout expires
   * the token as well, so the grace window never revives a session the user ended.
   */
  async refresh(refreshToken: string | undefined): Promise<Tokens> {
    if (!refreshToken) throw new UnauthorizedException('Please sign in.');
    const row = await this.prisma.refreshToken.findUnique({ where: { tokenHash: this.crypto.sha256(refreshToken) } });
    if (!row) throw new UnauthorizedException('Your session has ended. Please sign in again.');
    if (row.revokedAt && row.expiresAt > new Date() && Date.now() - row.revokedAt.getTime() < REUSE_GRACE_MS) {
      const user = await this.prisma.user.findUnique({ where: { id: row.userId } });
      if (!user?.isActive) throw new UnauthorizedException('This account is switched off. Ask your administrator.');
      return this.issue(row.userId);
    }
    if (row.revokedAt) {
      await this.prisma.refreshToken.updateMany({ where: { userId: row.userId, revokedAt: null }, data: { revokedAt: new Date(), expiresAt: new Date() } });
      await this.audit.record('auth.refresh_reuse_detected', { actor: { userId: row.userId } });
      throw new UnauthorizedException('Your session has ended. Please sign in again.');
    }
    if (row.expiresAt < new Date()) throw new UnauthorizedException('Your session has ended. Please sign in again.');
    const user = await this.prisma.user.findUnique({ where: { id: row.userId } });
    if (!user?.isActive) throw new UnauthorizedException('This account is switched off. Ask your administrator.');
    await this.prisma.refreshToken.update({ where: { id: row.id }, data: { revokedAt: new Date() } });
    return this.issue(row.userId);
  }

  async logout(refreshToken: string | undefined) {
    if (!refreshToken) return;
    await this.prisma.refreshToken.updateMany({
      where: { tokenHash: this.crypto.sha256(refreshToken) },
      // Expired as well as revoked: the reuse grace window in refresh() must not apply after logout.
      data: { revokedAt: new Date(), expiresAt: new Date() },
    });
  }

  static async hashPassword(pw: string) {
    return bcrypt.hash(pw, 12);
  }
}
