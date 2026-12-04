import { Injectable } from '@nestjs/common';
import { SyncError } from '../../common/errors';
import { RedisService } from '../../common/redis.service';
import type { CliniceaBill, CliniceaPayment } from '../../integrations/clinicea.types';
import { billParty } from '../classify';
import { step, SyncContext } from '../sync-context';
import { cleanEmail, cleanPhone } from '../transform';
import { ext, LinkStore } from './links';

/** Wafeq contacts for the people and companies Clinicea bills. */
@Injectable()
export class ContactSync {
  constructor(
    private readonly links: LinkStore,
    private readonly redis: RedisService,
  ) {}

  /** Patient -> one contact per patient (decision D4); corporate / insurer -> its own contact. */
  async ensureContact(ctx: SyncContext, bill: CliniceaBill): Promise<string> {
    const party = billParty(bill);
    if (!party.id) throw new SyncError('VALIDATION', 'NO_BILL_PARTY', `Bill ${bill.InvoiceNo} has no patient or company to bill.`);
    const key = party.kind === 'CORPORATE' ? `corp:${party.id}` : `pat:${party.id}`;
    const existing = await this.links.get(ctx, 'CONTACT', key);
    if (existing) return existing.wafeqId;
    // Several bills for the same new patient can be processed at the same moment by different
    // workers; without the lock each would create its own Wafeq contact.
    return this.redis.withLock(`${ctx.tenantId}:contact:${key}`, () => this.createContactLocked(ctx, bill, party, key));
  }

  /** The contact a payment belongs to: the corporate payer, or else the patient. */
  async paymentContact(ctx: SyncContext, p: CliniceaPayment): Promise<string> {
    const corp = /corp|insur|company/i.test(p.PayByType ?? '');
    const id = corp ? p.PayByID : p.PatientID || p.PayByID;
    if (!id) throw new SyncError('VALIDATION', 'NO_PAYER', `Payment ${p.PaymentReceiptNo} has no payer.`);
    const fakeBill: CliniceaBill = {
      ID: p.ID,
      InvoiceNo: p.PaymentReceiptNo,
      BillToType: corp ? 'Corporate' : 'Patient',
      BillToID: id,
      BillToName: p.PayByName || p.PatientName,
      BillForID: p.PatientID,
      BillForName: p.PatientName,
      BillForFileNo: p.PatientFileNo,
    };
    return this.ensureContact(ctx, fakeBill);
  }

  private async createContactLocked(ctx: SyncContext, bill: CliniceaBill, party: ReturnType<typeof billParty>, key: string): Promise<string> {
    const again = await this.links.get(ctx, 'CONTACT', key);
    if (again) return again.wafeqId;

    const externalId = party.kind === 'CORPORATE' ? ext.corporate(party.id) : ext.patient(party.id);
    let contact = await ctx.wafeq.findContact(externalId);
    if (!contact) {
      let name = party.name;
      let email: string | undefined;
      let phone: string | undefined;
      let code: string | undefined;
      let trn: string | undefined;
      if (party.kind === 'PATIENT') {
        // The bill already carries the patient's details: no extra Clinicea call needed.
        email = cleanEmail(bill.BillForEmailID);
        phone = cleanPhone(bill.BillForMobileNo);
        code = bill.BillForFileNo || undefined;
      } else {
        const ab = await ctx.clinicea.getAddressBook(party.id);
        step(ctx, 'clinicea.getAddressBook', { id: party.id, found: !!ab });
        if (ab) {
          name = (ab.Name as string) || name;
          email = cleanEmail(ab.Email as string);
          phone = cleanPhone((ab.Mobile as string) || (ab.Phone as string));
          const t = (ab.TRN as string) || (ab.TaxNo as string) || (ab.TaxRegistrationNo as string);
          trn = t && /^\d{15}$/.test(String(t).replace(/\s/g, '')) ? String(t).replace(/\s/g, '') : undefined;
        }
      }
      if (!name) throw new SyncError('VALIDATION', 'CONTACT_WITHOUT_NAME', `Bill ${bill.InvoiceNo}: the ${party.kind.toLowerCase()} has no name.`);
      if (!email && !phone) ctx.warnings.push('CONTACT_WITHOUT_EMAIL_OR_PHONE');
      contact = await ctx.wafeq.createContact(
        {
          name,
          email,
          phone,
          code,
          external_id: externalId,
          tax_registration_number: trn,
          is_customer: true,
          party_type: party.kind === 'CORPORATE' ? 'business' : 'individual',
          country: ctx.country,
        },
        this.links.key(ctx, 'create-contact', key),
      );
      step(ctx, 'wafeq.createContact', { id: contact.id, kind: party.kind });
    }
    await this.links.save(ctx, 'CONTACT', key, { id: contact.id, external_id: externalId, status: 'ACTIVE' }, { reference: contact.name });
    return contact.id;
  }
}
