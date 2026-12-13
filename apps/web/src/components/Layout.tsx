import { useEffect, useState, type ReactNode } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import { useT } from '../i18n';
import { useAuth } from '../lib/auth';
import { BrandMark, LangSwitch, ThemeSwitch } from './Prefs';

const I = {
  overview: <path d="M3 10.5 10 4l7 6.5M5 9v7h10V9" />,
  clinics: <path d="M4 17V6.5L10 3l6 3.5V17M4 17h12M8 17v-4h4v4M10 6.5v3M8.5 8h3" />,
  monitor: <path d="M2.5 10h3l2-5 3 10 2-5h5" />,
  recon: <path d="M4 6h12M4 10h12M4 14h7M14 13l1.6 1.6L18 12" />,
  users: <path d="M7.5 9.5a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM2.5 16.5c0-2.8 2.2-4.5 5-4.5s5 1.7 5 4.5M13.5 4a2.6 2.6 0 0 1 0 5M15 12.2c1.6.5 2.5 2 2.5 4.3" />,
  audit: <path d="M6 3h6.5L16 6.5V17H6V3ZM12 3v4h4M8.5 10.5h5M8.5 13.5h5" />,
};

function NavItem({ to, icon, children, end }: { to: string; icon: ReactNode; children: ReactNode; end?: boolean }) {
  return (
    <NavLink to={to} end={end}>
      <svg viewBox="0 0 20 20" className="nav-icon" aria-hidden>
        {icon}
      </svg>
      <span>{children}</span>
    </NavLink>
  );
}

export function Layout() {
  const { me, logout, isAdminSomewhere, seesClinicData } = useAuth();
  const t = useT('common');
  const [open, setOpen] = useState(false);
  const loc = useLocation();
  useEffect(() => setOpen(false), [loc.pathname]);
  // Phone layout (max-width 900px, see styles.css): the closed menu is off screen, so it must not take
  // keyboard focus (inert), and Escape closes it when open.
  const [narrow, setNarrow] = useState(() => window.matchMedia('(max-width: 900px)').matches);
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 900px)');
    const on = () => setNarrow(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [open]);

  // Someone who works for one clinic goes straight to it; a list of one is an extra click.
  const ownClinic = !me?.isSuperAdmin && me?.memberships.length === 1 ? me.memberships[0]!.tenantId : null;
  const role = me?.isSuperAdmin ? t('role.superAdmin') : me?.memberships.some((m) => m.role === 'TENANT_ADMIN') ? t('role.tenantAdmin') : t('role.support');
  const initials = (me?.name || me?.email || '?')
    .split(/[\s@.]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]!.toUpperCase())
    .join('');

  return (
    <div className={`shell ${open ? 'nav-open' : ''}`}>
      <aside className="sidebar" aria-label={t('appName')} inert={narrow && !open ? true : undefined}>
        <div className="brand">
          <BrandMark />
          <div className="brand-text">
            <span className="brand-name">{t('appName')}</span>
            <span className="brand-sub">{t('appTagline')}</span>
          </div>
        </div>
        <nav className="nav">
          {seesClinicData && (
            <NavItem to="/" end icon={I.overview}>
              {t('nav.overview')}
            </NavItem>
          )}
          <NavItem to={ownClinic ? `/tenants/${ownClinic}` : '/tenants'} icon={I.clinics}>
            {t('nav.clinics')}
          </NavItem>
          {seesClinicData && (
            <NavItem to="/monitor" icon={I.monitor}>
              {t('nav.monitor')}
            </NavItem>
          )}
          {seesClinicData && (
            <NavItem to="/reconciliation" icon={I.recon}>
              {t('nav.reconciliation')}
            </NavItem>
          )}
          {isAdminSomewhere && <div className="nav-section">{t('nav.admin')}</div>}
          {isAdminSomewhere && (
            <NavItem to="/audit" icon={I.audit}>
              {t('nav.audit')}
            </NavItem>
          )}
        </nav>
        <div className="sidebar-foot">
          <div className="who">
            <span className="avatar" aria-hidden>
              {initials}
            </span>
            <div className="who-text">
              <span className="who-name">{me?.name || me?.email}</span>
              <span className="who-role">{role}</span>
            </div>
          </div>
          <button type="button" className="signout" onClick={() => logout()}>
            <svg viewBox="0 0 20 20" aria-hidden>
              <path d="M8 4H4.5v12H8M12.5 6.5 16 10l-3.5 3.5M16 10H8" />
            </svg>
            {t('signOut')}
          </button>
        </div>
      </aside>
      <div className="scrim" onClick={() => setOpen(false)} aria-hidden />

      <div className="content">
        <header className="topbar">
          <button type="button" className="menu-btn" onClick={() => setOpen((o) => !o)} aria-label={open ? t('nav.closeMenu') : t('nav.openMenu')} aria-expanded={open}>
            <svg viewBox="0 0 20 20" aria-hidden>
              <path d="M3 6h14M3 10h14M3 14h14" />
            </svg>
          </button>
          <div className="topbar-brand">
            <BrandMark size={24} />
            <span>{t('appName')}</span>
          </div>
          <div className="spacer" />
          <LangSwitch />
          <ThemeSwitch />
        </header>
        <main className="main">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
