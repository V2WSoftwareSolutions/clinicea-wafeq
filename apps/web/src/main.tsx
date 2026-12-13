import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import '@fontsource/ibm-plex-sans/400.css';
import '@fontsource/ibm-plex-sans/500.css';
import '@fontsource/ibm-plex-sans/600.css';
import '@fontsource/ibm-plex-sans-arabic/arabic-400.css';
import '@fontsource/ibm-plex-sans-arabic/arabic-500.css';
import '@fontsource/ibm-plex-sans-arabic/arabic-600.css';
import { Layout } from './components/Layout';
import { I18nProvider, useI18n, useT } from './i18n';
import { AuthProvider, useAuth } from './lib/auth';
import { ThemeProvider } from './lib/theme';
import { AuditPage } from './pages/Audit';
import { LoginPage } from './pages/Login';
import { MonitorPage } from './pages/Monitor';
import { OverviewPage } from './pages/Overview';
import { ReconciliationPage } from './pages/Reconciliation';
import { TenantDetailPage } from './pages/TenantDetail';
import { TenantsPage } from './pages/Tenants';
import './styles.css';

function Gate() {
  const { me, loading, seesClinicData, isAdminSomewhere } = useAuth();
  const t = useT('common');
  if (loading) return <div className="boot muted">{t('loading')}</div>;
  if (!me) return <LoginPage />;
  const ownClinic = !me.isSuperAdmin && me.memberships.length === 1 ? me.memberships[0]!.tenantId : null;
  return (
    <Routes>
      <Route element={<Layout />}>
        {/* Clinic records are for clinic members only; a Super Admin who is not one manages clinics. */}
        <Route index element={seesClinicData ? <OverviewPage /> : <Navigate to="/tenants" replace />} />
        <Route path="tenants" element={ownClinic ? <Navigate to={`/tenants/${ownClinic}`} replace /> : <TenantsPage />} />
        <Route path="tenants/:tenantId" element={<TenantDetailPage />} />
        <Route path="monitor" element={seesClinicData ? <MonitorPage /> : <Navigate to="/tenants" replace />} />
        <Route path="reconciliation" element={seesClinicData ? <ReconciliationPage /> : <Navigate to="/tenants" replace />} />
        <Route path="users" element={<Navigate to="/tenants" replace />} />
        <Route path="audit" element={isAdminSomewhere ? <AuditPage /> : <Navigate to="/tenants" replace />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}

/** Re-mounts the app on a language switch so every string and formatted date re-renders at once. */
function LocalisedApp() {
  const { lang } = useI18n();
  return <Gate key={lang} />;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ThemeProvider>
      <I18nProvider>
        <BrowserRouter>
          <AuthProvider>
            <LocalisedApp />
          </AuthProvider>
        </BrowserRouter>
      </I18nProvider>
    </ThemeProvider>
  </StrictMode>,
);
