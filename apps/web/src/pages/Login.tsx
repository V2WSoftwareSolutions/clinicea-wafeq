import { useState, type FormEvent } from 'react';
import { Alert } from '../components/ui';
import { BrandMark, LangSwitch, ThemeSwitch } from '../components/Prefs';
import { useT } from '../i18n';
import { useAuth } from '../lib/auth';
import { useAction } from '../lib/hooks';

/** Sample rows for the ledger on the brand panel: what the product does, shown rather than described. */
const LEDGER = [
  { kind: 'ledgerBill', from: 'INV-1024', to: 'INV-1024', amount: '924.00' },
  { kind: 'ledgerPayment', from: 'RCPT-1027', to: 'PAY-0311', amount: '504.00' },
  { kind: 'ledgerRefund', from: 'RET-0042', to: 'CN-0042', amount: '105.00' },
];

export function LoginPage() {
  const { login } = useAuth();
  const t = useT('common');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const { busy, error, run } = useAction();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    run(() => login(email.trim(), password));
  };

  return (
    <div className="auth">
      <section className="auth-brand" aria-hidden="false">
        <div className="auth-brand-top">
          <BrandMark size={32} />
          <span className="auth-brand-name">{t('appName')}</span>
        </div>

        <div className="auth-pitch">
          <h1 className="auth-headline">{t('login.headline')}</h1>
          <p className="auth-lede">{t('login.lede')}</p>
        </div>

        <figure className="ledger" aria-label={`${t('login.ledgerFrom')} / ${t('login.ledgerTo')}`}>
          <div className="ledger-head">
            <span>{t('login.ledgerFrom')}</span>
            <span>{t('login.ledgerTo')}</span>
          </div>
          {LEDGER.map((r, i) => (
            <div className="ledger-row" key={r.from} style={{ ['--d' as string]: `${0.25 + i * 0.22}s` }}>
              <span className="ledger-cell">
                <span className="ledger-kind">{t(`login.${r.kind}`)}</span>
                <span className="ledger-ref" dir="ltr">{r.from}</span>
              </span>
              <span className="ledger-rule" aria-hidden />
              <span className="ledger-cell ledger-cell-end">
                <span className="ledger-amount" dir="ltr">
                  {r.amount} <small>AED</small>
                </span>
                <span className="ledger-tick" title={t('login.ledgerSynced')} aria-label={t('login.ledgerSynced')}>
                  <svg viewBox="0 0 12 12" aria-hidden>
                    <path d="M2.5 6.2 5 8.6l4.5-5" />
                  </svg>
                </span>
              </span>
            </div>
          ))}
        </figure>
      </section>

      <section className="auth-panel">
        <div className="auth-prefs">
          <LangSwitch />
          <ThemeSwitch />
        </div>

        <form className="auth-form" onSubmit={submit} noValidate={false}>
          <div className="auth-mobile-brand">
            <BrandMark size={30} />
            <span className="auth-brand-name">{t('appName')}</span>
          </div>
          <div className="auth-form-head">
            <h2>{t('login.title')}</h2>
            <p className="muted">{t('login.subtitle')}</p>
          </div>

          {error && (
            <Alert tone="bad">
              <span role="alert">{error}</span>
            </Alert>
          )}

          <label className="field">
            <span className="field-label">{t('login.email')}</span>
            <input className="input input-lg" type="email" dir="ltr" autoComplete="username" inputMode="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus />
          </label>

          <label className="field">
            <span className="field-label">{t('login.password')}</span>
            <span className="input-affix">
              <input className="input input-lg" type={show ? 'text' : 'password'} dir="ltr" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
              <button type="button" className="affix-btn" onClick={() => setShow((s) => !s)} aria-pressed={show}>
                {show ? t('login.hide') : t('login.show')}
              </button>
            </span>
          </label>

          <button className="btn btn-primary btn-lg" type="submit" disabled={busy || !email || !password}>
            {busy && <span className="spinner" aria-hidden />}
            {busy ? t('login.submitting') : t('login.submit')}
          </button>

          <p className="auth-foot">{t('login.footer')}</p>
        </form>
      </section>
    </div>
  );
}
