import { Body, Controller, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsEmail, IsString, MinLength } from 'class-validator';
import type { Response } from 'express';
import { env } from '../common/env';
import { AuthService, Tokens } from './auth.service';
import { AuthedRequest, AuthUser, CurrentUser, Public } from './auth.types';

class LoginDto {
  @IsEmail() email!: string;
  @IsString() @MinLength(1) password!: string;
}

const COOKIE = 'cw_refresh';

function setCookie(res: Response, t: Tokens) {
  res.cookie(COOKIE, t.refreshToken, {
    httpOnly: true,
    secure: env().NODE_ENV === 'production',
    sameSite: 'strict',
    path: '/api/auth',
    expires: t.refreshExpires,
  });
}

@Controller('api/auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('login')
  @HttpCode(200)
  async login(@Body() dto: LoginDto, @Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    const t = await this.auth.login(dto.email, dto.password, req.ip);
    setCookie(res, t);
    return { accessToken: t.accessToken };
  }

  @Public()
  @Post('refresh')
  @HttpCode(200)
  async refresh(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    const t = await this.auth.refresh(req.cookies?.[COOKIE]);
    setCookie(res, t);
    return { accessToken: t.accessToken };
  }

  @Public()
  @Post('logout')
  @HttpCode(204)
  async logout(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    await this.auth.logout(req.cookies?.[COOKIE]);
    res.clearCookie(COOKIE, { path: '/api/auth' });
  }

  @Get('me')
  me(@CurrentUser() user: AuthUser) {
    return user;
  }
}
