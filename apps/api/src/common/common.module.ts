import { Global, Module } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { CryptoService } from './crypto.service';
import { PrismaService } from './prisma.service';
import { RateLimiterService } from './rate-limiter.service';
import { RedisService } from './redis.service';

@Global()
@Module({
  providers: [PrismaService, CryptoService, RedisService, RateLimiterService, AuditService],
  exports: [PrismaService, CryptoService, RedisService, RateLimiterService, AuditService],
})
export class CommonModule {}
