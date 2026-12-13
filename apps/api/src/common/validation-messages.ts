import { BadRequestException, type ValidationError } from '@nestjs/common';

/**
 * Form errors in plain words, one sentence per field, instead of class-validator's own text
 * ("email must be an email", "property x should not exist").
 */
const FIELD: Record<string, string> = {
  email: 'Enter a valid email address.',
  password: 'The password needs at least 10 characters.',
  next: 'The new password needs at least 10 characters.',
  current: 'Enter your current password.',
  name: 'Enter a name of at least 2 characters.',
  role: 'Choose a role.',
  apiKey: 'Paste the full API key.',
  organizationId: 'Choose a Wafeq organisation.',
  trn: 'The TRN must be exactly 15 digits.',
  contactEmail: 'Enter a valid contact email address.',
  country: 'Choose a country from the list.',
  currency: 'Choose a currency from the list.',
  timezone: 'Choose a timezone from the list.',
  status: 'Choose a status.',
  ref: 'Enter an invoice number.',
  syncStartDate: 'Choose a valid sync start date.',
  pollIntervalMinutes: 'The check interval must be between 15 and 1440 minutes.',
  totalsTolerance: 'The totals tolerance must be between 0 and 1.',
};

function flatten(errors: ValidationError[], out: { field: string; unknown: boolean }[] = []) {
  for (const e of errors) {
    if (e.constraints) out.push({ field: e.property, unknown: 'whitelistValidation' in e.constraints });
    if (e.children?.length) flatten(e.children, out);
  }
  return out;
}

export function friendlyValidationError(errors: ValidationError[]) {
  // Unknown fields last: the field-specific sentences are the ones a person can act on.
  const items = flatten(errors).sort((a, b) => Number(a.unknown) - Number(b.unknown));
  const messages = [
    ...new Set(
      items.map((i) =>
        i.unknown ? 'The form sent something unexpected. Refresh the page and try again.' : (FIELD[i.field] ?? 'Some details are missing or not valid. Check the form and try again.'),
      ),
    ),
  ];
  return new BadRequestException(messages.join(' ') || 'Check the form and try again.');
}
