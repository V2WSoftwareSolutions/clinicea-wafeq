import { t } from '../i18n';
import { useEffect, useRef, useState, type RefObject, type ButtonHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type InputHTMLAttributes } from 'react';

export function Button({ variant = 'secondary', size, className = '', ...p }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'ghost' | 'danger'; size?: 'sm' }) {
  return <button className={`btn btn-${variant} ${size === 'sm' ? 'btn-sm' : ''} ${className}`} {...p} />;
}

export function Card({ title, actions, children, className = '', pad = true }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string; pad?: boolean }) {
  return (
    <section className={`card ${className}`}>
      {(title || actions) && (
        <header className="card-head">
          <h2>{title}</h2>
          <div className="card-actions">{actions}</div>
        </header>
      )}
      <div className={pad ? 'card-body' : ''}>{children}</div>
    </section>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="page-head">
      <div>
        <h1>{title}</h1>
        {subtitle && <p className="muted">{subtitle}</p>}
      </div>
      {actions && <div className="row gap">{actions}</div>}
    </div>
  );
}

export function Stat({ label, value, hint, tone }: { label: string; value: ReactNode; hint?: ReactNode; tone?: 'good' | 'warn' | 'bad' }) {
  return (
    <div className={`stat ${tone ? 'stat-' + tone : ''}`}>
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {hint && <div className="stat-hint">{hint}</div>}
    </div>
  );
}

const TONES: Record<string, string> = {
  SUCCEEDED: 'good',
  CONNECTED: 'good',
  ACTIVE: 'good',
  MATCHED: 'good',
  FINALIZED: 'good',
  QUEUED: 'info',
  PENDING: 'info',
  RUNNING: 'info',
  WAITING_DEPENDENCY: 'info',
  SKIPPED: 'neutral',
  NOT_CONFIGURED: 'neutral',
  DRAFT: 'neutral',
  DUPLICATE: 'neutral',
  IGNORED: 'neutral',
  PAUSED: 'warn',
  CLOSING_MISMATCH: 'warn',
  FAILED: 'bad',
  DEAD: 'bad',
  ERROR: 'bad',
  MISMATCH: 'bad',
  DISABLED: 'bad',
  REJECTED: 'bad',
};
/** Status label in the current language; unknown statuses fall back to "Sentence case". */
export function statusLabel(status: string): string {
  const key = `common.status.${status}`;
  const s = t(key);
  return s !== key ? s : status.charAt(0) + status.slice(1).toLowerCase().replace(/_/g, ' ');
}

export function Badge({ status, label }: { status: string; label?: string }) {
  return (
    <span className={`badge badge-${TONES[status] ?? 'neutral'}`}>
      <span className="badge-dot" aria-hidden />
      {label ?? statusLabel(status)}
    </span>
  );
}

export function Field({ label, hint, children, error }: { label: string; hint?: ReactNode; children: ReactNode; error?: string | null }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint && <span className="field-hint">{hint}</span>}
      {error && <span className="field-error">{error}</span>}
    </label>
  );
}

export const Input = (p: InputHTMLAttributes<HTMLInputElement>) => <input className="input" {...p} />;

