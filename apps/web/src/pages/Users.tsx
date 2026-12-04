import { useState } from 'react';
import { Alert, Badge, Button, Card, Field, Input, PageHeader, Toggle } from '../components/ui';
import { api, timeAgo } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useAction, useApi } from '../lib/hooks';
import { useT } from '../i18n';

interface U {
  id: string;
  email: string;
  name: string;
  isSuperAdmin: boolean;
  isActive: boolean;
  lastLoginAt: string | null;
  memberships: { tenantId: string; tenant: string; role: string }[];
}

export function UsersPage() {
  const t = useT('users');
  const { me } = useAuth();
  const { data, reload, error } = useApi<U[]>(me?.isSuperAdmin ? '/api/users' : null);
  const [f, setF] = useState({ email: '', name: '', password: '', isSuperAdmin: false });
  const act = useAction();
  if (!me?.isSuperAdmin) return <Alert tone="warn">{t('notAllowed')}</Alert>;
  return (
    <div className="stack">
      <PageHeader title={t('title')} subtitle={t('subtitle')} />
      {error && <Alert tone="bad">{error}</Alert>}
      {act.error && <Alert tone="bad">{act.error}</Alert>}
      <Card pad={false}>
        <table className="table">
          <thead>
            <tr>
              <th>{t('col.user')}</th>
              <th>{t('col.access')}</th>
              <th>{t('col.lastSignIn')}</th>
              <th>{t('col.status')}</th>
              <th aria-label={t('col.actions')} />
            </tr>
          </thead>
          <tbody>
            {(data ?? []).map((u) => (
              <tr key={u.id}>
                <td>
                  {u.name}
                  <div className="cell-sub" dir="ltr">{u.email}</div>
                </td>
                <td>{u.isSuperAdmin ? <Badge status="ACTIVE" label={t('common.role.superAdmin')} /> : u.memberships.map((m) => t('membership', { clinic: m.tenant, role: t(m.role === 'TENANT_ADMIN' ? 'common.role.tenantAdmin' : 'common.role.support') })).join(t('listSeparator')) || <span className="muted">{t('noClinics')}</span>}</td>
                <td className="muted">{timeAgo(u.lastLoginAt)}</td>
                <td>
                  <Badge status={u.isActive ? 'ACTIVE' : 'DISABLED'} label={u.isActive ? t('active') : t('deactivated')} />
                </td>
                <td className="right">
                  {u.id !== me.id && (
                    <Button size="sm" variant={u.isActive ? 'danger' : 'secondary'} onClick={() => act.run(async () => (await api(`/api/users/${u.id}`, { method: 'PATCH', body: { isActive: !u.isActive } }), reload()))}>
                      {u.isActive ? t('deactivate') : t('reactivate')}
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      <Card title={t('create.title')}>
        <div className="stack">
          <div className="grid grid-3">
            <Field label={t('create.email')}>
              <Input type="email" dir="ltr" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
            </Field>
            <Field label={t('create.name')}>
              <Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
            </Field>
            <Field label={t('create.password')} hint={t('create.passwordHint')}>
              <Input type="password" autoComplete="new-password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} />
            </Field>
          </div>
          <Toggle checked={f.isSuperAdmin} onChange={(v) => setF({ ...f, isSuperAdmin: v })} label={t('create.superAdmin')} />
          <div>
            <Button variant="primary" disabled={act.busy || !f.email || !f.name || f.password.length < 10} onClick={() => act.run(async () => (await api('/api/users', { method: 'POST', body: f }), setF({ email: '', name: '', password: '', isSuperAdmin: false }), reload()))}>
              {t('create.submit')}
            </Button>
          </div>
        </div>
      </Card>
    </div>
  );
}
