import { useMyClinics } from '../lib/auth';
import { useEffect, useState } from 'react';
import { Alert, Badge, Button, Card, Drawer, Empty, Field, Input, PageHeader, Select } from '../components/ui';
import { useI18n, useT, type TFn } from '../i18n';
import { api, fmtMoney } from '../lib/api';
import { useAction, useApi } from '../lib/hooks';

interface Row {
  id: string;
  clinicId: string;
  clinicName: string;
  date: string;
  cliniceaBills: string;
  cliniceaReturns: string;
  cliniceaPayments: string;
  cliniceaVat: string;
  wafeqInvoices: string;
  wafeqCreditNotes: string;
  wafeqPayments: string;
  wafeqVat: string;
  cliniceaPurchases: string;
  cliniceaPurchaseReturns: string;
  cliniceaSupplierPayments: string;
  wafeqPurchases: string;
  wafeqDebitNotes: string;
  wafeqSupplierPayments: string;
  wafeqInputVat: string;
  closingBills: string | null;
  closingPayments: string | null;
  closingRefunds: string | null;
  difference: string;
  status: 'MATCHED' | 'MISMATCH' | 'CLOSING_MISMATCH' | 'PENDING';
  details: { differences?: Record<string, string>; closingIssues?: string[] } | null;
}

const iso = (d: Date) => d.toISOString().slice(0, 10);
const net = (a: string, b: string) => Number(a) - Number(b);
const hasPurchases = (r: Row) => [r.cliniceaPurchases, r.cliniceaPurchaseReturns, r.cliniceaSupplierPayments, r.wafeqPurchases, r.wafeqDebitNotes, r.wafeqSupplierPayments].some((v) => Number(v));

/** Translated label for a server code at "reconciliation.<group>.<code>"; unknown codes fall back to lower case. */
const codeLabel = (t: TFn, group: string, code: string) => {
  const key = `reconciliation.${group}.${code}`;
  const s = t(key);
  return s !== key ? s : code.toLowerCase().replace(/_/g, ' ');
};

