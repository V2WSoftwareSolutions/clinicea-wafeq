import { Body, Controller, HttpCode, Param, Post, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../auth/auth.types';
import { WebhooksService } from './webhooks.service';

@Controller('webhooks')
export class WebhooksController {
  constructor(private readonly webhooks: WebhooksService) {}

  /** Clinicea -> middleware. Answers 200 as soon as the event is stored; the work happens in the queue. */
  // Generous enough for a busy clinic's bursts (Clinicea calls from a few IPs), but caps a flood
  // of forged requests before they reach the token check and the database.
  @Public()
  @Throttle({ default: { limit: 600, ttl: 60_000 } })
  @Post('clinicea/:tenantId/:token')
  @HttpCode(200)
  receive(@Param('tenantId') tenantId: string, @Param('token') token: string, @Query('event') event: string | undefined, @Body() body: unknown) {
    return this.webhooks.receive(tenantId, token, event, body);
  }
}
