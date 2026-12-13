import { Link } from 'react-router-dom';
import { Badge, Card, Empty, ENTITY_LABEL, PageHeader, Stat } from '../components/ui';
import { fmtDate, timeAgo } from '../lib/api';
import { useMyClinics } from '../lib/auth';
import { useApi } from '../lib/hooks';
import { useT } from '../i18n';

interface Dashboard {
  tenants: { total: number; active: number };
  connections: { clinicea: number; wafeq: number };
  synced: Record<'invoices' | 'payments' | 'creditNotes', { total: number; today: number; last7Days: number }> & { contacts: { total: number } };
  jobs: { pending: number; failed: number; dead: number; succeeded: number };
  webhooksLast24h: number;
  lastSuccessAt: string | null;
  recent: { id: string; tenant: string; entity: string; reference: string | null; status: string; summary: string | null; at: string }[];
}

interface TenantRow {
  id: string;
  name: string;
  status: string;
  syncEnabled: boolean;
  clinicea: string;
  wafeq: string;
  pending: number;
  failed: number;
  lastSuccessAt: string | null;
}

export function OverviewPage() {
  const t = useT('overview');
  const { data: d, error } = useApi<Dashboard>('/api/dashboard', { refreshMs: 15000 });
  const { data: allTenants } = useApi<TenantRow[]>('/api/tenants', { refreshMs: 30000 });
  const tenants = useMyClinics(allTenants);
  if (error) return <Card>{error}</Card>;
  if (!d) return <div className="muted">{t('common.loading')}</div>;
  const problems = d.jobs.failed + d.jobs.dead;
  return (
    <div className="stack">
      <PageHeader title={t('title')} subtitle={t('subtitle', { when: timeAgo(d.lastSuccessAt), count: d.webhooksLast24h })} />
      <div className="grid grid-4">
        <Stat label={t('stat.clinics')} value={d.tenants.total} hint={t('stat.clinicsHint', { count: d.tenants.active })} />
        <Stat label={t('stat.connected')} value={<span dir="ltr">{`${d.connections.clinicea} / ${d.connections.wafeq}`}</span>} hint={<span dir="ltr">{t('stat.connectedHint')}</span>} />
        <Stat label={t('stat.invoices')} value={d.synced.invoices.total} hint={t('stat.invoicesHint', { today: d.synced.invoices.today, week: d.synced.invoices.last7Days })} />
        <Stat label={t('stat.payments')} value={d.synced.payments.total} hint={t('stat.paymentsHint', { today: d.synced.payments.today, creditNotes: d.synced.creditNotes.total })} />
      </div>
      <div className="grid grid-4">
        <Stat label={t('stat.pending')} value={d.jobs.pending} hint={t('stat.pendingHint')} />
        <Stat label={t('stat.attention')} value={problems} tone={problems ? 'bad' : 'good'} hint={problems ? <Link to="/monitor?status=FAILED,DEAD">{t('stat.attentionLink')}</Link> : t('stat.attentionNone')} />
        <Stat label={t('stat.contacts')} value={d.synced.contacts.total} hint={t('stat.contactsHint')} />
        <Stat label={t('stat.lastSync')} value={<span style={{ fontSize: 18 }}>{timeAgo(d.lastSuccessAt)}</span>} hint={fmtDate(d.lastSuccessAt)} />
      </div>
      <div className="grid grid-2">
        <Card title={t('clinics.title')} actions={<Link to="/tenants">{t('clinics.all')}</Link>} pad={false}>
          {!tenants?.length ? (
            <Empty title={t('clinics.emptyTitle')}>{t('clinics.emptyBody')}</Empty>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>{t('col.clinic')}</th>
                    <th>{t('col.sync')}</th>
                    <th className="num">{t('col.pending')}</th>
                    <th className="num">{t('col.failed')}</th>
                    <th>{t('col.lastSuccess')}</th>
                  </tr>
                </thead>
                <tbody>
                  {tenants.map((row) => (
                    <tr key={row.id}>
                      <td>
                        <Link to={`/tenants/${row.id}`}>{row.name}</Link>
                      </td>
                      <td>{row.status !== 'ACTIVE' ? <Badge status={row.status} /> : row.clinicea === 'ERROR' || row.wafeq === 'ERROR' ? <Badge status="ERROR" label={t('sync.connection')} /> : row.clinicea !== 'CONNECTED' || row.wafeq !== 'CONNECTED' ? <Badge status="NOT_CONFIGURED" />  : <Badge status={row.syncEnabled ? 'ACTIVE' : 'PAUSED'} label={row.syncEnabled ? t('sync.on') : t('sync.off')} />}</td>
                      <td className="num">{row.pending}</td>
                      <td className="num">{row.failed ? <Link to={`/monitor?tenantId=${row.id}&status=FAILED,DEAD`}>{row.failed}</Link> : 0}</td>
                      <td className="muted nowrap">{timeAgo(row.lastSuccessAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
        <Card title={t('recent.title')} actions={<Link to="/monitor">{t('recent.monitor')}</Link>} pad={false}>
          {!d.recent.length ? (
            <Empty title={t('recent.empty')} />
          ) : (
            <div className="table-wrap">
              <table className="table">
                <tbody>
                  {d.recent.map((r) => (
                    <tr key={r.id}>
                      <td>
                        <div>
                          {ENTITY_LABEL[r.entity]} {r.reference && <span dir="ltr">{r.reference}</span>}
                        </div>
                        <div className="cell-sub truncate">{r.summary}</div>
                      </td>
                      <td>
                        <Badge status={r.status} />
                      </td>
                      <td className="muted small">
                        {r.tenant}
                        <div className="cell-sub nowrap">{timeAgo(r.at)}</div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}
