import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Alert, Badge, Button, Card, Empty, Field, Input, Modal, PageHeader } from '../components/ui';
import { api, timeAgo } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useAction, useApi } from '../lib/hooks';
import { useT } from '../i18n';

interface TenantRow {
  id: string;
  name: string;
  status: string;
  syncEnabled: boolean;
  clinicea: string;
  wafeq: string;
  wafeqOrganization: string | null;
  /** Sync counts are clinic data: null for clinics the user is not a member of (a Super Admin). */
  pending: number | null;
  failed: number | null;
  lastSuccessAt: string | null;
}

export function TenantsPage() {
  const t = useT('tenants');
  const { me } = useAuth();
  const nav = useNavigate();
  const { data, error } = useApi<TenantRow[]>('/api/tenants', { refreshMs: 30000 });
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ name: '', legalName: '', trn: '', contactEmail: '' });
  const act = useAction();
  const showCounts = !!data?.some((r) => r.pending !== null);

  const create = () =>
    act.run(async () => {
      const body = Object.fromEntries(Object.entries(form).filter(([, v]) => v.trim()));
      const created = await api<{ id: string }>('/api/tenants', { method: 'POST', body });
      nav(`/tenants/${created.id}`);
    });

  return (
    <div className="stack">
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        actions={me?.isSuperAdmin && <Button variant="primary" onClick={() => setOpen(true)}>{t('create')}</Button>}
      />
      {error && <Alert tone="bad">{error}</Alert>}
      <Card pad={false}>
        {!data ? (
          <div className="card-body muted">{t('common.loading')}</div>
        ) : !data.length ? (
          <Empty title={t('emptyTitle')}>{me?.isSuperAdmin ? t('emptyAdmin') : t('emptyMember')}</Empty>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>{t('col.clinic')}</th>
                  <th>{t('col.status')}</th>
                  <th>{t('col.clinicea')}</th>
                  <th>{t('col.wafeq')}</th>
                  <th>{t('col.sync')}</th>
                  {showCounts && <th className="num">{t('col.pending')}</th>}
                  {showCounts && <th className="num">{t('col.failed')}</th>}
                  {showCounts && <th>{t('col.lastSuccess')}</th>}
                </tr>
              </thead>
              <tbody>
                {data.map((row) => (
                  <tr key={row.id} className="clickable" tabIndex={0} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), (() => nav(`/tenants/${row.id}`))())} onClick={() => nav(`/tenants/${row.id}`)}>
                    <td>
                      <Link to={`/tenants/${row.id}`} onClick={(e) => e.stopPropagation()}>
                        {row.name}
                      </Link>
                      {row.wafeqOrganization && <div className="cell-sub">{t('wafeqOrg', { name: row.wafeqOrganization })}</div>}
                    </td>
                    <td>
                      <Badge status={row.status} />
                    </td>
                    <td>
                      <Badge status={row.clinicea} />
                    </td>
                    <td>
                      <Badge status={row.wafeq} />
                    </td>
                    <td>{row.syncEnabled ? <Badge status="ACTIVE" label={t('sync.on')} /> : <Badge status="NOT_CONFIGURED" label={t('sync.off')} />}</td>
                    {showCounts && <td className="num">{row.pending ?? '—'}</td>}
                    {showCounts && <td className="num">{row.failed ?? '—'}</td>}
                    {showCounts && <td className="muted">{row.pending === null ? '—' : timeAgo(row.lastSuccessAt)}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={t('modal.title')}
        footer={
          <>
            <Button onClick={() => setOpen(false)}>{t('common.cancel')}</Button>
            <Button variant="primary" disabled={act.busy || form.name.trim().length < 2} onClick={create}>
              {t('modal.submit')}
            </Button>
          </>
        }
      >
        {act.error && <Alert tone="bad">{act.error}</Alert>}
        <Field label={t('field.name')}>
          <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder={t('field.namePlaceholder')} autoFocus />
        </Field>
        <Field label={t('field.legalName')}>
          <Input value={form.legalName} onChange={(e) => setForm({ ...form, legalName: e.target.value })} />
        </Field>
        <div className="grid grid-2">
          <Field label={t('field.trn')} hint={t('field.trnHint')}>
            <Input value={form.trn} onChange={(e) => setForm({ ...form, trn: e.target.value.replace(/\D/g, '') })} maxLength={15} dir="ltr" inputMode="numeric" />
          </Field>
          <Field label={t('field.contactEmail')}>
            <Input type="email" dir="ltr" value={form.contactEmail} onChange={(e) => setForm({ ...form, contactEmail: e.target.value })} />
          </Field>
        </div>
      </Modal>
    </div>
  );
}
