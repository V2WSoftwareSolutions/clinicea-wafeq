import { useMyClinics } from '../lib/auth';
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Alert, Badge, Button, Card, Drawer, Empty, ENTITY_LABEL, Field, Input, Json, PageHeader, Pager, Select, statusLabel } from '../components/ui';
import { useT, type TFn } from '../i18n';
import { api, fmtDate, timeAgo } from '../lib/api';
import { useAction, useApi } from '../lib/hooks';

interface JobRow {
  id: string;
  tenantId: string;
  tenant: string;
  entity: string;
  cliniceaId: string;
  reference: string | null;
  wafeqRef: string | null;
  status: string;
  trigger: string;
  attempts: number;
  errorClass: string | null;
  errorCode: string | null;
  lastError: string | null;
  warnings: string[] | null;
  summary: string | null;
  nextRunAt: string;
  createdAt: string;
  updatedAt: string;
}

const statusOptions = (t: TFn) => [
  { value: '', label: t('anyStatus') },
  { value: 'FAILED,DEAD', label: t('needsAttention') },
  { value: 'PENDING,RUNNING,WAITING_DEPENDENCY', label: t('inProgress') },
  { value: 'SUCCEEDED', label: statusLabel('SUCCEEDED') },
  { value: 'SKIPPED', label: statusLabel('SKIPPED') },
  { value: 'FAILED', label: statusLabel('FAILED') },
  { value: 'DEAD', label: statusLabel('DEAD') },
];

/** Translated label for a server code at "<ns>.<group>.<code>", or null when there is none. */
const codeText = (t: TFn, key: string) => {
  const s = t(key);
  return s !== key ? s : null;
};
/** Same, falling back to the code in readable lower case. */
const codeLabel = (t: TFn, group: string, code: string) => codeText(t, `monitor.${group}.${code}`) ?? code.toLowerCase().replace(/_/g, ' ');
const docTypeLabel = (t: TFn, docType: string) => codeText(t, `reconciliation.docType.${docType}`) ?? docType.toLowerCase();