export function ReconciliationPage() {
  const t = useT('reconciliation');
  const { data: allTenants } = useApi<{ id: string; name: string; currency?: string }[]>('/api/tenants');
  const tenants = useMyClinics(allTenants);
  const [tenantId, setTenantId] = useState('');
  const [from, setFrom] = useState(iso(new Date(Date.now() - 13 * 86400_000)));
  const [to, setTo] = useState(iso(new Date()));
  const [runDate, setRunDate] = useState(iso(new Date(Date.now() - 86400_000)));
  const [open, setOpen] = useState<Row | null>(null);
  useEffect(() => {
    if (!tenantId && tenants?.length) setTenantId(tenants[0].id);
  }, [tenants, tenantId]);
  const cur = allTenants?.find((tn) => tn.id === tenantId)?.currency ?? 'AED';
  const { data, error, reload } = useApi<Row[]>(tenantId ? `/api/tenants/${tenantId}/reconciliation?from=${from}&to=${to}` : null);
  const act = useAction();

  return (
    <div className="stack">
      <PageHeader title={t('title')} subtitle={t('subtitle')} />
      <Alert tone="info">{t('intro')}</Alert>
      {error && <Alert tone="bad">{error}</Alert>}
      {act.error && <Alert tone="bad">{act.error}</Alert>}
      <Card pad={false}>
        <div className="filters">
          <Field label={t('filterClinic')}>
            <Select value={tenantId} options={(tenants ?? []).map((tn) => ({ value: tn.id, label: tn.name }))} onChange={(e) => setTenantId(e.target.value)} />
          </Field>
          <Field label={t('filterFrom')}>
            <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </Field>
          <Field label={t('filterTo')}>
            <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </Field>
          <span className="spacer" />
          <Field label={t('runForDay')}>
            <div className="row gap-sm">
              <Input type="date" value={runDate} onChange={(e) => setRunDate(e.target.value)} />
              <Button variant="primary" disabled={!tenantId || act.busy} onClick={() => act.run(async () => (await api(`/api/tenants/${tenantId}/reconciliation/${runDate}/run`, { method: 'POST' }), reload()))}>
                {act.busy ? t('running') : t('run')}
              </Button>
            </div>
          </Field>
        </div>
        {!tenantId ? (
          <Empty title={t('noClinic')} />
        ) : !data ? (
          <div className="card-body muted">{t('common.loading')}</div>
        ) : !data.length ? (
          <Empty title={t('noData')}>{t('noDataHelp')}</Empty>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>{t('colDate')}</th>
                  <th>{t('colClinic')}</th>
                  <th className="num">{t('colBills')}</th>
                  <th className="num">{t('colInvoices')}</th>
                  <th className="num">{t('colReturns')}</th>
                  <th className="num">{t('colPayments')}</th>
                  <th className="num">{t('colVat')}</th>
                  <th className="num">{t('colPurchases')}</th>
                  <th className="num">{t('colDifference')}</th>
                  <th>{t('colStatus')}</th>
                </tr>
              </thead>
              <tbody>
                {data.map((r) => (
                  <tr key={r.id} className="clickable" tabIndex={0} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), (() => setOpen(r))())} onClick={() => setOpen(r)}>
                    <td className="nowrap">
                      <bdi dir="ltr">{r.date.slice(0, 10)}</bdi>
                    </td>
                    <td>
                      <div className="ellipsis" title={r.clinicName}>{r.clinicName}</div>
                    </td>
                    <td className="num">{fmtMoney(r.cliniceaBills, cur)}</td>
                    <td className="num">{fmtMoney(r.wafeqInvoices, cur)}</td>
                    <td className="num">
                      {fmtMoney(r.cliniceaReturns, '')} / {fmtMoney(r.wafeqCreditNotes, '')}
                    </td>
                    <td className="num">
                      {fmtMoney(r.cliniceaPayments, '')} / {fmtMoney(r.wafeqPayments, '')}
                    </td>
                    <td className="num">
                      {fmtMoney(r.cliniceaVat, '')} / {fmtMoney(r.wafeqVat, '')}
                    </td>
                    <td className="num">
                      {hasPurchases(r) ? (
                        <>
                          {fmtMoney(net(r.cliniceaPurchases, r.cliniceaPurchaseReturns), '')} / {fmtMoney(net(r.wafeqPurchases, r.wafeqDebitNotes), '')}
                        </>
                      ) : (
                        <span className="muted">-</span>
                      )}
                    </td>
                    <td className="num" style={{ color: Number(r.difference) ? 'var(--bad)' : undefined }}>
                      {fmtMoney(r.difference, cur)}
                    </td>
                    <td>
                      <Badge status={r.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {open && <DayDrawer row={open} tenantId={tenantId} cur={cur} onClose={() => setOpen(null)} onSaved={() => (reload(), setOpen(null))} />}
    </div>
  );
}

function DayDrawer({ row, tenantId, cur, onClose, onSaved }: { row: Row; tenantId: string; cur: string; onClose: () => void; onSaved: () => void }) {
  const t = useT('reconciliation');
  const { lang } = useI18n();
  const date = row.date.slice(0, 10);
  const { data } = useApi<{ kind: string; type: string; reference: string | null; total: number; wafeqRef: string | null; wafeqAmount: number | null; wafeqStatus: string | null; drift: string | null; jobStatus: string | null }[]>(`/api/tenants/${tenantId}/reconciliation/${date}/${row.clinicId}`);
  const [c, setC] = useState({ bills: row.closingBills ?? '', payments: row.closingPayments ?? '', refunds: row.closingRefunds ?? '' });
  const act = useAction();
  const num = (v: string) => (v === '' ? null : Number(v));
  const listSep = lang === 'ar' ? '، ' : ', ';
  return (
    <Drawer
      open
      onClose={onClose}
      title={
        <>
          {row.clinicName} · <bdi dir="ltr">{date}</bdi>
        </>
      }
    >
      <div className="stack">
        <Badge status={row.status} />
        {row.details?.differences && (
          <dl className="kv">
            {Object.entries(row.details.differences).map(([k, v]) => (
              <div key={k} style={{ display: 'contents' }}>
                <dt>{codeLabel(t, 'diff', k)}</dt>
                <dd style={{ color: Number(v) ? 'var(--bad)' : undefined }}>{fmtMoney(v, cur)}</dd>
              </div>
            ))}
          </dl>
        )}
        {hasPurchases(row) && (
          <Card title={t('purchasesTitle')} pad={false}>
            <table className="table">
              <thead>
                <tr>
                  <th />
                  <th className="num">Clinicea</th>
                  <th className="num">Wafeq</th>
                </tr>
              </thead>
              <tbody>
                {(
                  [
                    ['purchasesLine', row.cliniceaPurchases, row.wafeqPurchases],
                    ['purchaseReturnsLine', row.cliniceaPurchaseReturns, row.wafeqDebitNotes],
                    ['supplierPaymentsLine', row.cliniceaSupplierPayments, row.wafeqSupplierPayments],
                  ] as const
                ).map(([k, a, b]) => (
                  <tr key={k}>
                    <td>{t(k)}</td>
                    <td className="num">{fmtMoney(a, '')}</td>
                    <td className="num" style={{ color: Number(a) !== Number(b) ? 'var(--bad)' : undefined }}>
                      {fmtMoney(b, '')}
                    </td>
                  </tr>
                ))}
                <tr>
                  <td>{t('inputVatLine')}</td>
                  <td className="num muted">-</td>
                  <td className="num">{fmtMoney(row.wafeqInputVat, '')}</td>
                </tr>
                <tr>
                  <td>
                    <b>{t('netVatLine')}</b>
                  </td>
                  <td className="num muted">-</td>
                  <td className="num">
                    <b>{fmtMoney(net(row.wafeqVat, row.wafeqInputVat), '')}</b>
                  </td>
                </tr>
              </tbody>
            </table>
            <div className="card-body muted small">{t('inputVatNote')}</div>
          </Card>
        )}
        <Card title={t('closingTitle')}>
          <div className="stack">
            {act.error && <Alert tone="bad">{act.error}</Alert>}
            {row.details?.closingIssues?.length ? (
              <Alert tone="warn">{t('closingIssues', { items: row.details.closingIssues.map((i) => codeLabel(t, 'closingItem', i)).join(listSep) })}</Alert>
            ) : null}
            <div className="grid grid-3">
              <Field label={t('billsTotal')}>
                <Input type="number" step="0.01" value={c.bills} onChange={(e) => setC({ ...c, bills: e.target.value })} />
              </Field>
              <Field label={t('paymentsTotal')}>
                <Input type="number" step="0.01" value={c.payments} onChange={(e) => setC({ ...c, payments: e.target.value })} />
              </Field>
              <Field label={t('refundsTotal')}>
                <Input type="number" step="0.01" value={c.refunds} onChange={(e) => setC({ ...c, refunds: e.target.value })} />
              </Field>
            </div>
            <div>
              <Button variant="primary" disabled={act.busy} onClick={() => act.run(async () => (await api(`/api/tenants/${tenantId}/reconciliation/${date}/${row.clinicId}/closing`, { method: 'PUT', body: { bills: num(String(c.bills)), payments: num(String(c.payments)), refunds: num(String(c.refunds)) } }), onSaved()))}>
                {t('saveRecheck')}
              </Button>
            </div>
          </div>
        </Card>
        <Card title={t('recordsTitle')} pad={false}>
          {!data ? (
            <div className="card-body muted">{t('common.loading')}</div>
          ) : !data.length ? (
            <Empty title={t('noRecords')} />
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>{t('colClinicea')}</th>
                  <th className="num">{t('colAmount')}</th>
                  <th>{t('colWafeq')}</th>
                  <th>{t('colSync')}</th>
                </tr>
              </thead>
              <tbody>
                {data.map((d, i) => (
                  <tr key={i}>
                    <td>
                      {d.reference && <bdi dir="ltr">{d.reference}</bdi>}
                      <div className="cell-sub">
                        {codeLabel(t, 'kind', d.kind)} · {codeLabel(t, 'docType', d.type)}
                      </div>
                    </td>
                    <td className="num">{fmtMoney(d.total, '')}</td>
                    <td>
                      {d.wafeqRef ? <bdi dir="ltr">{d.wafeqRef}</bdi> : <span className="muted">{t('notInWafeq')}</span>}
                      {d.drift && <div className="cell-sub" style={{ color: 'var(--warn)' }} dir="auto">{d.drift}</div>}
                    </td>
                    <td>{d.jobStatus && <Badge status={d.jobStatus} />}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      </div>
    </Drawer>
  );
}
