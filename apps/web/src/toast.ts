import { useSyncExternalStore } from "react";

export type Toast = { id: number; text: string; action?: { label: string; onSelect: () => void } };

let toasts: Toast[] = [];
let nextId = 1;
const listeners = new Set<() => void>();

function set(next: Toast[]) {
  toasts = next;
  for (const listener of listeners) {
    listener();
  }
}

export const dismissToast = (id: number) => set(toasts.filter((toast) => toast.id !== id));

export function showToast(text: string, action?: Toast["action"]) {
  const id = nextId++;
  set([...toasts, { id, text, ...(action && { action }) }]);
  setTimeout(() => dismissToast(id), action ? 8000 : 5000);
}

export const useToasts = () =>
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => toasts,
  );
