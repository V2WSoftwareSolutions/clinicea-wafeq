import { BadRequestException, Body, Controller, Get, Param, Post, Put, Query, Req } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsNumber, IsOptional, Min } from 'class-validator';
import { actorOf, AuthedRequest, RequirePermission } from '../auth/auth.types';
import { ReconciliationService } from './reconciliation.service';

class ClosingDto {
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) bills?: number | null;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) payments?: number | null;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) refunds?: number | null;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
function checkDate(d: string) {
  if (!DATE.test(d)) throw new BadRequestException('Dates are YYYY-MM-DD');
  return d;
}

@Controller('api/tenants/:tenantId/reconciliation')
export class ReconciliationController {
  constructor(private readonly recon: ReconciliationService) {}

  @Get()
  @RequirePermission('view')
  list(@Param('tenantId') tenantId: string, @Query('from') from: string, @Query('to') to: string) {
    const today = new Date().toISOString().slice(0, 10);
    return this.recon.list(tenantId, checkDate(from ?? new Date(Date.now() - 13 * 86400_000).toISOString().slice(0, 10)), checkDate(to ?? today));
  }

  @Post(':date/run')
  @RequirePermission('operate')
  run(@Param('tenantId') tenantId: string, @Param('date') date: string) {
    return this.recon.run(tenantId, checkDate(date));
  }

  @Get(':date/:clinicId')
  @RequirePermission('view')
  drill(@Param('tenantId') tenantId: string, @Param('date') date: string, @Param('clinicId') clinicId: string) {
    return this.recon.drilldown(tenantId, clinicId, checkDate(date));
  }

  /** Figures typed in from the clinic's Closing report for that day. */
  @Put(':date/:clinicId/closing')
  @RequirePermission('operate')
  closing(@Param('tenantId') tenantId: string, @Param('date') date: string, @Param('clinicId') clinicId: string, @Body() dto: ClosingDto, @Req() req: AuthedRequest) {
    return this.recon.setClosing(tenantId, clinicId, checkDate(date), dto, actorOf(req));
  }
}