export function MonitorPage() {
  const t = useT('monitor');
  const [sp, setSp] = useSearchParams();
  const filters = { tenantId: sp.get('tenantId') ?? '', status: sp.get('status') ?? '', entity: sp.get('entity') ?? '', from: sp.get('from') ?? '', to: sp.get('to') ?? '', q: sp.get('q') ?? '', page: sp.get('page') ?? '1' };
  const qs = new URLSearchParams(Object.entries(filters).filter(([, v]) => v)).toString();
  const { data, error, reload } = useApi<{ rows: JobRow[]; total: number; page: number; pageSize: number }>(`/api/jobs?${qs}`, { refreshMs: 10000 });
  const { data: allTenants } = useApi<{ id: string; name: string }[]>('/api/tenants');
  const tenants = useMyClinics(allTenants);
  const [open, setOpen] = useState<string | null>(null);
  const [q, setQ] = useState(filters.q);
  // Back / forward change the address, not this box: keep it showing the search the list is using.
  useEffect(() => setQ(filters.q), [filters.q]);
  const act = useAction();
  const [note, setNote] = useState<string | null>(null);
  const [traceOpen, setTraceOpen] = useState(false);

  const set = (k: string, v: string) => {
    const n = new URLSearchParams(sp);
    if (v) n.set(k, v);
    else n.delete(k);
    if (k !== 'page') n.delete('page');
    setSp(n);
  };

  const failedOnPage = useMemo(() => data?.rows.filter((r) => r.status === 'FAILED' || r.status === 'DEAD').length ?? 0, [data]);

  return (
    <div className="stack">
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        actions={
          <>
          <Button onClick={() => setTraceOpen(true)}>{t('traceRecord')}</Button>
          {failedOnPage > 0 && (
            <Button
              disabled={act.busy}
              onClick={() =>
                confirm(t('confirmRetryAll')) &&
                act.run(async () => {
                  const r = await api<{ retried: number; matched: number }>('/api/jobs/retry-bulk', { method: 'POST', body: {
                    tenantId: filters.tenantId || undefined,
                    // Exactly what the list shows: a status filter of Failed or Dead narrows it, other statuses mean both.
                    status: ['FAILED', 'DEAD'].includes(filters.status) ? filters.status : undefined,
                    entity: filters.entity || undefined,
                    from: filters.from || undefined,
                    to: filters.to || undefined,
                    q: filters.q || undefined,
                  } });
                  setNote(t('retriedBulk', { retried: r.retried, matched: r.matched }));
                  reload();
                })
              }
            >
              {t('retryAllFailed')}
            </Button>
          )}
          </>
        }
      />
      <TraceDrawer open={traceOpen} onClose={() => setTraceOpen(false)} tenants={tenants ?? []} defaultTenant={filters.tenantId} />
      {error && <Alert tone="bad">{error}</Alert>}
      {act.error && <Alert tone="bad">{act.error}</Alert>}
      {note && <Alert tone="good">{note}</Alert>}
      <Card pad={false}>
        <div className="filters">
          <Field label={t('filterClinic')}>
            <Select value={filters.tenantId} options={[{ value: '', label: t('allClinics') }, ...(tenants ?? []).map((tn) => ({ value: tn.id, label: tn.name }))]} onChange={(e) => set('tenantId', e.target.value)} />
          </Field>
          <Field label={t('filterStatus')}>
            <Select value={filters.status} options={statusOptions(t)} onChange={(e) => set('status', e.target.value)} />
          </Field>
          <Field label={t('filterType')}>
            <Select value={filters.entity} options={[{ value: '', label: t('anyType') }, { value: 'BILL', label: t('typeBills') }, { value: 'PAYMENT', label: t('typePayments') }, { value: 'DELETED_BILL', label: t('typeDeletedBills') }, { value: 'VOUCHER', label: t('typeVouchers') }]} onChange={(e) => set('entity', e.target.value)} />
          </Field>
          <Field label={t('filterFrom')}>
            <Input type="date" value={filters.from} onChange={(e) => set('from', e.target.value)} />
          </Field>
          <Field label={t('filterTo')}>
            <Input type="date" value={filters.to} onChange={(e) => set('to', e.target.value)} />
          </Field>
          <form onSubmit={(e) => (e.preventDefault(), set('q', q))} style={{ flex: 1, minWidth: 180 }}>
            <Field label={t('common.search')}>
              <Input value={q} placeholder={t('searchPlaceholder')} onChange={(e) => setQ(e.target.value)} />
            </Field>
          </form>
        </div>
        {!data ? (
          <div className="card-body muted">{t('common.loading')}</div>
        ) : !data.rows.length ? (
          <Empty title={t('noMatches')} />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>{t('colType')}</th>
                  <th>{t('colCliniceaRef')}</th>
                  <th>{t('colWafeqRef')}</th>
                  <th>{t('colClinic')}</th>
                  <th>{t('colStatus')}</th>
                  <th>{t('colResult')}</th>
                  <th>{t('colWhen')}</th>
                  <th aria-label={t('colActions')} />
                </tr>
              </thead>
              <tbody>
                {data.rows.map((r) => (
                  <tr key={r.id} className="clickable" tabIndex={0} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), (() => setOpen(r.id))())} onClick={() => setOpen(r.id)}>
                    <td>
                      {ENTITY_LABEL[r.entity]}
                      <div className="cell-sub">{codeLabel(t, 'trigger', r.trigger)}</div>
                    </td>
                    <td>
                      {r.reference ? <bdi dir="ltr">{r.reference}</bdi> : <span className="mono small" dir="ltr">{r.cliniceaId}</span>}
                    </td>
                    <td className="mono small">{r.wafeqRef ? <bdi dir="ltr">{r.wafeqRef}</bdi> : '—'}</td>
                    <td>{r.tenant}</td>
                    <td>
                      <Badge status={r.status} />
                      {r.warnings?.length ? <div className="cell-sub" style={{ color: 'var(--warn)' }}>⚠ {r.warnings.length > 1 ? t('warningsMany', { n: r.warnings.length }) : t('warningsOne')}</div> : null}
                    </td>
                    <td className="truncate" title={r.lastError ?? r.summary ?? ''}>
                      {r.status === 'FAILED' || r.status === 'DEAD' || (r.status === 'PENDING' && r.errorCode) ? (
                        <span style={{ color: r.status === 'PENDING' ? 'var(--warn)' : 'var(--bad)' }}>
                          {r.errorCode && <b dir="ltr">{r.errorCode} </b>}
                          <bdi dir="auto">{r.lastError}</bdi>
                        </span>
                      ) : r.summary ? (
                        <bdi dir="auto">{r.summary}</bdi>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="muted small nowrap" title={fmtDate(r.updatedAt)}>
                      {timeAgo(r.updatedAt)}
                      {r.status === 'PENDING' && new Date(r.nextRunAt) > new Date() && <div className="cell-sub">{t('nextTry', { when: timeAgo(r.nextRunAt) })}</div>}
                    </td>
                    <td className="right" onClick={(e) => e.stopPropagation()}>
                      {['FAILED', 'DEAD', 'WAITING_DEPENDENCY'].includes(r.status) && (
                        <Button size="sm" disabled={act.busy} onClick={() => act.run(async () => {
                          const res = await api<{ ok: boolean; message?: string }>(`/api/jobs/${r.id}/retry`, { method: 'POST' });
                          setNote(res.ok ? t('retrying', { ref: r.reference ?? r.cliniceaId }) : res.message ?? null);
                          reload();
                        })}>
                          {t('common.retry')}
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {data && <Pager page={data.page} total={data.total} pageSize={data.pageSize} onPage={(p) => set('page', String(p))} />}
      </Card>
      <JobDrawer key={open ?? 'closed'} id={open} onClose={() => setOpen(null)} onRetried={reload} />
    </div>
  );
}

interface JobDetail extends Omit<JobRow, 'tenant'> {
  tenant: { name: string };
  result: unknown;
  attemptsLog: { id: string; startedAt: string; durationMs: number | null; outcome: string; steps: { at: string; action: string; detail?: unknown }[] | null; error: string | null }[];
  source: unknown;
  links: { entityType: string; wafeqId: string; externalId: string; reference: string | null; wafeqStatus: string | null; amount: string | null; drift: string | null }[];
  events: { id: string; module: string; operation: string; status: string; receivedAt: string }[];
}

function JobDrawer({ id, onClose, onRetried }: { id: string | null; onClose: () => void; onRetried: () => void }) {
  const t = useT('monitor');
  const { data: j } = useApi<JobDetail>(id ? `/api/jobs/${id}` : null);
  const act = useAction();
  const [reason, setReason] = useState('');
  return (
    <Drawer
      open={!!id}
      onClose={onClose}
      title={
        j ? (
          <>
            {ENTITY_LABEL[j.entity]} {j.reference && <bdi dir="ltr">{j.reference}</bdi>}
          </>
        ) : (
          t('common.details')
        )
      }
    >
      {!j ? (
        <div className="muted">{t('common.loading')}</div>
      ) : (
        <div className="stack">
          <div className="row gap wrap">
            <Badge status={j.status} />
            <span className="muted">
              {j.attempts === 1 ? t('attemptsOne') : t('attemptsMany', { n: j.attempts })} · {t('triggeredBy', { trigger: codeLabel(t, 'trigger', j.trigger) })} · {fmtDate(j.createdAt)}
            </span>
            <span className="spacer" />
            {['FAILED', 'DEAD', 'WAITING_DEPENDENCY', 'SKIPPED'].includes(j.status) && (
              <Button variant="primary" size="sm" disabled={act.busy} onClick={() => act.run(async () => (await api(`/api/jobs/${j.id}/retry`, { method: 'POST' }), onRetried(), onClose()))}>
                {t('retryNow')}
              </Button>
            )}
          </div>
          {['FAILED', 'DEAD', 'WAITING_DEPENDENCY', 'PENDING'].includes(j.status) && (
            <div className="row gap wrap">
              <Input placeholder={t('dismissReason')} value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} style={{ flex: 1, minWidth: 200 }} />
              <Button
                size="sm"
                disabled={act.busy || reason.trim().length < 3}
                onClick={() =>
                  act.run(async () => {
                    const res = await api<{ ok: boolean; message?: string }>(`/api/jobs/${j.id}/dismiss`, { method: 'POST', body: { reason: reason.trim() } });
                    if (!res.ok) throw new Error(res.message ?? t('dismissFailed'));
                    setReason('');
                    onRetried();
                    onClose();
                  })
                }
              >
                {t('dismiss')}
              </Button>
            </div>
          )}
          {act.error && <Alert tone="bad">{act.error}</Alert>}
          {j.lastError && (
            <Alert tone={j.status === 'FAILED' || j.status === 'DEAD' ? 'bad' : 'warn'}>
              <b>
                {j.errorClass && codeLabel(t, 'errorClass', j.errorClass)}
                {j.errorCode && (
                  <>
                    {' · '}
                    <bdi dir="ltr">{j.errorCode}</bdi>
                  </>
                )}
              </b>
              <div dir="auto">{j.lastError}</div>
              {j.errorClass === 'CONFIGURATION' && <div className="small" style={{ marginTop: 6 }}>{t('fixConfiguration')}</div>}
            </Alert>
          )}
          {(j.warnings ?? []).map((w) => (
            <Alert key={w} tone="warn">
              {codeText(t, `monitor.warning.${w}`) ?? <bdi dir="ltr">{w}</bdi>}
            </Alert>
          ))}
          <dl className="kv">
            <dt>{t('cliniceaId')}</dt>
            <dd className="mono">
              <bdi dir="ltr">{j.cliniceaId}</bdi>
            </dd>
            <dt>{t('result')}</dt>
            <dd dir="auto">{(j.result as { summary?: string } | null)?.summary ?? '—'}</dd>
          </dl>
          {j.links.length > 0 && (
            <Card title={t('inWafeq')} pad={false}>
              <table className="table">
                <tbody>
                  {j.links.map((l) => (
                    <tr key={l.externalId}>
                      <td>{codeLabel(t, 'linkType', l.entityType)}</td>
                      <td>
                        {l.reference && <bdi dir="ltr">{l.reference}</bdi>}
                        <div className="cell-sub mono" dir="ltr">{l.wafeqId}</div>
                      </td>
                      <td className="num" dir="ltr">{l.amount ?? ''}</td>
                      <td>{l.wafeqStatus && <Badge status={l.wafeqStatus} />}</td>
                      <td className="small" style={{ color: 'var(--warn)' }} dir="auto">{l.drift}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          )}
          <Card title={t('attempts')}>
            {!j.attemptsLog.length ? (
              <span className="muted">{t('notRunYet')}</span>
            ) : (
              <ul className="timeline">
                {j.attemptsLog.map((a) => (
                  <li key={a.id}>
                    <div className="row gap-sm">
                      <Badge status={a.outcome === 'SUCCEEDED' || a.outcome === 'SKIPPED' ? a.outcome : a.outcome === 'DEPENDENCY' || a.outcome === 'RATE_LIMITED' ? 'PENDING' : 'FAILED'} label={codeLabel(t, 'outcome', a.outcome)} />
                      <span className="muted small">
                        {fmtDate(a.startedAt)} · {t('durationMs', { n: a.durationMs ?? 0 })}
                      </span>
                    </div>
                    {a.error && <div className="small" style={{ color: 'var(--bad)', marginTop: 4 }} dir="auto">{a.error}</div>}
                    {a.steps && (
                      <ol className="small muted" style={{ margin: '6px 0 0', paddingInlineStart: 18 }}>
                        {a.steps.map((s, i) => (
                          <li key={i} dir="auto">{s.action}</li>
                        ))}
                      </ol>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Card>
          {j.events.length > 0 && (
            <Card title={t('cliniceaEvents')} pad={false}>
              <table className="table">
                <tbody>
                  {j.events.map((e) => (
                    <tr key={e.id}>
                      <td className="mono small" dir="ltr">
                        {e.module}.{e.operation}
                      </td>
                      <td>
                        <Badge status={e.status} />
                      </td>
                      <td className="muted small">{fmtDate(e.receivedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          )}
          {j.source !== null && (
            <Card title={t('cliniceaRecord')}>
              <div dir="ltr">
                <Json value={j.source} />
              </div>
            </Card>
          )}
        </div>
      )}
    </Drawer>
  );
}

interface TraceResult {
  query: string;
  found: boolean;
  records: {
    cliniceaId: string;
    source: { kind: string; docType: string; reference: string | null; total: string; isDeleted: boolean } | null;
    timeline: { at: string; what: string }[];
    jobs: { id: string; status: string }[];
  }[];
}

/** One timeline per record: webhooks received, jobs and attempts, Wafeq documents created. */
function TraceDrawer({ open, onClose, tenants, defaultTenant }: { open: boolean; onClose: () => void; tenants: { id: string; name: string }[]; defaultTenant: string }) {
  const t = useT('monitor');
  const [tenantId, setTenantId] = useState(defaultTenant || tenants[0]?.id || '');
  const [q, setQ] = useState('');
  const [res, setRes] = useState<TraceResult | null>(null);
  const act = useAction();
  const tid = tenantId || tenants[0]?.id || '';
  const search = () =>
    act.run(async () => setRes(await api<TraceResult>(`/api/trace?${new URLSearchParams({ tenantId: tid, q }).toString()}`)));
  return (
    <Drawer open={open} onClose={onClose} title={t('traceRecord')}>
      <form className="stack" onSubmit={(e) => (e.preventDefault(), search())}>
        <Field label={t('traceClinic')}>
          <Select value={tid} options={tenants.map((tn) => ({ value: tn.id, label: tn.name }))} onChange={(e) => setTenantId(e.target.value)} />
        </Field>
        <Field label={t('traceFind')} hint={t('traceHint')}>
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('tracePlaceholder')} />
        </Field>
        <Button variant="primary" disabled={act.busy || !q.trim() || !tid}>{t('trace')}</Button>
      </form>
      {act.error && <Alert tone="bad">{act.error}</Alert>}
      {res && !res.found && <Empty title={t('traceNotFound', { query: res.query })}>{t('traceNotFoundHelp')}</Empty>}
      {res?.records.map((r) => (
        <Card
          key={r.cliniceaId}
          title={
            <>
              <bdi dir="ltr">{r.source?.reference ?? r.cliniceaId}</bdi>
              {r.source && (
                <>
                  {' · '}
                  {docTypeLabel(t, r.source.docType)}
                  {' · '}
                  <bdi dir="ltr">{r.source.total}</bdi>
                  {r.source.isDeleted && ` · ${t('deleted')}`}
                </>
              )}
            </>
          }
        >
          <ol className="timeline">
            {r.timeline.map((ev, i) => (
              <li key={i}>
                <span className="muted">{fmtDate(ev.at)}</span> <bdi dir="auto">{ev.what}</bdi>
              </li>
            ))}
          </ol>
        </Card>
      ))}
    </Drawer>
  );
}
