/**
 * Subsets of the Clinicea v3 DTOs the integration reads.
 * Field names are as published in https://api.clinicea.com/swagger/docs/v3 (DTOPatientBill,
 * DTOPatientBillItems, DTOPatientPayment, DTOBillPay). All fields are optional because the
 * API omits empty values.
 */
export interface CliniceaBillItem {
  ID?: string;
  BillID?: string;
  ItemID?: string;
  ItemName?: string;
  ItemCode?: string;
  ItemCategory?: string;
  ItemType?: string;
  /** Inventory lines: the stock batch the item came from. */
  BatchNo?: string;
  Quantity?: number;
  SellingPrice?: number;
  DiscountAmount?: number;
  TaxID?: string;
  TaxName?: string;
  TaxRate?: number;
  TaxAmount?: number;
  TotalAmount?: number;
  ItemTotal?: number;
}

export interface CliniceaBill {
  ID: string;
  InvoiceNo?: string;
  BillDate?: string;
  BillDueDate?: string;
  BillType?: string;
  BillStatus?: string;
  BillParentID?: string;
  BillParentInvoiceNo?: string;
  /** e.g. "Adjustment for Writing-Off INV/ADS/2026/3" on the adjustment bill of a write-off. */
  AdjustmentReason?: string | null;
  BillForID?: string;
  BillForName?: string;
  BillForFileNo?: string;
  BillForMobileNo?: string;
  BillForEmailID?: string;
  BillToID?: string;
  BillToName?: string;
  BillToType?: string;
  BillTotal?: number;
  BillDue?: number;
  BillPaid?: number;
  BillDiscountAmount?: number;
  BillTaxableAmount?: number;
  BillInsuranceTotalAmount?: number;
  BillPatientTotalAmount?: number;
  BillComments?: string;
  IsBillProforma?: boolean;
  IsDeleted?: boolean;
  DataStatus?: number;
  DataStatusValue?: string;
  OrganisationID?: string;
  OrganisationName?: string;
  ModifiedDatetime?: string;
  CreatedDatetime?: string;
  BillItems?: CliniceaBillItem[];
}

export interface CliniceaBillPay {
  BillingID?: string;
  BillInvoiceNo?: string;
  BillPayDate?: string;
  PaidAmt?: number;
  BillTotal?: number;
}

export interface CliniceaPayment {
  ID: string;
  PaymentDate?: string;
  PaymentMode?: string;
  PaymentPaidAmt?: number;
  PaymentBalAmt?: number;
  PaymentReceiptNo?: string;
  PatientID?: string;
  PatientName?: string;
  PatientFileNo?: string;
  PaymentType?: string;
  PaymentBillID?: string;
  PayByType?: string;
  PayByName?: string;
  PayByID?: string;
  Comments?: string;
  BillPay?: CliniceaBillPay[];
  IsDeleted?: boolean;
  DataStatus?: number;
  OrganisationID?: string;
  ModifiedDatetime?: string;
}

export interface CliniceaClinic {
  ID: string;
  Name?: string;
  OrganisationName?: string;
  HeadOrganisationID?: string;
  IsHeadOrganization?: boolean;
  IsDeleted?: boolean;
}

export interface CliniceaTax {
  ID: string;
  Name?: string;
  TaxPercentage?: string;
  IsDeleted?: boolean;
}

export interface CliniceaPatient {
  ID: string;
  Name?: string;
  FirstName?: string;
  LastName?: string;
  FileNo?: string;
  Mobile?: string;
  Email?: string;
}

export interface CliniceaAddressBook {
  ID: string;
  Name?: string;
  Email?: string;
  Mobile?: string;
  Phone?: string;
  TaxNo?: string;
  TRN?: string;
  [k: string]: unknown;
}

/**
 * DTOIncomeExpenseVoucher, as seen on the live API (2026-12-02):
 * - a manual expense: VoucherType "Expense", Amount negative, PaymentDate set when paid, TaxName set.
 * - stock received from a vendor: an Expense voucher with LinkType "ReceivedStock" (LinkTypeID = the
 *   receive), SuppliedBy = the vendor, PaymentDate "0001-01-01..." until paid, no TaxName.
 * - stock returned to a vendor: VoucherType "Income", LinkType "DebitNote" (LinkTypeID = the return),
 *   SuppliedTo = the vendor, Amount negative.
 */
export interface CliniceaVoucher {
  ID: string;
  InvoiceNo?: string;
  ReferenceNo?: string;
  VoucherType?: string;
  VoucherDate?: string;
  PaymentDate?: string;
  Amount?: number;
  AccountHead?: string;
  PaymentMode?: string;
  TaxName?: string;
  ClinicID?: string;
  SuppliedBy?: string;
  SuppliedByID?: string;
  SuppliedByName?: string;
  SuppliedTo?: string;
  SuppliedToID?: string;
  SuppliedToName?: string;
  LinkType?: string;
  LinkTypeID?: string;
  LinkTypeNo?: string;
  Comments?: string;
  IsDeleted?: boolean;
  DataStatus?: number;
  OrganisationID?: string;
  ModifiedDatetime?: string;
}

/** DTOInventoryStockTransaction: one stock movement. BuyingPrice is per unit, before tax. */
export interface CliniceaStockTransaction {
  ID: string;
  InvoiceNo?: string;
  ReferenceNo?: string;
  TransactionType?: string;
  StockDirection?: string;
  VoucherType?: string;
  Reason?: string;
  VoucherDate?: string;
  ClinicID?: string;
  /** Party types, e.g. "Vendor", "Clinic" (live data, 2026-12-04). */
  SuppliedBy?: string;
  SuppliedByID?: string;
  SuppliedTo?: string;
  SuppliedToID?: string;
  InventoryID?: string;
  InventoryName?: string;
  BatchNo?: string;
  Quantity?: number;
  BuyingPrice?: number;
  OrganisationID?: string;
  OrganisationName?: string;
  DataStatus?: number;
  IsDeleted?: boolean;
  ModifiedDatetime?: string;
}
