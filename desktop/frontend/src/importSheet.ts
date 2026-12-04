import { useSyncExternalStore } from 'react';

// The import page opens from the menu bar, Settings, a native event and MCP.
let open = false;
const listeners = new Set<() => void>();
const change = (next: boolean) => { if (open !== next) { open = next; listeners.forEach(listener => listener()); } };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export const importSheet = { get: () => open, open: () => change(true), close: () => change(false) };
export const useImportSheet = () => useSyncExternalStore(subscribe, importSheet.get);
