import { useMyClinics } from '../lib/auth';
import { Fragment, useState } from 'react';
import { Alert, Card, Empty, Field, Json, PageHeader, Pager, Select } from '../components/ui';
import { fmtDate } from '../lib/api';
import { useApi } from '../lib/hooks';
import { useT } from '../i18n';

interface Row {
  id: string;
  tenantId: string | null;
  actorEmail: string | null;
  action: string;
  target: string | null;
  details: unknown;
  ip: string | null;
  at: string;
}

const ACTION_PREFIXES = ['auth', 'connection', 'mappings', 'tenant', 'sync', 'wafeq', 'reconciliation', 'user'];

export function AuditPage() {
  const t = useT('audit');
  const actions = [{ value: '', label: t('action.all') }, ...ACTION_PREFIXES.map((p) => ({ value: `${p}.`, label: t(`action.${p}`) }))];
  const [tenantId, setTenantId] = useState('');
  const [action, setAction] = useState('');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<string | null>(null);
  const { data: allTenants } = useApi<{ id: string; name: string }[]>('/api/tenants');
  const tenants = useMyClinics(allTenants, true);
  const qs = new URLSearchParams(Object.entries({ tenantId, action, page: String(page) }).filter(([, v]) => v)).toString();
  const { data, error } = useApi<{ rows: Row[]; total: number; page: number }>(`/api/audit?${qs}`);
  const names = new Map((tenants ?? []).map((c) => [c.id, c.name]));
  return (
    <div className="stack">
      <PageHeader title={t('title')} subtitle={t('subtitle')} />
      {error && <Alert tone="bad">{error}</Alert>}
      <Card pad={false}>
        <div className="filters">
          <Field label={t('filter.clinic')}>
            <Select value={tenantId} options={[{ value: '', label: t('filter.allClinics') }, ...(tenants ?? []).map((c) => ({ value: c.id, label: c.name }))]} onChange={(e) => (setTenantId(e.target.value), setPage(1))} />
          </Field>
          <Field label={t('filter.action')}>
            <Select value={action} options={actions} onChange={(e) => (setAction(e.target.value), setPage(1))} />
          </Field>
        </div>
        {!data ? (
          <div className="card-body muted">{t('common.loading')}</div>
        ) : !data.rows.length ? (
          <Empty title={t('empty')} />
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>{t('col.when')}</th>
                <th>{t('col.who')}</th>
                <th>{t('col.action')}</th>
                <th>{t('col.clinic')}</th>
                <th>{t('col.target')}</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((r) => (
                <Fragment key={r.id}>
                  <tr className="clickable" tabIndex={0} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), (() => setOpen(open === r.id ? null : r.id))())} onClick={() => setOpen(open === r.id ? null : r.id)}>
                    <td className="muted small">{fmtDate(r.at)}</td>
                    <td>{r.actorEmail ? <span dir="ltr">{r.actorEmail}</span> : <span className="muted">{t('system')}</span>}</td>
                    <td title={r.action}>{actionLabel(r.action)}</td>
                    <td>{r.tenantId ? names.get(r.tenantId) ?? '—' : '—'}</td>
                    <td className="truncate">{r.target && <span dir="ltr">{r.target}</span>}</td>
                  </tr>
                  {open === r.id && (
                    <tr>
                      <td colSpan={5}>
                        <Json value={{ details: r.details, ip: r.ip }} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        )}
        {data && <Pager page={page} total={data.total} pageSize={50} onPage={setPage} />}
      </Card>
    </div>
  );
}

/** "connection.clinicea.webhook_token_rotated" → "Connection · Clinicea webhook token rotated". The raw code shows on hover. */
function actionLabel(action: string): string {
  const [area, ...rest] = action.split('.');
  const words = rest.join(' ').replace(/_/g, ' ');
  const cap = (w: string) => w.charAt(0).toUpperCase() + w.slice(1);
  const brand = (w: string) => w.replace(/wafeq/gi, 'Wafeq').replace(/clinicea/gi, 'Clinicea');
  return words ? `${brand(cap(area))} · ${brand(words)}` : brand(cap(area));
}
