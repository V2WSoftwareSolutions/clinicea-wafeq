import { Body, Controller, Get, Param, Put, Query, Req } from '@nestjs/common';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsNumber, IsOptional, IsString, MaxLength, ValidateNested } from 'class-validator';
import { AuditService } from '../audit/audit.service';
import { actorOf, AuthedRequest, RequirePermission } from '../auth/auth.types';
import { MappingService } from './mapping.service';
import { JobsService } from '../sync/jobs.service';
import { PLACES_OF_SUPPLY } from '../sync/transform';

class ClinicRow {
  @IsString() cliniceaClinicId!: string;
  @IsString() @MaxLength(200) clinicName!: string;
  @IsOptional() @IsString() wafeqCostCenterId?: string | null;
  @IsOptional() @IsString() wafeqBranchId?: string | null;
  @IsOptional() @IsIn(PLACES_OF_SUPPLY) placeOfSupply?: string;
  @IsBoolean() enabled!: boolean;
}
class TaxRow {
  @IsString() cliniceaTaxId!: string;
  @IsString() cliniceaName!: string;
  @IsNumber() ratePercent!: number;
  @IsString() wafeqTaxRateId!: string;
}
class IncomeRow {
  @IsString() itemType!: string;
  @IsString() itemCategory!: string;
  @IsString() wafeqAccountId!: string;
}
class PaymentRow {
  @IsString() @MaxLength(100) paymentMode!: string;
  @IsString() wafeqAccountId!: string;
}
class ExpenseAccountRow {
  @IsString() @MaxLength(191) accountHead!: string;
  @IsString() wafeqAccountId!: string;
}
class PurchaseTaxRow {
  @IsString() @MaxLength(191) cliniceaTaxKey!: string;
  @IsNumber() ratePercent!: number;
  @IsString() wafeqTaxRateId!: string;
}
class MappingsDto {
  @IsOptional() @IsArray() @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => ExpenseAccountRow) expenseAccounts?: ExpenseAccountRow[];
  @IsOptional() @IsArray() @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => PurchaseTaxRow) purchaseTaxes?: PurchaseTaxRow[];
  @IsOptional() @IsArray() @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => ClinicRow) clinics?: ClinicRow[];
  @IsOptional() @IsArray() @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => TaxRow) taxes?: TaxRow[];
  @IsOptional() @IsArray() @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => IncomeRow) income?: IncomeRow[];
  @IsOptional() @IsArray() @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => PaymentRow) paymentModes?: PaymentRow[];
}

@Controller('api/tenants/:tenantId')
export class MappingController {
  constructor(
    private readonly mappings: MappingService,
    private readonly audit: AuditService,
    private readonly jobs: JobsService,
  ) {}

  @Get('mappings')
  @RequirePermission('config-view')
  get(@Param('tenantId') tenantId: string) {
    return this.mappings.get(tenantId);
  }

  /** Replaces each list that is sent, in one transaction. */
  @Put('mappings')
  @RequirePermission('configure')
  async put(@Param('tenantId') tenantId: string, @Body() dto: MappingsDto, @Req() req: AuthedRequest) {
    const saved = await this.mappings.replace(tenantId, dto);
    await this.audit.record('mappings.updated', { tenantId, actor: actorOf(req), details: dto });
    // Items that failed only because something was not mapped are tried again now, instead of waiting
    // for someone to find them and click Retry. (Any still unmapped simply fail again with the reason.)
    const retried = await this.jobs.retryMany([tenantId], { tenantId, errorClass: 'CONFIGURATION' }, actorOf(req)).catch(() => ({ retried: 0 }));
    // A clinic switched (back) on: send the records skipped while it was excluded.
    for (const c of dto.clinics ?? []) if (c.enabled !== false) await this.jobs.retrySkipped(tenantId, `Clinic "${c.clinicName}" is excluded from sync`).catch(() => 0);
    return { ...saved, retried: retried.retried };
  }

  /** Live dropdown values from Wafeq (no hardcoded IDs). */
  @Get('lookups/wafeq')
  @RequirePermission('config-view')
  wafeq(@Param('tenantId') tenantId: string, @Query('fresh') fresh?: string) {
    return this.mappings.wafeqLookups(tenantId, fresh === '1');
  }

  @Get('lookups/clinicea')
  @RequirePermission('config-view')
  clinicea(@Param('tenantId') tenantId: string) {
    return this.mappings.cliniceaLookups(tenantId);
  }
}