export function Select({ options, placeholder, className, ...p }: SelectHTMLAttributes<HTMLSelectElement> & { options: { value: string; label: string }[]; placeholder?: string }) {
  return (
    <select className={className ? `input ${className}` : 'input'} {...p}>
      {placeholder !== undefined && <option value="">{placeholder}</option>}
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

/** `hint` sits under the label (e.g. why the switch is disabled), never run into it. */
export function Toggle({ checked, onChange, label, disabled, hint }: { checked: boolean; onChange: (v: boolean) => void; label: ReactNode; disabled?: boolean; hint?: ReactNode }) {
  const control = (
    <label className={`toggle ${disabled ? 'disabled' : ''}`}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="toggle-track" />
      <span>{label}</span>
    </label>
  );
  if (!hint) return control;
  return (
    <div className="toggle-field">
      {control}
      <span className="field-hint">{hint}</span>
    </div>
  );
}

export function Alert({ tone = 'info', children }: { tone?: 'info' | 'warn' | 'bad' | 'good'; children: ReactNode }) {
  return <div className={`alert alert-${tone}`}>{children}</div>;
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <strong>{title}</strong>
      {children && <div className="muted">{children}</div>}
    </div>
  );
}

/**
 * Dialog behaviour shared by Drawer and Modal: Escape closes, focus moves into the dialog when it
 * opens and back to whatever opened it when it closes.
 */
function useDialog(open: boolean, onClose: () => void) {
  const ref = useRef<HTMLElement | null>(null);
  // Recorded while rendering, before a field inside the dialog can take focus (autoFocus).
  const openerRef = useRef<HTMLElement | null>(null);
  if (open && !openerRef.current) openerRef.current = document.activeElement as HTMLElement | null;
  if (!open) openerRef.current = null;
  useEffect(() => {
    if (!open) return;
    const opener = openerRef.current;
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    const first = ref.current?.querySelector<HTMLElement>('input,select,textarea,button:not([aria-label]),[href]');
    (first ?? ref.current)?.focus();
    return () => {
      window.removeEventListener('keydown', k);
      opener?.focus?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  return ref;
}

export function Drawer({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode }) {
  const ref = useDialog(open, onClose);
  if (!open) return null;
  return (
    <div className="overlay" onClick={onClose}>
      <aside ref={ref} tabIndex={-1} className="drawer" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label={typeof title === 'string' ? title : t('common.details')}>
        <header className="drawer-head">
          <h2>{title}</h2>
          <Button variant="ghost" onClick={onClose} aria-label={t('common.close')}>
            ✕
          </Button>
        </header>
        <div className="drawer-body">{children}</div>
      </aside>
    </div>
  );
}

export function Modal({ open, onClose, title, children, footer }: { open: boolean; onClose: () => void; title: string; children: ReactNode; footer?: ReactNode }) {
  const ref = useDialog(open, onClose);
  if (!open) return null;
  return (
    <div className="overlay center" onClick={onClose}>
      <div ref={ref as RefObject<HTMLDivElement>} tabIndex={-1} className="modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label={title}>
        <header className="drawer-head">
          <h2>{title}</h2>
        </header>
        <div className="modal-body">{children}</div>
        {footer && <footer className="modal-foot">{footer}</footer>}
      </div>
    </div>
  );
}

export function Pager({ page, total, pageSize, onPage }: { page: number; total: number; pageSize: number; onPage: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <div className="pager">
      <span className="muted">
        {total === 0 ? t('common.noRows') : t('common.rangeOf', { from: (page - 1) * pageSize + 1, to: Math.min(page * pageSize, total), total })}
      </span>
      <div className="row gap-sm">
        <Button size="sm" disabled={page <= 1} onClick={() => onPage(page - 1)}>
          {t('common.previous')}
        </Button>
        <Button size="sm" disabled={page >= pages} onClick={() => onPage(page + 1)}>
          {t('common.next')}
        </Button>
      </div>
    </div>
  );
}

export function Tabs({ tabs, active, onChange }: { tabs: { id: string; label: ReactNode }[]; active: string; onChange: (id: string) => void }) {
  return (
    <nav className="tabs" role="tablist">
      {tabs.map((t) => (
        <button key={t.id} role="tab" aria-selected={active === t.id} className={`tab ${active === t.id ? 'active' : ''}`} onClick={() => onChange(t.id)}>
          {t.label}
        </button>
      ))}
    </nav>
  );
}

export function Json({ value }: { value: unknown }) {
  return <pre className="json">{JSON.stringify(value, null, 2)}</pre>;
}

/** Entity names in the current language, e.g. ENTITY_LABEL.BILL. */
export const ENTITY_LABEL: Record<string, string> = new Proxy({} as Record<string, string>, {
  get: (_o, k) => (typeof k === 'string' ? t(`common.entity.${k}`) : undefined),
});

/**
 * Copies text and says so. Falls back to a hidden text area where the Clipboard API is missing
 * (plain http other than localhost); if both fail it asks the person to copy by hand.
 */
export function CopyButton({ text }: { text: string }) {
  const [state, setState] = useState<'idle' | 'done' | 'failed'>('idle');
  const copy = async () => {
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        ok = document.execCommand('copy');
      } catch {
        ok = false;
      }
      ta.remove();
    }
    setState(ok ? 'done' : 'failed');
    setTimeout(() => setState('idle'), 2500);
  };
  return (
    <Button size="sm" onClick={copy} aria-live="polite">
      {state === 'done' ? t('common.copied') : state === 'failed' ? t('common.copyFailed') : t('common.copy')}
    </Button>
  );
}
