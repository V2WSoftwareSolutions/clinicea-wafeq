import type { CliniceaClient } from '../integrations/clinicea.client';
import type { WafeqClient } from '../integrations/wafeq.client';
import type { PurchaseMappings } from './purchases';
import type { MappingSet } from './transform';

export interface Step {
  at: string;
  action: string;
  detail?: unknown;
}

export interface SyncContext {
  tenantId: string;
  timezone: string;
  currency: string;
  /** ISO 3166-1 alpha-2, e.g. "AE". Decides the Wafeq contact country and whether UAE place of supply applies. */
  country: string;
  settings: {
    syncStartDate: Date | null;
    finalizeInvoices: boolean;
    reissueOnEdit: boolean;
    toleranceFils: number;
    syncPurchases: boolean;
    /** Bad-debt account for write-offs; null = credit the income account. */
    writeOffAccountId: string | null;
    /** Set when inventory valuation is on: stock bills and supplier returns are booked to it. */
    inventoryAccountId: string | null;
  };
  mappings: MappingSet;
  /** Purchase side (expense vouchers, supplier bills, debit notes). */
  purchases: PurchaseMappings;
  clinicea: CliniceaClient;
  wafeq: WafeqClient;
  steps: Step[];
  warnings: string[];
  /** Job-provided hints, e.g. { billIds: [...], payload: {...} } */
  hints: Record<string, unknown>;
}

export function step(ctx: SyncContext, action: string, detail?: unknown) {
  ctx.steps.push({ at: new Date().toISOString(), action, detail });
}

export type Outcome = { status: 'SUCCEEDED' | 'SKIPPED'; summary: string; reference?: string; wafeqRef?: string };
