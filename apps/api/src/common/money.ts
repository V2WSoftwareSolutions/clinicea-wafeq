/**
 * Money is handled in integer fils (1/100 AED) to avoid floating point drift.
 * Wafeq rounds tax per line, half up, to 2 decimals (developer.wafeq.com/reference/calculations-and-rounding).
 */
export type Decimalish = number | string | { toString(): string } | null | undefined;

export function toFils(v: Decimalish): number {
  if (v === null || v === undefined || v === '') return 0;
  const n = typeof v === 'number' ? v : Number(v.toString());
  if (!Number.isFinite(n)) throw new Error(`Not a number: ${String(v)}`);
  // Round half away from zero at the third decimal to undo binary float noise (e.g. 1.005).
  return Math.round((n + Math.sign(n) * 1e-9) * 100);
}

export function fromFils(f: number): number {
  return Math.round(f) / 100;
}

export function toAmount(v: Decimalish): number {
  return fromFils(toFils(v));
}

export function sumFils(values: Decimalish[]): number {
  return values.reduce<number>((acc, v) => acc + toFils(v), 0);
}

/** Wafeq's per-line tax on a tax-inclusive amount: gross - gross / (1 + rate), half-up to 2 dp. */
export function inclusiveTaxFils(grossFils: number, ratePercent: number): number {
  if (!ratePercent) return 0;
  const tax = grossFils - grossFils / (1 + ratePercent / 100);
  return Math.round(tax + 1e-9);
}

export function fmt(f: number): string {
  return fromFils(f).toFixed(2);
}
