import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';

/** Loads JSON from the backend; reloads when the path changes, optionally on an interval. */
export function useApi<T>(path: string | null, opts: { refreshMs?: number } = {}) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(!!path);
  const seq = useRef(0);

  const load = useCallback(async () => {
    if (!path) return;
    const n = ++seq.current;
    setLoading(true);
    try {
      const d = await api<T>(path);
      if (n === seq.current) {
        setData(d);
        setError(null);
      }
    } catch (e) {
      if (n === seq.current) setError((e as Error).message);
    } finally {
      if (n === seq.current) setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    // Nothing to show (e.g. a drawer closed): forget the old record, so the next one never opens
    // with the previous record's details and buttons for a moment.
    if (!path) {
      seq.current++;
      setData(null);
      setError(null);
      setLoading(false);
      return;
    }
    load();
    if (!opts.refreshMs) return;
    // Polling pauses while the browser tab is hidden (no wasted calls, and an idle tab does not keep
    // the session alive forever) and catches up as soon as it is shown again.
    const t = setInterval(() => !document.hidden && load(), opts.refreshMs);
    const onShow = () => !document.hidden && load();
    document.addEventListener('visibilitychange', onShow);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', onShow);
    };
  }, [load, path, opts.refreshMs]);

  return { data, error, loading, reload: load, setData };
}

/** Runs an action, tracking busy state and the error message. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async <R,>(fn: () => Promise<R>): Promise<R | undefined> => {
    setBusy(true);
    setError(null);
    try {
      return await fn();
    } catch (e) {
      setError((e as Error).message);
      return undefined;
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, run, setError };
}
