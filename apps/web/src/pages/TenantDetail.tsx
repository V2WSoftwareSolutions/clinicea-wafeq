import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { Alert, Badge, Button, Card, Empty, Field, Input, PageHeader, Select, Tabs, Toggle, CopyButton } from '../components/ui';
import { useT, type TFn } from '../i18n';
import { api, fmtDate, fmtMoney, timeAgo } from '../lib/api';
import { hasUnsaved, okToLeave, useUnsaved } from '../lib/unsaved';
import { useAuth } from '../lib/auth';
import { useAction, useApi } from '../lib/hooks';

interface Conn {
  clinicea: { status: string; apiKeyLast4: string | null; lastTestedAt: string | null; lastError: string | null; webhookConfigured: boolean; webhookTokenSetAt: string | null };
  wafeq: { status: string; apiKeyLast4: string | null; organizationId: string | null; organizationName: string | null; hasVatTrn: boolean | null; lastTestedAt: string | null; lastError: string | null };
}
interface Tenant {
  id: string;
  name: string;
  legalName: string | null;
  trn: string | null;
  contactEmail: string | null;
  status: string;
  timezone: string;
  currency: string;
  country: string;
  settings: Settings | null;
  connections: Conn;
  /** Whether the clinic has a Clinic Admin (a Super Admin may add one only when it has none). */
  hasClinicAdmin?: boolean;
}
interface Settings {
  syncEnabled: boolean;
  syncStartDate: string | null;
  finalizeInvoices: boolean;
  reissueOnEdit: boolean;
  totalsTolerance: string | number;
  pollIntervalMinutes: number;
  syncPurchases?: boolean;
  writeOffAccountId?: string | null;
  syncInventory?: boolean;
  inventoryAccountId?: string | null;
  cogsAccountId?: string | null;
  stockAdjustmentAccountId?: string | null;
}
interface Readiness {
  ready: boolean;
  items: { key: string; label: string; ok: boolean }[];
}
type TestResult = { ok: boolean; error?: string; warning?: string };

const NS = 'tenantDetail';

/** Renders a translated sentence with a menu path (kept in Latin, left-to-right) in place of "{path}". */
function withPath(s: string, path: string): ReactNode {
  const [before, after = ''] = s.split('{path}');
  return (
    <>
      {before}
      <bdi dir="ltr">{path}</bdi>
      {after}
    </>
  );
}

/** Readiness labels come from the API in English; show ours when we know the key. */
function readinessLabel(t: TFn, key: string, fallback: string) {
  const k = `readiness${key.charAt(0).toUpperCase()}${key.slice(1)}`;
  const s = t(k);
  return s === `${NS}.${k}` ? fallback : s;
}

const TAB_IDS = ['setup', 'mappings', 'settings', 'users', 'tools'];
const TAB_LABEL: Record<string, string> = { setup: 'tabConnections', mappings: 'tabMappings', settings: 'tabSettings', users: 'tabUsers', tools: 'tabTools' };
/** Where each readiness item is fixed. "vat" is set in Wafeq itself. */
const READINESS_TAB: Record<string, string> = {
  clinicea: 'setup',
  webhook: 'setup',
  wafeq: 'setup',
  clinics: 'mappings',
  taxes: 'mappings',
  income: 'mappings',
  payments: 'mappings',
  expenseDefault: 'mappings',
  purchaseTaxDefault: 'mappings',
  start: 'settings',
  inventoryAccount: 'settings',
  cogsAccount: 'settings',
  inventoryPurchases: 'settings',
};

/** Members see a clinic's data; a Super Admin who is not a member sees and edits only its configuration. */
function useSeesData(tenantId: string) {
  const { me } = useAuth();
  return !!me?.memberships.some((m) => m.tenantId === tenantId);
}

export function TenantDetailPage() {
  const t = useT(NS);
  const { tenantId = '' } = useParams();
  const { canConfigure, me } = useAuth();
  const { data: tenant, reload, error } = useApi<Tenant>(`/api/tenants/${tenantId}`);
  const { data: ready, reload: reloadReady } = useApi<Readiness>(`/api/tenants/${tenantId}/readiness`);
  const [params, setParams] = useSearchParams();
  const seesData = useSeesData(tenantId);
  // Tools act on the clinic's bills (poll, re-sync) and lead to the Sync monitor: members only.
  const tabIds = seesData ? TAB_IDS : TAB_IDS.filter((x) => x !== 'tools');
  const tab = tabIds.includes(params.get('tab') ?? '') ? (params.get('tab') as string) : 'setup';
  const setTab = (id: string) => okToLeave(t('unsavedConfirm')) && setParams((p) => (p.set('tab', id), p), { replace: true });
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (hasUnsaved()) e.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);
  const editable = canConfigure(tenantId);
  const clinicAdmin = !!me?.memberships.some((m) => m.tenantId === tenantId && m.role === 'TENANT_ADMIN');
  const refresh = () => {
    reload();
    reloadReady();
  };
  if (error && !tenant) return <Alert tone="bad">{error}</Alert>;
  if (!tenant) return <div className="muted">{t('common.loading')}</div>;
  return (
    <div>
      <PageHeader
        title={tenant.name}
        subtitle={
          <span className="row gap-sm wrap">
            <Badge status={tenant.status} /> {tenant.settings?.syncEnabled ? t('syncOn') : t('syncOff')} · <span dir="ltr">{tenant.currency}</span> · <span dir="ltr">{tenant.timezone}</span>
          </span>
        }
        actions={seesData ? <Link to={`/monitor?tenantId=${tenant.id}`}>{t('openMonitor')}</Link> : undefined}
      />
      <Tabs
        active={tab}
        onChange={setTab}
        tabs={[
          { id: 'setup', label: t('tabConnections') },
          { id: 'mappings', label: t('tabMappings') },
          { id: 'settings', label: t('tabSettings') },
          { id: 'users', label: t('tabUsers') },
          ...(seesData ? [{ id: 'tools', label: t('tabTools') }] : []),
        ]}
      />
      {tab === 'setup' && <Setup tenant={tenant} ready={ready} editable={editable} onChange={refresh} onGo={setTab} />}
      {tab === 'mappings' && <Mappings onGo={setTab} tenantId={tenant.id} editable={editable} syncPurchases={!!tenant.settings?.syncPurchases} uae={(tenant.country ?? 'AE') === 'AE'} onSaved={refresh} />}
      {tab === 'settings' && <SettingsTab tenant={tenant} ready={ready} editable={editable} superAdmin={!!me?.isSuperAdmin} onSaved={refresh} />}
      {tab === 'users' &&
        (seesData ? (
          <Users tenantId={tenant.id} manage={clinicAdmin} myId={me?.id} />
        ) : tenant.hasClinicAdmin ? (
          <Alert tone="info">{t('usersSaHasAdmin')}</Alert>
        ) : (
          editable && <AddClinicAdmin tenantId={tenant.id} onAdded={reload} />
        ))}
      {tab === 'tools' && <Tools tenantId={tenant.id} />}
    </div>
  );
}

// ---------------------------------------------------------------- readiness

