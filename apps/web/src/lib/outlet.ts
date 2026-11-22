/**
 * The outlet picked in the header, remembered per person on this device. The API
 * client sends it as `x-outlet-id`; the server decides what that person may
 * actually see, so this is a preference, never a permission.
 */

let current: string | null = null; // outlet id, or null for "All outlets" / not chosen yet
const listeners = new Set<() => void>();

export const ALL_OUTLETS = "all";

export function selectedOutletHeader(): string | null {
  return current;
}

export function setSelectedOutlet(id: string | null) {
  if (id === current) return;
  current = id;
  for (const l of listeners) l();
}

export function subscribeOutlet(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

const key = (userId: string) => `oh.outlet.${userId}`;

export function rememberedOutlet(userId: string): string | null {
  try {
    return localStorage.getItem(key(userId));
  } catch {
    return null;
  }
}

export function rememberOutlet(userId: string, value: string) {
  try {
    localStorage.setItem(key(userId), value);
  } catch {
    // Private mode or storage blocked: the choice just won't survive a reload.
  }
}
