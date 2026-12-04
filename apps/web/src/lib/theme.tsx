import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';

export type ThemePref = 'light' | 'dark' | 'system';
const STORAGE_KEY = 'cw.theme';
const media = () => window.matchMedia('(prefers-color-scheme: dark)');

function readPref(): ThemePref {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    if (v === 'light' || v === 'dark' || v === 'system') return v;
  } catch {
    /* ignore */
  }
  return 'system';
}

function resolve(p: ThemePref): 'light' | 'dark' {
  return p === 'system' ? (media().matches ? 'dark' : 'light') : p;
}

function apply(p: ThemePref) {
  const r = resolve(p);
  document.documentElement.dataset.theme = r;
  document.documentElement.style.colorScheme = r;
}
// Applied before React renders to avoid a light flash in dark mode.
apply(readPref());

const Ctx = createContext<{ pref: ThemePref; resolved: 'light' | 'dark'; setPref: (p: ThemePref) => void } | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [pref, setPrefState] = useState<ThemePref>(readPref);
  const [resolved, setResolved] = useState(() => resolve(readPref()));
  const setPref = useCallback((p: ThemePref) => {
    try {
      localStorage.setItem(STORAGE_KEY, p);
    } catch {
      /* ignore */
    }
    setPrefState(p);
  }, []);
  useEffect(() => {
    apply(pref);
    setResolved(resolve(pref));
    if (pref !== 'system') return;
    const m = media();
    const on = () => {
      apply('system');
      setResolved(resolve('system'));
    };
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, [pref]);
  return <Ctx.Provider value={{ pref, resolved, setPref }}>{children}</Ctx.Provider>;
}

export function useTheme() {
  const c = useContext(Ctx);
  if (!c) throw new Error('useTheme outside ThemeProvider');
  return c;
}