function ReadinessCard({ ready, onGo }: { ready: Readiness; onGo: (tab: string) => void }) {
  const t = useT(NS);
  const [open, setOpen] = useState(false);
  const done = ready.items.filter((i) => i.ok).length;
  const total = ready.items.length;
  const firstTodo = ready.items.find((i) => !i.ok)?.key;
  const list = (
    <ul className="checklist">
      {ready.items.map((i) => {
        const to = READINESS_TAB[i.key];
        return (
          <li key={i.key} className={i.ok ? '' : `todo ${i.key === firstTodo ? 'next' : ''}`}>
            <span className={`dot ${i.ok ? 'dot-ok' : 'dot-no'}`}>{i.ok ? '✓' : '·'}</span>
            <span className={i.ok ? '' : i.key === firstTodo ? '' : 'muted'}>{readinessLabel(t, i.key, i.label)}</span>
            {!i.ok &&
              (to ? (
                <button type="button" className="link-btn fix" onClick={() => onGo(to)}>
                  {t('readinessGo', { tab: t(TAB_LABEL[to]) })} →
                </button>
              ) : (
                <span className="fix muted small">{t('readinessInWafeq')}</span>
              ))}
          </li>
        );
      })}
    </ul>
  );
  return (
    <Card title={t('readinessTitle')} actions={ready.ready ? <Badge status="ACTIVE" label={t('readinessReady')} /> : <Badge status="PAUSED" label={t('readinessIncomplete')} />}>
      {ready.ready ? (
        <div className="stack">
          <div className="row gap wrap">
            <span>{t('readinessAllDone', { total })}</span>
            <button type="button" className="link-btn" onClick={() => setOpen(!open)} aria-expanded={open}>
              {open ? t('readinessHide') : t('readinessShow')}
            </button>
          </div>
          {open && list}
        </div>
      ) : (
        <div className="stack">
          <div className="stack" style={{ gap: 6 }}>
            <span className="small muted">{t('readinessProgress', { done, total })}</span>
            <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done}>
              <span style={{ width: `${Math.round((done / Math.max(1, total)) * 100)}%` }} />
            </div>
          </div>
          {list}
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- connections

function Setup({ tenant, ready, editable, onChange, onGo }: { tenant: Tenant; ready: Readiness | null; editable: boolean; onChange: () => void; onGo: (tab: string) => void }) {
  const t = useT(NS);
  const c = tenant.connections;
  const [cKey, setCKey] = useState('');
  const [wKey, setWKey] = useState('');
  const [hook, setHook] = useState<{ webhookUrl: string; perEvent: { module: string; operation: string; url: string }[] } | null>(null);
  const [orgs, setOrgs] = useState<{ id: string; name?: string }[]>([]);
  const [msg, setMsg] = useState<{ tone: 'good' | 'bad'; text: string; warning?: string } | null>(null);
  const act = useAction();

  const [autoMapped, setAutoMapped] = useState<string[]>([]);
  const result = (r: TestResult & { autoMapped?: string[] }, what: string) => {
    setMsg(r.ok ? { tone: 'good', text: t('connConnected', { what }), warning: r.warning } : { tone: 'bad', text: t('connFailed', { what, error: r.error ?? '' }), warning: r.warning });
    if (r.autoMapped?.length) setAutoMapped(r.autoMapped);
  };

  const keyLast4 = (last4: string | null) =>
    last4 ? (
      <code dir="ltr">•••• {last4}</code>
    ) : (
      t('connNotSet')
    );

  return (
    <div className="stack">
      {ready && <ReadinessCard ready={ready} onGo={onGo} />}
      {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
      {msg?.warning && <Alert tone="warn">{msg.warning}</Alert>}
      {autoMapped.length > 0 && (
        <Alert tone="good">
          <b>{t('autoMappedTitle')}</b>
          <ul style={{ margin: '6px 0' }}>
            {autoMapped.map((x) => (
              <li key={x}>
                <bdi dir="auto">{x}</bdi>
              </li>
            ))}
          </ul>
          {t('autoMappedRest')}{' '}
          <button type="button" className="link-btn" onClick={() => onGo('mappings')}>
            {t('readinessGo', { tab: t('tabMappings') })} →
          </button>
        </Alert>
      )}
      {act.error && <Alert tone="bad">{act.error}</Alert>}
      <div className="grid grid-2">
        <Card title="Clinicea" actions={<Badge status={c.clinicea.status} />}>
          <div className="stack">
            <dl className="kv">
              <dt>{t('connApiKey')}</dt>
              <dd>{keyLast4(c.clinicea.apiKeyLast4)}</dd>
              <dt>{t('connLastTested')}</dt>
              <dd>{fmtDate(c.clinicea.lastTestedAt)}</dd>
              {c.clinicea.lastError && (
                <>
                  <dt>{t('connLastError')}</dt>
                  <dd className="small" style={{ color: 'var(--bad)' }}>
                    {c.clinicea.lastError}
                  </dd>
                </>
              )}
            </dl>
            {editable && (
              <>
                <Field label={c.clinicea.apiKeyLast4 ? t('connReplaceApiKey') : t('connApiKey')} hint={withPath(t('connCliniceaKeyHint'), 'Clinicea › Tools › Organization › Integrations › Clinicea API')}>
                  <Input type="password" dir="ltr" autoComplete="off" value={cKey} onChange={(e) => setCKey(e.target.value)} placeholder={t('connPasteKey')} />
                </Field>
                <div className="row gap">
                  <Button
                    variant="primary"
                    disabled={act.busy || cKey.length < 8}
                    onClick={() =>
                      act.run(async () => {
                        result(await api<TestResult>(`/api/tenants/${tenant.id}/connections/clinicea`, { method: 'PUT', body: { apiKey: cKey } }), 'Clinicea');
                        setCKey('');
                        onChange();
                      })
                    }
                  >
                    {t('connSaveAndTest')}
                  </Button>
                  {c.clinicea.apiKeyLast4 && (
                    <Button disabled={act.busy} onClick={() => act.run(async () => (result(await api<TestResult>(`/api/tenants/${tenant.id}/connections/clinicea/test`, { method: 'POST' }), 'Clinicea'), onChange()))}>
                      {t('connTest')}
                    </Button>
                  )}
                </div>
              </>
            )}
          </div>
        </Card>

        <Card title="Wafeq" actions={<Badge status={c.wafeq.status} />}>
          <div className="stack">
            <dl className="kv">
              <dt>{t('connApiKey')}</dt>
              <dd>{keyLast4(c.wafeq.apiKeyLast4)}</dd>
              <dt>{t('connOrganisation')}</dt>
              <dd>{c.wafeq.organizationName ?? '—'}</dd>
              <dt>{t('connVatTrn')}</dt>
              <dd>{c.wafeq.hasVatTrn === null ? '—' : c.wafeq.hasVatTrn ? t('common.yes') : <span style={{ color: 'var(--bad)' }}>{t('connVatTrnMissing')}</span>}</dd>
              <dt>{t('connLastTested')}</dt>
              <dd>{fmtDate(c.wafeq.lastTestedAt)}</dd>
              {c.wafeq.lastError && (
                <>
                  <dt>{t('connLastError')}</dt>
                  <dd className="small" style={{ color: 'var(--bad)' }}>
                    {c.wafeq.lastError}
                  </dd>
                </>
              )}
            </dl>
            {editable && (
              <>
                <Field label={c.wafeq.apiKeyLast4 ? t('connReplaceApiKey') : t('connApiKey')} hint={withPath(t('connWafeqKeyHint'), 'Wafeq › Settings › Developer settings › API keys')}>
                  <Input type="password" dir="ltr" autoComplete="off" value={wKey} onChange={(e) => setWKey(e.target.value)} placeholder={t('connPasteKey')} />
                </Field>
                <div className="row gap">
                  <Button
                    variant="primary"
                    disabled={act.busy || wKey.length < 8}
                    onClick={() =>
                      act.run(async () => {
                        const r = await api<TestResult & { organizations?: { id: string; name?: string }[] }>(`/api/tenants/${tenant.id}/connections/wafeq`, { method: 'PUT', body: { apiKey: wKey } });
                        result(r, 'Wafeq');
                        setOrgs(r.organizations ?? []);
                        setWKey('');
                        onChange();
                      })
                    }
                  >
                    {t('connSaveAndTest')}
                  </Button>
                  {c.wafeq.apiKeyLast4 && (
                    <Button disabled={act.busy} onClick={() => act.run(async () => {
                      const r = await api<TestResult & { organizations?: { id: string; name?: string }[] }>(`/api/tenants/${tenant.id}/connections/wafeq/test`, { method: 'POST' });
                      result(r, 'Wafeq');
                      setOrgs(r.organizations ?? []);
                      onChange();
                    })}>
                      {t('connTest')}
                    </Button>
                  )}
                </div>
                {orgs.length > 1 && (
                  <Field label={t('connOrganisation')} hint={t('connOrganisationHint')}>
                    <Select
                      value={c.wafeq.organizationId ?? ''}
                      placeholder={t('choose')}
                      options={orgs.map((o) => ({ value: o.id, label: o.name ?? o.id }))}
                      onChange={(e) => act.run(async () => (await api(`/api/tenants/${tenant.id}/connections/wafeq/organization`, { method: 'POST', body: { organizationId: e.target.value } }), onChange()))}
                    />
                  </Field>
                )}
              </>
            )}
          </div>
        </Card>
      </div>

      <Card title={t('hookTitle')} actions={c.clinicea.webhookConfigured ? <span className="muted small">{t('hookCreated', { ago: timeAgo(c.clinicea.webhookTokenSetAt) })}</span> : <Badge status="NOT_CONFIGURED" />}>
        <div className="stack">
          <p className="muted" style={{ margin: 0 }}>
            {withPath(t('hookIntro'), 'Tools › Organization › Integrations › Webhooks › + Add New')}
          </p>
          {editable && (
            <div>
              <Button
                variant={c.clinicea.webhookConfigured ? 'secondary' : 'primary'}
                disabled={act.busy}
                onClick={() => {
                  if (c.clinicea.webhookConfigured && !confirm(t('hookConfirmRegenerate'))) return;
                  act.run(async () => {
                    setHook(await api(`/api/tenants/${tenant.id}/connections/clinicea/webhook-token`, { method: 'POST' }));
                    onChange();
                  });
                }}
              >
                {c.clinicea.webhookConfigured ? t('hookRegenerate') : t('hookGenerate')}
              </Button>
            </div>
          )}
          {hook && (
            <>
              <Alert tone="warn">{t('hookCopyNow')}</Alert>
              <table className="table">
                <thead>
                  <tr>
                    <th>{t('hookModule')}</th>
                    <th>{t('hookOperation')}</th>
                    <th>{t('hookUrl')}</th>
                  </tr>
                </thead>
                <tbody>
                  {hook.perEvent.map((e) => (
                    <tr key={e.url}>
                      <td dir="ltr">{e.module}</td>
                      <td dir="ltr">{e.operation}</td>
                      <td>
                        <div className="copy">
                          <Input readOnly dir="ltr" value={e.url} onFocus={(ev) => ev.target.select()} aria-label={t('hookUrl')} />
                          <CopyButton text={e.url} />
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </div>
      </Card>
    </div>
  );
}

// ---------------------------------------------------------------- mappings

interface Mappings {
  clinics: { cliniceaClinicId: string; clinicName: string; wafeqCostCenterId: string | null; wafeqBranchId: string | null; placeOfSupply: string | null; enabled: boolean }[];
  taxes: { cliniceaTaxId: string; cliniceaName: string; ratePercent: number; wafeqTaxRateId: string }[];
  income: { itemType: string; itemCategory: string; wafeqAccountId: string }[];
  paymentModes: { paymentMode: string; wafeqAccountId: string }[];
  /** accountHead "*" is the default row. */
  expenseAccounts: { accountHead: string; wafeqAccountId: string }[];
  /** cliniceaTaxKey "*" is the default row; others look like "name:VAT - 5%". */
  purchaseTaxes: { cliniceaTaxKey: string; ratePercent: number; wafeqTaxRateId: string }[];
}
type Opt = { id: string; label: string; rate?: number };
/** Wafeq PlaceOfSupplyEnum: required on UAE VAT invoices. Labels are "emirate<CODE>" keys. */
const EMIRATES = ['ABU_DHABI', 'AJMAN', 'DUBAI', 'FUJAIRAH', 'RAS_AL_KHAIMAH', 'SHARJAH', 'UMM_AL_QUWAIN', 'OUTSIDE_UAE'];
interface WLook {
  incomeAccounts: Opt[];
  paymentAccounts: Opt[];
  taxRates: Opt[];
  costCenters: Opt[];
  branches: Opt[];
  expenseAccounts?: (Opt & { group: 'EXPENSE' | 'ASSET' })[];
  purchaseTaxRates?: Opt[];
}
/** Wafeq account groups offered for expense heads, in display order, with their label keys. */
const EXPENSE_GROUPS = [
  ['EXPENSE', 'mapExpenseGroupExpense'],
  ['ASSET', 'mapExpenseGroupAsset'],
] as const;
interface CLook {
  clinics: { id: string; name: string }[];
  taxes: { id: string; name: string; rate: number }[];
  paymentModes: string[];
  expenseHeads?: string[];
  purchaseTaxes?: { key: string; name: string; rate: number }[];
}

/** `uae`: place of supply (emirate) is a UAE VAT field, shown and sent only for UAE clinics. */
function Mappings({ tenantId, editable, syncPurchases, uae, onSaved, onGo }: { tenantId: string; editable: boolean; syncPurchases: boolean; uae: boolean; onSaved: () => void; onGo: (tab: string) => void }) {
  const t = useT(NS);
  const { data: saved, reload } = useApi<Mappings>(`/api/tenants/${tenantId}/mappings`);
  const w = useApi<WLook>(`/api/tenants/${tenantId}/lookups/wafeq`);
  const c = useApi<CLook>(`/api/tenants/${tenantId}/lookups/clinicea`);
  const [m, setM] = useState<Mappings | null>(null);
  const [okMsg, setOk] = useState(false);
  /** Pre-filled values (key → value). Shown highlighted until saved; nothing is saved without the user. */
  const [sug, setSug] = useState<Record<string, string>>({});
  const [base, setBase] = useState('');
  useUnsaved('mappings', editable && !!m && JSON.stringify(m) !== base);
  const act = useAction();

  useEffect(() => {
    if (!saved || !c.data || !w.data) return;
    const savedExpense = saved.expenseAccounts ?? [];
    const savedPurchaseTax = saved.purchaseTaxes ?? [];
    // Merge: every Clinicea clinic and tax appears, with what was saved for it.
    const merged: Mappings = {
      clinics: c.data.clinics.map((x) => saved.clinics.find((s) => s.cliniceaClinicId === x.id) ?? { cliniceaClinicId: x.id, clinicName: x.name, wafeqCostCenterId: null, wafeqBranchId: null, placeOfSupply: uae ? 'DUBAI' : null, enabled: true }),
      taxes: [
        ...c.data.taxes.map((x) => saved.taxes.find((s) => s.cliniceaTaxId === x.id) ?? { cliniceaTaxId: x.id, cliniceaName: x.name, ratePercent: x.rate, wafeqTaxRateId: '' }),
        ...saved.taxes.filter((s) => !c.data!.taxes.some((x) => x.id === s.cliniceaTaxId)),
      ],
      income: saved.income.length ? saved.income : [{ itemType: '*', itemCategory: '*', wafeqAccountId: '' }],
      paymentModes: [...new Set([...c.data.paymentModes, ...saved.paymentModes.map((p) => p.paymentMode)])].map((mode) => saved.paymentModes.find((p) => p.paymentMode === mode) ?? { paymentMode: mode, wafeqAccountId: '' }),
      // Purchases: the default row ("*") first, then every Clinicea head / purchase tax, live or saved.
      expenseAccounts: ['*', ...new Set([...(c.data.expenseHeads ?? []), ...savedExpense.map((x) => x.accountHead)].filter((h) => h !== '*'))].map((head) => savedExpense.find((x) => x.accountHead === head) ?? { accountHead: head, wafeqAccountId: '' }),
      purchaseTaxes: ['*', 'none', ...new Set([...(c.data.purchaseTaxes ?? []).map((x) => x.key), ...savedPurchaseTax.map((x) => x.cliniceaTaxKey)].filter((k) => k !== '*' && k !== 'none'))].map(
        (key) => savedPurchaseTax.find((x) => x.cliniceaTaxKey === key) ?? { cliniceaTaxKey: key, ratePercent: c.data!.purchaseTaxes?.find((x) => x.key === key)?.rate ?? 5, wafeqTaxRateId: '' },
      ),
    };
    // Suggestions are for whoever saves them; read-only viewers see only what is really saved.
    const s = editable ? suggestMappings(merged, w.data, c.data) : { m: merged, marks: {} };
    setSug(s.marks);
    setM(s.m);
    setBase(JSON.stringify(s.m));
  }, [saved, c.data, w.data, editable]);

  if (w.error || c.error)
    return (
      <Card>
        <div className="stack" style={{ alignItems: 'flex-start' }}>
          <div>
            <strong>{t('mapConnectTitle')}</strong>
            <div className="muted">{t('mapConnectBody')}</div>
          </div>
          <div className="small muted">{w.error ?? c.error}</div>
          <Button variant="primary" onClick={() => onGo('setup')}>
            {t('readinessGo', { tab: t('tabConnections') })}
          </Button>
        </div>
      </Card>
    );
  if (!m || !w.data) return <div className="muted">{t('mapLoading')}</div>;
  const L = w.data;
  const opts = (list: Opt[]) => list.map((o) => ({ value: o.id, label: o.label }));
  const emirates = EMIRATES.map((value) => ({ value, label: t(`emirate${value}`) }));
  const expenseAccounts = L.expenseAccounts ?? [];
  const purchaseRates = L.purchaseTaxRates ?? [];
  /** Clinicea's own name and rate for a purchase tax key ("name:VAT - 5%"), from the live list or the key itself. */
  const purchaseTaxInfo = (key: string) => {
    const live = c.data?.purchaseTaxes?.find((x) => x.key === key);
    return { name: live?.name ?? key.replace(/^name:/, ''), rate: live?.rate };
  };
  /** Rate sent with a purchase tax row: the chosen Wafeq rate, else Clinicea's, else 5. */
  const purchaseRate = (x: Mappings['purchaseTaxes'][number]) => {
    const w = purchaseRates.find((r) => r.id === x.wafeqTaxRateId);
    if (w?.rate !== undefined) return Number(w.rate);
    if (x.cliniceaTaxKey === '*') return 5;
    if (x.cliniceaTaxKey === 'none') return 0;
    return Number(purchaseTaxInfo(x.cliniceaTaxKey).rate ?? x.ratePercent ?? 5);
  };

  const save = () =>
    act.run(async () => {
      await api(`/api/tenants/${tenantId}/mappings`, {
        method: 'PUT',
        body: {
          clinics: m.clinics.map((x) => ({ cliniceaClinicId: x.cliniceaClinicId, clinicName: x.clinicName, wafeqCostCenterId: x.wafeqCostCenterId || null, wafeqBranchId: x.wafeqBranchId || null, placeOfSupply: uae ? x.placeOfSupply || 'DUBAI' : undefined, enabled: x.enabled })),
          taxes: m.taxes.filter((x) => x.wafeqTaxRateId).map((x) => ({ cliniceaTaxId: x.cliniceaTaxId, cliniceaName: x.cliniceaName, ratePercent: Number(x.ratePercent), wafeqTaxRateId: x.wafeqTaxRateId })),
          income: m.income.filter((x) => x.wafeqAccountId).map((x) => ({ itemType: x.itemType || '*', itemCategory: x.itemCategory || '*', wafeqAccountId: x.wafeqAccountId })),
          paymentModes: m.paymentModes.filter((x) => x.wafeqAccountId).map((x) => ({ paymentMode: x.paymentMode, wafeqAccountId: x.wafeqAccountId })),
          expenseAccounts: m.expenseAccounts.filter((x) => x.wafeqAccountId).map((x) => ({ accountHead: x.accountHead, wafeqAccountId: x.wafeqAccountId })),
          purchaseTaxes: m.purchaseTaxes.filter((x) => x.wafeqTaxRateId).map((x) => ({ cliniceaTaxKey: x.cliniceaTaxKey, ratePercent: purchaseRate(x), wafeqTaxRateId: x.wafeqTaxRateId })),
        },
      });
      setOk(true);
      setSug({});
      setTimeout(() => setOk(false), 3000);
      reload();
      onSaved();
    });

  const rateWarn = (tax: Mappings['taxes'][number]) => {
    const r = L.taxRates.find((x) => x.id === tax.wafeqTaxRateId);
    return r && r.rate !== undefined && Number(r.rate) !== Number(tax.ratePercent) ? t('mapRateDiffers', { clinicea: tax.ratePercent, wafeq: r.rate }) : null;
  };
  const purchaseRateWarn = (x: Mappings['purchaseTaxes'][number]) => {
    const clinicea = x.cliniceaTaxKey === '*' ? undefined : x.cliniceaTaxKey === 'none' ? 0 : purchaseTaxInfo(x.cliniceaTaxKey).rate;
    const r = purchaseRates.find((y) => y.id === x.wafeqTaxRateId);
    return clinicea !== undefined && r?.rate !== undefined && Number(r.rate) !== Number(clinicea) ? t('mapRateDiffers', { clinicea, wafeq: r.rate }) : null;
  };
  const setExpense = (i: number, wafeqAccountId: string) => setM({ ...m, expenseAccounts: m.expenseAccounts.map((y, j) => (j === i ? { ...y, wafeqAccountId } : y)) });
  const setPurchaseTax = (i: number, wafeqTaxRateId: string) => setM({ ...m, purchaseTaxes: m.purchaseTaxes.map((y, j) => (j === i ? { ...y, wafeqTaxRateId } : y)) });

  /** Highlights a field still holding its pre-filled value. */
  const hl = (key: string, value: string | null | undefined) => (sug[key] && sug[key] === value ? 'suggested' : undefined);
  const sugCount = Object.keys(sug).length;

  return (
    <div className="stack">
      <Alert tone="info">{t('mapIntro')}</Alert>
      {sugCount > 0 && editable && <Alert tone="warn">{t('mapSuggested', { count: sugCount })}</Alert>}
      <Card title={t('mapClinicsTitle')} pad={false}>
        <table className="table">
          <thead>
            <tr>
              <th>{t('mapClinicColClinic')}</th>
              <th>{t('mapClinicColCostCentre')}</th>
              {L.branches.length > 0 && <th>{t('mapClinicColBranch')}</th>}
              {uae && <th>{t('mapClinicColPlace')}</th>}
              <th>{t('mapClinicColSync')}</th>
            </tr>
          </thead>
          <tbody>
            {m.clinics.map((x, i) => (
              <tr key={x.cliniceaClinicId}>
                <td>{x.clinicName}</td>
                <td>
                  <Select className={hl(`cc:${x.cliniceaClinicId}`, x.wafeqCostCenterId)} disabled={!editable} value={x.wafeqCostCenterId ?? ''} placeholder={t('choose')} aria-label={t('mapClinicColCostCentre')} options={opts(L.costCenters)} onChange={(e) => setM({ ...m, clinics: m.clinics.map((y, j) => (j === i ? { ...y, wafeqCostCenterId: e.target.value } : y)) })} />
                </td>
                {L.branches.length > 0 && <td>
                  <Select disabled={!editable} value={x.wafeqBranchId ?? ''} placeholder={t('none')} aria-label={t('mapClinicColBranch')} options={opts(L.branches)} onChange={(e) => setM({ ...m, clinics: m.clinics.map((y, j) => (j === i ? { ...y, wafeqBranchId: e.target.value } : y)) })} />
                </td>}
                {uae && (
                  <td>
                    <Select disabled={!editable} value={x.placeOfSupply || 'DUBAI'} aria-label={t('mapClinicColPlace')} options={emirates} onChange={(e) => setM({ ...m, clinics: m.clinics.map((y, j) => (j === i ? { ...y, placeOfSupply: e.target.value } : y)) })} />
                  </td>
                )}
                <td>
                  <Toggle disabled={!editable} checked={x.enabled} label={<span className="sr-only">{t('mapClinicColSync')} {x.clinicName}</span>} onChange={(v) => setM({ ...m, clinics: m.clinics.map((y, j) => (j === i ? { ...y, enabled: v } : y)) })} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!L.costCenters.length && (
          <div className="card-body">
            <Alert tone="warn">{withPath(t('mapNoCostCentres'), 'Wafeq › Settings › Cost centers')}</Alert>
          </div>
        )}
      </Card>

      <Card title={t('mapTaxesTitle')} pad={false}>
        <table className="table">
          <thead>
            <tr>
              <th>{t('mapTaxColClinicea')}</th>
              <th className="num">{t('mapTaxColRate')}</th>
              <th>{t('mapTaxColWafeq')}</th>
            </tr>
          </thead>
          <tbody>
            {m.taxes.map((x, i) => (
              <tr key={x.cliniceaTaxId}>
                <td>{x.cliniceaName}</td>
                <td className="num" dir="ltr">{x.ratePercent}%</td>
                <td>
                  <Select className={hl(`tax:${x.cliniceaTaxId}`, x.wafeqTaxRateId)} disabled={!editable} value={x.wafeqTaxRateId} placeholder={t('notMapped')} aria-label={t('mapTaxColWafeq')} options={opts(L.taxRates)} onChange={(e) => setM({ ...m, taxes: m.taxes.map((y, j) => (j === i ? { ...y, wafeqTaxRateId: e.target.value } : y)) })} />
                  {rateWarn(x) && <div className="field-error">{rateWarn(x)}</div>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      <div className="grid grid-2">
        <Card title={t('mapIncomeTitle')} actions={editable && <Button size="sm" onClick={() => setM({ ...m, income: [...m.income, { itemType: 'Service', itemCategory: '', wafeqAccountId: '' }] })}>{t('mapAddRule')}</Button>} pad={false}>
          <table className="table">
            <thead>
              <tr>
                <th>{t('mapIncomeColType')}</th>
                <th>{t('mapIncomeColCategory')}</th>
                <th>{t('mapIncomeColAccount')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {m.income.map((x, i) => (
                <tr key={i}>
                  <td>
                    <Select disabled={!editable || (x.itemType === '*' && x.itemCategory === '*')} value={x.itemType} aria-label={t('mapIncomeColType')} options={[{ value: '*', label: t('any') }, { value: 'Service', label: t('itemTypeService') }, { value: 'Inventory', label: t('itemTypeInventory') }]} onChange={(e) => setM({ ...m, income: m.income.map((y, j) => (j === i ? { ...y, itemType: e.target.value } : y)) })} />
                  </td>
                  <td>
                    {x.itemType === '*' && x.itemCategory === '*' ? <span className="muted">{t('mapIncomeDefault')}</span> : <Input disabled={!editable} value={x.itemCategory === '*' ? '' : x.itemCategory} placeholder={t('any')} aria-label={t('mapIncomeColCategory')} onChange={(e) => setM({ ...m, income: m.income.map((y, j) => (j === i ? { ...y, itemCategory: e.target.value || '*' } : y)) })} />}
                  </td>
                  <td>
                    <Select className={hl(`income:${x.itemType}|${x.itemCategory}`, x.wafeqAccountId)} disabled={!editable} value={x.wafeqAccountId} placeholder={t('choose')} aria-label={t('mapIncomeColAccount')} options={opts(L.incomeAccounts)} onChange={(e) => setM({ ...m, income: m.income.map((y, j) => (j === i ? { ...y, wafeqAccountId: e.target.value } : y)) })} />
                  </td>
                  <td>{editable && !(x.itemType === '*' && x.itemCategory === '*') && <Button size="sm" variant="ghost" aria-label={t('mapRemoveRule')} title={t('mapRemoveRule')} onClick={() => setM({ ...m, income: m.income.filter((_, j) => j !== i) })}>✕</Button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
        <Card title={t('mapPaymentTitle')} actions={editable && <Button size="sm" onClick={() => { const mode = prompt(t('mapAddModePrompt')); if (mode) setM({ ...m, paymentModes: [...m.paymentModes, { paymentMode: mode.trim(), wafeqAccountId: '' }] }); }}>{t('mapAddMode')}</Button>} pad={false}>
          <table className="table">
            <thead>
              <tr>
                <th>{t('mapPaymentColMode')}</th>
                <th>{t('mapPaymentColAccount')}</th>
              </tr>
            </thead>
            <tbody>
              {m.paymentModes.map((x, i) => (
                <tr key={x.paymentMode}>
                  <td>{x.paymentMode}</td>
                  <td>
                    <Select className={hl(`pay:${x.paymentMode}`, x.wafeqAccountId)} disabled={!editable} value={x.wafeqAccountId} placeholder={t('notMapped')} aria-label={t('mapPaymentColAccount')} options={opts(L.paymentAccounts)} onChange={(e) => setM({ ...m, paymentModes: m.paymentModes.map((y, j) => (j === i ? { ...y, wafeqAccountId: e.target.value } : y)) })} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      </div>

      {syncPurchases ? (
      <Card title={t('mapPurchasesTitle')} pad={false}>
        <div className="grid grid-2" style={{ gap: 0 }}>
          <div>
            <div className="card-body" style={{ paddingBlockEnd: 8 }}>
              <h3 className="field-label" style={{ margin: 0 }}>{t('mapExpenseTitle')}</h3>
            </div>
            <table className="table">
              <thead>
                <tr>
                  <th>{t('mapExpenseColHead')}</th>
                  <th>{t('mapExpenseColAccount')}</th>
                </tr>
              </thead>
              <tbody>
                {m.expenseAccounts.map((x, i) => {
                  const head = x.accountHead === '*' ? t('mapExpenseDefault') : x.accountHead;
                  return (
                    <tr key={x.accountHead}>
                      <td>{x.accountHead === '*' ? <span className="muted">{head}</span> : head}</td>
                      <td>
                        <select className="input" disabled={!editable} value={x.wafeqAccountId} aria-label={`${t('mapExpenseColAccount')}: ${head}`} onChange={(e) => setExpense(i, e.target.value)}>
                          <option value="">{t('notMapped')}</option>
                          {EXPENSE_GROUPS.map(([group, label]) => {
                            const list = expenseAccounts.filter((a) => a.group === group);
                            return list.length ? (
                              <optgroup key={group} label={t(label)}>
                                {list.map((a) => (
                                  <option key={a.id} value={a.id}>
                                    {a.label}
                                  </option>
                                ))}
                              </optgroup>
                            ) : null;
                          })}
                        </select>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <div className="card-body">
              <span className="muted small">{t('mapExpenseHint')}</span>
            </div>
          </div>
          <div>
            <div className="card-body" style={{ paddingBlockEnd: 8 }}>
              <h3 className="field-label" style={{ margin: 0 }}>{t('mapPurchaseTaxTitle')}</h3>
            </div>
            <table className="table">
              <thead>
                <tr>
                  <th>{t('mapPurchaseTaxColClinicea')}</th>
                  <th className="num">{t('mapTaxColRate')}</th>
                  <th>{t('mapPurchaseTaxColWafeq')}</th>
                </tr>
              </thead>
              <tbody>
                {m.purchaseTaxes.map((x, i) => {
                  const fixed = x.cliniceaTaxKey === '*' || x.cliniceaTaxKey === 'none';
                  const info = fixed ? null : purchaseTaxInfo(x.cliniceaTaxKey);
                  const name = info ? info.name : t(x.cliniceaTaxKey === 'none' ? 'mapPurchaseTaxNone' : 'mapPurchaseTaxDefault');
                  const shownRate = info ? info.rate ?? x.ratePercent : purchaseRates.find((r) => r.id === x.wafeqTaxRateId)?.rate;
                  const warn = purchaseRateWarn(x);
                  return (
                    <tr key={x.cliniceaTaxKey}>
                      <td>{info ? name : <span className="muted">{name}</span>}</td>
                      <td className="num" dir="ltr">{shownRate !== undefined ? `${shownRate}%` : '—'}</td>
                      <td>
                        <Select className={hl(`ptax:${x.cliniceaTaxKey}`, x.wafeqTaxRateId)} disabled={!editable} value={x.wafeqTaxRateId} placeholder={t('notMapped')} aria-label={`${t('mapPurchaseTaxColWafeq')}: ${name}`} options={opts(purchaseRates)} onChange={(e) => setPurchaseTax(i, e.target.value)} />
                        {warn && <div className="field-error">{warn}</div>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </Card>
      ) : (
        <p className="muted small" style={{ margin: 0 }}>{t('mapPurchasesOff')}</p>
      )}
      {act.error && <Alert tone="bad">{act.error}</Alert>}
      {okMsg && <Alert tone="good">{t('mapSaved')}</Alert>}
      {editable && (
        <div className="row gap">
          <Button variant="primary" disabled={act.busy} onClick={save}>
            {act.busy ? t('common.saving') : t('mapSave')}
          </Button>
          <span className="muted small">{t('mapSaveHint')}</span>
        </div>
      )}
    </div>
  );
}

/**
 * Pre-fills empty mappings with the obvious match, so a new clinic starts mostly done. Conservative:
 * only an exact tax rate, a single cost centre, a sales account for the default income rule and a
 * cash/undeposited account for Cash. "No VAT" and expense accounts are left to the accountant.
 */
function suggestMappings(m: Mappings, L: WLook, cl: CLook): { m: Mappings; marks: Record<string, string> } {
  const marks: Record<string, string> = {};
  const byRate = (list: Opt[], rate: number, prefer: RegExp) => {
    const same = list.filter((o) => o.rate !== undefined && Number(o.rate) === Number(rate));
    return (same.find((o) => prefer.test(o.label)) ?? (same.length === 1 ? same[0] : undefined))?.id;
  };
  const byName = (list: Opt[], re: RegExp) => list.find((o) => re.test(o.label))?.id;
  const clinics = m.clinics.map((x) => {
    if (x.wafeqCostCenterId || L.costCenters.length !== 1) return x;
    marks[`cc:${x.cliniceaClinicId}`] = L.costCenters[0].id;
    return { ...x, wafeqCostCenterId: L.costCenters[0].id };
  });
  const taxes = m.taxes.map((x) => {
    const id = x.wafeqTaxRateId ? null : byRate(L.taxRates, x.ratePercent, /sale|output/i);
    if (!id) return x;
    marks[`tax:${x.cliniceaTaxId}`] = id;
    return { ...x, wafeqTaxRateId: id };
  });
  const income = m.income.map((x) => {
    const id = x.wafeqAccountId || !(x.itemType === '*' && x.itemCategory === '*') ? null : byName(L.incomeAccounts, /\bsales?\b/i) ?? byName(L.incomeAccounts, /revenue|income/i);
    if (!id) return x;
    marks[`income:*|*`] = id;
    return { ...x, wafeqAccountId: id };
  });
  const paymentModes = m.paymentModes.map((x) => {
    const id = x.wafeqAccountId || !/^cash$/i.test(x.paymentMode) ? null : byName(L.paymentAccounts, /undeposited/i) ?? byName(L.paymentAccounts, /\bcash\b/i);
    if (!id) return x;
    marks[`pay:${x.paymentMode}`] = id;
    return { ...x, wafeqAccountId: id };
  });
  const purchaseTaxes = m.purchaseTaxes.map((x) => {
    if (x.wafeqTaxRateId || x.cliniceaTaxKey === 'none') return x;
    const rate = x.cliniceaTaxKey === '*' ? 5 : cl.purchaseTaxes?.find((p) => p.key === x.cliniceaTaxKey)?.rate ?? x.ratePercent;
    const id = byRate(L.purchaseTaxRates ?? [], rate, /purchase|input/i);
    if (!id) return x;
    marks[`ptax:${x.cliniceaTaxKey}`] = id;
    return { ...x, wafeqTaxRateId: id };
  });
  return { m: { ...m, clinics, taxes, income, paymentModes, purchaseTaxes }, marks };
}

// ---------------------------------------------------------------- settings

function SettingsTab({ tenant, ready, editable, superAdmin, onSaved }: { tenant: Tenant; ready: Readiness | null; editable: boolean; superAdmin: boolean; onSaved: () => void }) {
  const t = useT(NS);
  const s = tenant.settings;
  const [f, setF] = useState({
    syncEnabled: s?.syncEnabled ?? false,
    // Today in the clinic's timezone (not UTC: in Dubai before 04:00 that would still be yesterday).
    syncStartDate: s?.syncStartDate?.slice(0, 10) ?? new Date().toLocaleDateString('en-CA', { timeZone: tenant.timezone }),
    finalizeInvoices: s?.finalizeInvoices ?? true,
    reissueOnEdit: s?.reissueOnEdit ?? false,
    totalsTolerance: Number(s?.totalsTolerance ?? 0.01),
    pollIntervalMinutes: s?.pollIntervalMinutes ?? 60,
    syncPurchases: s?.syncPurchases ?? false,
    writeOffAccountId: s?.writeOffAccountId ?? '',
  });
  const accounts = useApi<{ expenseAccounts?: { id: string; label: string }[] }>(`/api/tenants/${tenant.id}/lookups/wafeq`);
  const [d, setD] = useState({ name: tenant.name, legalName: tenant.legalName ?? '', trn: tenant.trn ?? '', contactEmail: tenant.contactEmail ?? '' });
  const [ok, setOk] = useState<string | null>(null);
  const [tz, setTz] = useState(tenant.timezone);
  const [country, setCountry] = useState(tenant.country ?? 'AE');
  const countries = useMemo(() => countryOptions(tenant.country ?? 'AE'), [tenant.country]);
  const [moved, setMoved] = useState<{ document: string; type: string; wafeqDate: string; cliniceaDate: string }[]>([]);
  const zones = useMemo(() => timezoneOptions(tenant.timezone), [tenant.timezone]);
  const act = useAction();
  const syncState = JSON.stringify([f, tz, country]);
  const [syncBase, setSyncBase] = useState(syncState);
  useUnsaved('settings', editable && syncState !== syncBase);
  const saveSync = async () => {
    const changes: { timezone?: string; country?: string } = {};
    if (tz !== tenant.timezone) changes.timezone = tz;
    if (country !== (tenant.country ?? 'AE')) changes.country = country;
    if (Object.keys(changes).length) {
      const r = await api<{ redated?: { wafeqDatedDifferently: typeof moved } }>(`/api/tenants/${tenant.id}`, { method: 'PATCH', body: changes });
      setMoved(r.redated?.wafeqDatedDifferently ?? []);
    }
    // An empty or out-of-range interval would be refused (or read as 0): keep it within 15-1440 minutes.
    const pollIntervalMinutes = Math.min(1440, Math.max(15, Math.round(f.pollIntervalMinutes) || 60));
    await api(`/api/tenants/${tenant.id}/settings`, { method: 'PUT', body: { ...f, pollIntervalMinutes, writeOffAccountId: f.writeOffAccountId || null } });
    setSyncBase(syncState);
    done(t('setSyncSaved'));
  };
  const done = (m: string) => {
    setOk(m);
    setTimeout(() => setOk(null), 3000);
    onSaved();
  };
  const statusAction: Record<string, string> = { ACTIVE: t('statusActivate'), PAUSED: t('statusPause'), DISABLED: t('statusDisable') };
  const statusDone: Record<string, string> = { ACTIVE: t('statusActivated'), PAUSED: t('statusPaused'), DISABLED: t('statusDisabled') };
  return (
    <div className="stack">
      {act.error && <Alert tone="bad">{act.error}</Alert>}
      {ok && <Alert tone="good">{ok}</Alert>}
      {moved.length > 0 && (
        <Alert tone="warn">
          {t('setTimezoneMoved', { count: String(moved.length) })}
          <ul>
            {moved.map((m) => (
              <li key={m.type + m.document} dir="ltr">
                {m.document} ({m.type.toLowerCase().replace('_', ' ')}): {m.wafeqDate} → {m.cliniceaDate}
              </li>
            ))}
          </ul>
        </Alert>
      )}
      <Card title={t('setSyncTitle')}>
        <div className="stack">
          <Toggle
            disabled={!editable || (!ready?.ready && !f.syncEnabled)}
            checked={f.syncEnabled}
            onChange={(v) => setF({ ...f, syncEnabled: v })}
            label={<b>{t('setSyncToggle')}</b>}
            hint={!ready?.ready ? t('setSyncNotReady') : undefined}
          />
          <Toggle disabled={!editable} checked={f.syncPurchases} onChange={(v) => setF({ ...f, syncPurchases: v })} label={t('setPurchases')} hint={t('setPurchasesHint')} />
          <Toggle disabled={!editable} checked={f.finalizeInvoices} onChange={(v) => setF({ ...f, finalizeInvoices: v })} label={t('setFinalize')} />
          <div className="grid grid-3">
            <Field label={t('setStartDate')} hint={t('setStartDateHint')}>
              <Input type="date" disabled={!editable} value={f.syncStartDate} onChange={(e) => setF({ ...f, syncStartDate: e.target.value })} />
            </Field>
            <Field label={t('setTimezone')} hint={t('setTimezoneHint')}>
              <Select disabled={!editable} dir="ltr" value={tz} onChange={(e) => setTz(e.target.value)} options={zones} />
            </Field>
            <Field label={t('setCountry')} hint={t('setCountryHint')}>
              <Select disabled={!editable} value={country} onChange={(e) => setCountry(e.target.value)} options={countries} />
            </Field>
            <Field label={t('setWriteOff')} hint={t('setWriteOffHint')}>
              <Select
                disabled={!editable}
                value={f.writeOffAccountId}
                onChange={(e) => setF({ ...f, writeOffAccountId: e.target.value })}
                placeholder={t('setWriteOffNone')}
                options={(accounts.data?.expenseAccounts ?? []).map((a) => ({ value: a.id, label: a.label }))}
              />
            </Field>
          </div>
          <details className="more">
            <summary>{t('setAdvanced')}</summary>
            <div className="stack">
              <Toggle disabled={!editable} checked={f.reissueOnEdit} onChange={(v) => setF({ ...f, reissueOnEdit: v })} label={t('setReissue')} />
              <div className="grid grid-3">
                <Field label={t('setPollInterval')} hint={t('setPollIntervalHint')}>
                  <Input type="number" min={15} max={1440} disabled={!editable} value={f.pollIntervalMinutes} onChange={(e) => setF({ ...f, pollIntervalMinutes: Number(e.target.value) })} />
                </Field>
                <Field label={t('setTolerance')} hint={t('setToleranceHint')}>
                  <Input type="number" step="0.01" min={0} max={1} disabled={!editable} value={f.totalsTolerance} onChange={(e) => setF({ ...f, totalsTolerance: Number(e.target.value) })} />
                </Field>
              </div>
            </div>
          </details>
          {editable && (
            <div>
              <Button variant="primary" disabled={act.busy} onClick={() => act.run(saveSync)}>
                {t('setSyncSave')}
              </Button>
            </div>
          )}
        </div>
      </Card>
      <InventoryCard tenant={tenant} editable={editable} onSaved={() => done(t('invSaved'))} />
      <Card title={t('detailsTitle')}>
        <div className="stack">
          <div className="grid grid-2">
            <Field label={t('detailsName')}>
              <Input disabled={!editable} value={d.name} onChange={(e) => setD({ ...d, name: e.target.value })} />
            </Field>
            <Field label={t('detailsLegalName')}>
              <Input disabled={!editable} value={d.legalName} onChange={(e) => setD({ ...d, legalName: e.target.value })} />
            </Field>
            <Field label={t('detailsTrn')}>
              <Input disabled={!editable} dir="ltr" inputMode="numeric" value={d.trn} maxLength={15} onChange={(e) => setD({ ...d, trn: e.target.value.replace(/\D/g, '') })} />
            </Field>
            <Field label={t('detailsContact')}>
              <Input disabled={!editable} dir="ltr" type="email" value={d.contactEmail} onChange={(e) => setD({ ...d, contactEmail: e.target.value })} />
            </Field>
          </div>
          {editable && (
            <div>
              <Button disabled={act.busy} onClick={() => act.run(async () => (await api(`/api/tenants/${tenant.id}`, { method: 'PATCH', body: { ...d, contactEmail: d.contactEmail.trim() || null, legalName: d.legalName.trim() || null } }), done(t('detailsSaved'))))}>
                {t('detailsSave')}
              </Button>
            </div>
          )}
        </div>
      </Card>
      {superAdmin && (
        <Card title={t('statusTitle')}>
          <div className="row gap wrap">
            <span>
              {t('statusCurrently')} <Badge status={tenant.status} />
            </span>
            <span className="spacer" />
            {['ACTIVE', 'PAUSED', 'DISABLED'].filter((x) => x !== tenant.status).map((x) => (
              <Button key={x} variant={x === 'DISABLED' ? 'danger' : 'secondary'} disabled={act.busy} onClick={() => {
                if (x === 'DISABLED' && !confirm(t('statusConfirmDisable'))) return;
                act.run(async () => (await api(`/api/tenants/${tenant.id}/status`, { method: 'POST', body: { status: x } }), done(statusDone[x])));
              }}>
                {statusAction[x]}
              </Button>
            ))}
          </div>
          <p className="muted small">{t('statusHint')}</p>
        </Card>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- users

/**
 * A Super Admin does not see who uses a clinic (names, emails, sign-ins are the clinic's data). They
 * only hand the clinic to its Clinic Admin, who then manages everyone else on this tab.
 */
function AddClinicAdmin({ tenantId, onAdded }: { tenantId: string; onAdded: () => void }) {
  const t = useT(NS);
  const [f, setF] = useState({ email: '', name: '', password: '' });
  const [added, setAdded] = useState<string | null>(null);
  const act = useAction();
  return (
    <Card title={t('usersSaTitle')}>
      <div className="stack">
        <p className="muted" style={{ margin: 0 }}>{t('usersSaIntro')}</p>
        {act.error && <Alert tone="bad">{act.error}</Alert>}
        {added && <Alert tone="good">{t('usersSaAdded', { email: added })}</Alert>}
        <div className="grid grid-2">
          <Field label={t('usersEmail')}>
            <Input type="email" dir="ltr" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
          </Field>
          <Field label={t('usersName')} hint={t('usersNameHint')}>
            <Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
          </Field>
          <Field label={t('usersPassword')} hint={t('usersPasswordHint')}>
            <Input type="password" dir="ltr" autoComplete="new-password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} />
          </Field>
        </div>
        <div>
          <Button variant="primary" disabled={act.busy || !f.email} onClick={() => act.run(async () => {
            await api(`/api/tenants/${tenantId}/members`, { method: 'POST', body: { email: f.email, role: 'TENANT_ADMIN', name: f.name || undefined, password: f.password || undefined } });
            setAdded(f.email.trim());
            setF({ email: '', name: '', password: '' });
            setTimeout(onAdded, 2500);
          })}>
            {t('usersSaAdd')}
          </Button>
        </div>
      </div>
    </Card>
  );
}

function Users({ tenantId, manage, myId }: { tenantId: string; manage: boolean; myId?: string }) {
  const t = useT(NS);
  const { data, reload } = useApi<{ userId: string; email: string; name: string; role: string; isActive: boolean; lastLoginAt: string | null }[]>(`/api/tenants/${tenantId}/members`);
  const [f, setF] = useState({ email: '', name: '', password: '', role: 'SUPPORT' });
  const act = useAction();
  return (
    <div className="stack">
      <Card title={t('usersTitle')} pad={false}>
        {!data?.length ? (
          <Empty title={t('usersEmpty')} />
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>{t('usersColName')}</th>
                <th>{t('usersColRole')}</th>
                <th>{t('usersColLastSignIn')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data.map((u) => (
                <tr key={u.userId}>
                  <td>
                    {u.name}
                    <div className="cell-sub" dir="ltr">{u.email}</div>
                  </td>
                  <td>{u.role === 'TENANT_ADMIN' ? t('common.role.tenantAdmin') : t('common.role.support')}</td>
                  <td className="muted">{timeAgo(u.lastLoginAt)}</td>
                  <td className="right">
                    {manage && u.userId !== myId && (
                      <Button size="sm" variant="danger" onClick={() => confirm(t('usersConfirmRemove', { email: u.email })) && act.run(async () => (await api(`/api/tenants/${tenantId}/members/${u.userId}`, { method: 'DELETE' }), reload()))}>
                        {t('usersRemove')}
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      {manage && (
        <Card title={t('usersAddTitle')}>
          <div className="stack">
            {act.error && <Alert tone="bad">{act.error}</Alert>}
            <div className="grid grid-2">
              <Field label={t('usersEmail')}>
                <Input type="email" dir="ltr" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
              </Field>
              <Field label={t('usersRole')} hint={t('usersRoleHint')}>
                <Select value={f.role} options={[{ value: 'SUPPORT', label: t('common.role.support') }, { value: 'TENANT_ADMIN', label: t('common.role.tenantAdmin') }]} onChange={(e) => setF({ ...f, role: e.target.value })} />
              </Field>
              <Field label={t('usersName')} hint={t('usersNameHint')}>
                <Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
              </Field>
              <Field label={t('usersPassword')} hint={t('usersPasswordHint')}>
                <Input type="password" dir="ltr" autoComplete="new-password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} />
              </Field>
            </div>
            <div>
              <Button variant="primary" disabled={act.busy || !f.email} onClick={() => act.run(async () => {
                await api(`/api/tenants/${tenantId}/members`, { method: 'POST', body: { email: f.email, role: f.role, name: f.name || undefined, password: f.password || undefined } });
                setF({ email: '', name: '', password: '', role: 'SUPPORT' });
                reload();
              })}>
                {t('usersAdd')}
              </Button>
            </div>
          </div>
        </Card>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- tools

function Tools({ tenantId }: { tenantId: string }) {
  const t = useT(NS);
  const [billId, setBillId] = useState('');
  const [out, setOut] = useState<string | null>(null);
  const act = useAction();
  const timing = useApi<{ intervalMinutes: number; lastAt: string | null; nextDueAt: string | null; catchingUp: boolean }>(`/api/tenants/${tenantId}/sync/poll-timing`, { refreshMs: 30000 });
  const nextIn = timing.data?.nextDueAt ? Math.max(0, Math.round((Date.parse(timing.data.nextDueAt) - Date.now()) / 60000)) : null;
  return (
    <div className="grid grid-2">
      <Card title={t('toolsPollTitle')}>
        <div className="stack">
          <p className="muted" style={{ margin: 0 }}>
            {t('toolsPollIntro')}
          </p>
          {timing.data && (
            <p className="small" style={{ margin: 0 }}>
              {timing.data.lastAt ? t('toolsPollLast', { ago: timeAgo(timing.data.lastAt) }) : t('toolsPollNever')}{' '}
              {timing.data.catchingUp ? t('toolsPollCatchingUp') : nextIn !== null ? t('toolsPollNext', { minutes: String(nextIn), interval: String(timing.data.intervalMinutes) }) : ''}
            </p>
          )}
          <div>
            <Button disabled={act.busy} onClick={() => act.run(async () => {
              const r = await api<{ bills: number; deleted: number; payments: number; vouchers?: number; queued: number; failed?: { feed: string; error: string }[] }>(`/api/tenants/${tenantId}/sync/poll-now`, { method: 'POST' });
              const failed = (r.failed ?? []).map((f) => `${t(`toolsFeed_${f.feed}`)} (${f.error})`).join('; ');
              setOut(t('toolsPollResult', { bills: r.bills, deleted: r.deleted, payments: r.payments, vouchers: r.vouchers ?? 0, queued: r.queued }) + (failed ? ' ' + t('toolsPollFailed', { feeds: failed }) : ''));
              timing.reload();
            })}>
              {t('toolsPollNow')}
            </Button>
          </div>
        </div>
      </Card>
      <Card title={t('toolsResyncTitle')}>
        <div className="stack">
          <Field label={t('toolsBillId')} hint={t('toolsBillIdHint')}>
            <Input dir="ltr" value={billId} placeholder="INV/ADS/2026/33" onChange={(e) => setBillId(e.target.value.trim())} />
          </Field>
          <div>
            <Button disabled={act.busy || !billId} onClick={() => act.run(async () => {
              const r = await api<{ jobId: string; created: boolean }>(`/api/tenants/${tenantId}/sync/bill`, { method: 'POST', body: { ref: billId } });
              setOut(r.created ? t('toolsQueued') : t('toolsAlreadyQueued'));
            })}>
              {t('toolsQueueSync')}
            </Button>
          </div>
        </div>
      </Card>
      {act.error && <Alert tone="bad">{act.error}</Alert>}
      {out && <Alert tone="good">{out} <Link to={`/monitor?tenantId=${tenantId}`}>{t('toolsSeeMonitor')}</Link></Alert>}
    </div>
  );
}

interface InventorySummary {
  days: { day: string; kinds: Record<string, { count: number; valueFils: number }>; journals: { seq: number; wafeqId: string; totals: unknown }[] }[];
  attention: { day: string; kind: string; stockDirection: string | null; transactionType: string | null; inventoryName: string | null; batchNo: string | null; quantity: number; buyingPrice: number | null; unpriced: boolean }[];
}

/**
 * Inventory valuation: stock received goes onto an inventory account, and each closed day's stock
 * used, sold or written off is journalled out of it at buying price, so profit and loss carries the
 * cost of what was used and the inventory account holds the closing stock value.
 */
function InventoryCard({ tenant, editable, onSaved }: { tenant: Tenant; editable: boolean; onSaved: () => void }) {
  const t = useT(NS);
  const s = tenant.settings;
  const [f, setF] = useState({
    syncInventory: s?.syncInventory ?? false,
    inventoryAccountId: s?.inventoryAccountId ?? '',
    cogsAccountId: s?.cogsAccountId ?? '',
    stockAdjustmentAccountId: s?.stockAdjustmentAccountId ?? '',
  });
  const accounts = useApi<{ inventoryAccounts?: { id: string; label: string }[]; costAccounts?: { id: string; label: string }[] }>(`/api/tenants/${tenant.id}/lookups/wafeq`);
  const seesData = useSeesData(tenant.id);
  const summary = useApi<InventorySummary>(s?.syncInventory && seesData ? `/api/tenants/${tenant.id}/inventory` : null);
  const act = useAction();
  const opts = (xs?: { id: string; label: string }[]) => (xs ?? []).map((a) => ({ value: a.id, label: a.label }));
  const cost = (d: InventorySummary['days'][number], kinds: string[]) => kinds.reduce((sum, k) => sum + (d.kinds[k]?.valueFils ?? 0), 0) / 100;
  const save = async () => {
    await api(`/api/tenants/${tenant.id}/settings`, { method: 'PUT', body: { ...f, stockAdjustmentAccountId: f.stockAdjustmentAccountId || null } });
    onSaved();
  };
  return (
    <Card title={t('invTitle')}>
      <div className="stack">
        {act.error && <Alert tone="bad">{act.error}</Alert>}
        <div className="muted small">{t('invIntro')}</div>
        <Toggle disabled={!editable || !s?.syncPurchases} checked={f.syncInventory} onChange={(v) => setF({ ...f, syncInventory: v })} label={<b>{t('invToggle')}</b>} hint={!s?.syncPurchases ? t('invNeedsPurchases') : undefined} />
        <div className="grid grid-3">
          <Field label={t('invAccount')} hint={t('invAccountHint')}>
            <Select disabled={!editable} value={f.inventoryAccountId} placeholder={t('choose')} onChange={(e) => setF({ ...f, inventoryAccountId: e.target.value })} options={opts(accounts.data?.inventoryAccounts)} />
          </Field>
          <Field label={t('invCogs')} hint={t('invCogsHint')}>
            <Select disabled={!editable} value={f.cogsAccountId} placeholder={t('choose')} onChange={(e) => setF({ ...f, cogsAccountId: e.target.value })} options={opts(accounts.data?.costAccounts)} />
          </Field>
          <Field label={t('invAdjust')} hint={t('invAdjustHint')}>
            <Select disabled={!editable} value={f.stockAdjustmentAccountId} placeholder={t('invAdjustNone')} onChange={(e) => setF({ ...f, stockAdjustmentAccountId: e.target.value })} options={opts(accounts.data?.costAccounts)} />
          </Field>
        </div>
        {f.syncInventory && <Alert tone="info">{t('invOpeningNote')}</Alert>}
        {editable && (
          <div className="row gap wrap">
            <Button variant="primary" disabled={act.busy} onClick={() => act.run(save)}>
              {t('invSave')}
            </Button>
            {s?.syncInventory && seesData && (
              <Button disabled={act.busy} onClick={() => act.run(async () => (await api(`/api/tenants/${tenant.id}/inventory/post-now`, { method: 'POST' }), summary.reload()))}>
                {t('invPostNow')}
              </Button>
            )}
          </div>
        )}
        {s?.syncInventory && summary.data && (
          <>
            {summary.data.attention.length > 0 && (
              <Alert tone="warn">
                {t('invAttention', { count: String(summary.data.attention.length) })}
                <ul>
                  {summary.data.attention.slice(0, 10).map((a, i) => (
                    <li key={i} dir="ltr">
                      {a.day} · {a.inventoryName ?? '?'} {a.batchNo ? `(${a.batchNo})` : ''} · qty {a.quantity} · {a.unpriced ? t('invNoPrice') : `${a.stockDirection ?? ''} ${a.transactionType ?? ''}`.trim()}
                    </li>
                  ))}
                </ul>
              </Alert>
            )}
            {summary.data.days.length === 0 ? (
              <span className="muted small">{t('invNoDays')}</span>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th>{t('invColDay')}</th>
                    <th className="num">{t('invColUsed')}</th>
                    <th className="num">{t('invColAdjusted')}</th>
                    <th>{t('invColJournal')}</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.data.days.map((d) => (
                    <tr key={d.day}>
                      <td dir="ltr">{d.day}</td>
                      <td className="num">{fmtMoney(cost(d, ['CONSUMED', 'SALES_RETURN']), tenant.currency)}</td>
                      <td className="num">{fmtMoney(cost(d, ['LOSS', 'GAIN', 'STOCK_COUNT']), tenant.currency)}</td>
                      <td>
                        {d.journals.length
                          ? d.journals.map((j) => (j.wafeqId ? `#${j.seq}` : `#${j.seq} …`)).join(', ')
                          : cost(d, ['CONSUMED', 'SALES_RETURN', 'LOSS', 'GAIN', 'STOCK_COUNT']) === 0
                            ? t('invNothing')
                            : t('invNotPosted')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
      </div>
    </Card>
  );
}

/** Countries offered for a clinic group (GCC and nearby first), labelled by name, e.g. "United Arab Emirates (AE)". */
const COUNTRY_CODES = ['AE', 'SA', 'BH', 'KW', 'OM', 'QA', 'EG', 'JO', 'LB', 'IQ', 'IN', 'PK', 'GB', 'US'];
function countryOptions(current: string) {
  const codes = COUNTRY_CODES.includes(current) ? COUNTRY_CODES : [current, ...COUNTRY_CODES];
  let names: Intl.DisplayNames | null = null;
  try {
    names = new Intl.DisplayNames([document.documentElement.lang || 'en'], { type: 'region' });
  } catch {
    /* older browsers: show the code only */
  }
  return codes.map((c) => ({ value: c, label: names ? `${names.of(c) ?? c} (${c})` : c }));
}

/** Every IANA timezone with its current UTC offset, e.g. "Asia/Kolkata (GMT+05:30)". */
function timezoneOptions(current: string) {
  const names: string[] = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? [];
  const all = names.includes(current) ? names : [current, ...names];
  const offset = (tz: string) => {
    try {
      return new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' }).formatToParts(new Date()).find((p) => p.type === 'timeZoneName')?.value ?? '';
    } catch {
      return '';
    }
  };
  return all.map((tz) => ({ value: tz, label: `${tz} (${offset(tz)})` }));
}
