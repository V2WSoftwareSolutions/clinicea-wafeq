import { useEffect } from 'react';

/**
 * Forms with edits not saved yet. Leaving the tab, switching language (which re-renders the whole
 * app) or closing the page asks first. Forms register with useUnsaved(key, dirty).
 */
const unsaved = new Set<string>();

export function useUnsaved(key: string, dirty: boolean) {
  useEffect(() => {
    if (dirty) unsaved.add(key);
    else unsaved.delete(key);
    return () => void unsaved.delete(key);
  }, [key, dirty]);
}

export function hasUnsaved() {
  return unsaved.size > 0;
}

/** True when there is nothing unsaved, or the person agreed to drop it. */
export function okToLeave(message: string) {
  if (!unsaved.size || confirm(message)) {
    unsaved.clear();
    return true;
  }
  return false;
}
