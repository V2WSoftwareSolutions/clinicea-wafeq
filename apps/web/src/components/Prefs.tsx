import { okToLeave } from '../lib/unsaved';
import type { ReactElement } from 'react';
import { useT, useI18n } from '../i18n';
import { useTheme, type ThemePref } from '../lib/theme';

/** One button: shows the other language's name in its own script, so either reader can find it. */
export function LangSwitch() {
  const { lang, setLang } = useI18n();
  const t = useT('common');
  const other = lang === 'ar' ? 'en' : 'ar';
  return (
    <button type="button" className="pref-btn" lang={other} onClick={() => okToLeave(t('common.unsavedConfirm')) && setLang(other)} aria-label={t('lang.label')}>
      {t('lang.switchTo')}
    </button>
  );
}

const ICONS: Record<ThemePref, ReactElement> = {
  light: (
    <svg viewBox="0 0 20 20" aria-hidden>
      <circle cx="10" cy="10" r="3.6" />
      <path d="M10 1.8v2.1M10 16.1v2.1M1.8 10h2.1M16.1 10h2.1M4.2 4.2l1.5 1.5M14.3 14.3l1.5 1.5M4.2 15.8l1.5-1.5M14.3 5.7l1.5-1.5" />
    </svg>
  ),
  dark: (
    <svg viewBox="0 0 20 20" aria-hidden>
      <path d="M16.5 12.6A7 7 0 0 1 7.4 3.5a7 7 0 1 0 9.1 9.1Z" />
    </svg>
  ),
  system: (
    <svg viewBox="0 0 20 20" aria-hidden>
      <rect x="2.5" y="3.5" width="15" height="10" rx="1.6" />
      <path d="M7 17h6M10 13.5V17" />
    </svg>
  ),
};

/** Three-way segmented control: light, dark, follow the device. */
export function ThemeSwitch() {
  const { pref, setPref } = useTheme();
  const t = useT('common');
  return (
    <div className="segmented" role="radiogroup" aria-label={t('theme.label')}>
      {(['light', 'dark', 'system'] as ThemePref[]).map((p) => (
        <button key={p} type="button" role="radio" aria-checked={pref === p} title={t(`theme.${p}`)} aria-label={t(`theme.${p}`)} className={pref === p ? 'on' : ''} onClick={() => setPref(p)}>
          {ICONS[p]}
        </button>
      ))}
    </div>
  );
}

/** The brand mark: two ledger lines joined, the sync made visible. Mirrors in RTL with the reading direction. */
export function BrandMark({ size = 28 }: { size?: number }) {
  return (
    <span className="brand-mark" style={{ width: size, height: size }}>
      <svg viewBox="0 0 28 28" aria-hidden>
        <path d="M7 10h9.5M7 18h9.5" className="bm-lines" />
        <path d="M16.5 10a4 4 0 0 1 0 8" className="bm-join" />
        <circle cx="20.5" cy="14" r="1.9" className="bm-dot" />
      </svg>
    </span>
  );
}
