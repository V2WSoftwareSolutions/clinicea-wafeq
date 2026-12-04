import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { common } from './common';
import { audit } from './pages/audit';
import { monitor } from './pages/monitor';
import { overview } from './pages/overview';
import { reconciliation } from './pages/reconciliation';
import { tenantDetail } from './pages/tenantDetail';
import { tenants } from './pages/tenants';
import { users } from './pages/users';

export type Lang = 'en' | 'ar';
export type Dict = Record<string, string>;
/** Each module owns one namespace: keys are written without it and looked up as "<ns>.<key>". */
export interface Messages {
  en: Dict;
  ar: Dict;
}

const MODULES: Record<string, Messages> = { common, overview, tenants, tenantDetail, monitor, reconciliation, users, audit };

function flatten(lang: Lang): Dict {
  const out: Dict = {};
  for (const [ns, m] of Object.entries(MODULES)) for (const [k, v] of Object.entries(m[lang])) out[`${ns}.${k}`] = v;
  return out;
}
const DICTS: Record<Lang, Dict> = { en: flatten('en'), ar: flatten('ar') };

const STORAGE_KEY = 'cw.lang';
/** Language currently shown; read by the plain formatting helpers in lib/api.ts. */
export let currentLang: Lang = initialLang();

function initialLang(): Lang {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'en' || saved === 'ar') return saved;
  } catch {
    /* storage unavailable */
  }
  return typeof navigator !== 'undefined' && navigator.language?.toLowerCase().startsWith('ar') ? 'ar' : 'en';
}

function applyToDocument(lang: Lang) {
  document.documentElement.lang = lang;
  document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
}
applyToDocument(currentLang);

export type TFn = (key: string, vars?: Record<string, string | number>) => string;

/** Translate outside React (the language at call time). Falls back to English, then the key. */
export const t: TFn = (key, vars) => {
  let s = DICTS[currentLang][key] ?? DICTS.en[key] ?? key;
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v));
  return s;
};

interface I18nState {
  lang: Lang;
  dir: 'ltr' | 'rtl';
  setLang: (l: Lang) => void;
  t: TFn;
}
const Ctx = createContext<I18nState | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(currentLang);
  const setLang = useCallback((l: Lang) => {
    currentLang = l;
    applyToDocument(l);
    try {
      localStorage.setItem(STORAGE_KEY, l);
    } catch {
      /* ignore */
    }
    setLangState(l);
  }, []);
  useEffect(() => applyToDocument(lang), [lang]);
  // `lang` in the deps gives consumers a new `t` so they re-render on a switch.
  const value = useMemo<I18nState>(() => ({ lang, dir: lang === 'ar' ? 'rtl' : 'ltr', setLang, t: (k, v) => t(k, v) }), [lang, setLang]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useI18n() {
  const c = useContext(Ctx);
  if (!c) throw new Error('useI18n outside I18nProvider');
  return c;
}

/** Shorthand: const t = useT('monitor'); t('title') looks up "monitor.title" (or a full "common.x" key). */
export function useT(ns?: string): TFn {
  const { t: base } = useI18n();
  return useCallback<TFn>((key, vars) => (ns && !(key.split('.')[0]! in MODULES) ? base(`${ns}.${key}`, vars) : base(key, vars)), [base, ns]);
}
