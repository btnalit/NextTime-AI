import { type AuditEntry, auditEntryFromHash, auditHref } from './audit.js';

/**
 * lib/saved-audit-filters (console batch 9d): sets of audit filters a person named and kept, in
 * this browser only. Each is the address of the filtered list, so opening one is following a link.
 *
 * `localStorage` is shared by everyone who uses this browser (legacy 1024), so a set belongs to
 * the Principal that kept it — one person in one workspace, which is also where its ids mean
 * something — and is read for that Principal only. It holds filters, never a row of the audit.
 */
const STORAGE_KEY = 'nexttime.audit.filters';
/** Per Principal; the oldest gives way. */
export const SAVED_FILTERS_MAX = 12;
export const SAVED_FILTER_NAME_MAX = 40;

export interface SavedAuditFilter {
  readonly name: string;
  readonly href: string;
}

type Stored = Readonly<Record<string, readonly SavedAuditFilter[]>>;

function readStored(): Stored {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null');
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).map(([owner, sets]) => [
        owner,
        Array.isArray(sets) ? sets.flatMap(readSet) : [],
      ]),
    );
  } catch {
    return {};
  }
}

/** A kept set, its address rebuilt from the filters it names: whatever else storage holds there,
 *  the link goes to the audit page. */
function readSet(value: unknown): SavedAuditFilter[] {
  if (typeof value !== 'object' || value === null) return [];
  const { name, href } = value as Record<string, unknown>;
  if (typeof name !== 'string' || name === '' || typeof href !== 'string') return [];
  return [{ name, href: auditHref(auditEntryFromHash(href)) }];
}

export function loadSavedAuditFilters(principalId: string): readonly SavedAuditFilter[] {
  const stored = readStored();
  return Object.hasOwn(stored, principalId) ? (stored[principalId] ?? []) : [];
}

function store(principalId: string, sets: readonly SavedAuditFilter[]): boolean {
  try {
    const next = { ...readStored(), [principalId]: sets };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    return true;
  } catch {
    return false;
  }
}

/** Keeps `entry`'s filters under `name`, replacing the set of that name; `false` when this browser
 *  does not store anything. */
export function saveAuditFilter(principalId: string, name: string, entry: AuditEntry): boolean {
  const others = loadSavedAuditFilters(principalId).filter((set) => set.name !== name);
  return store(
    principalId,
    [...others, { name, href: auditHref(entry) }].slice(-SAVED_FILTERS_MAX),
  );
}

export function removeSavedAuditFilter(principalId: string, name: string): boolean {
  return store(
    principalId,
    loadSavedAuditFilters(principalId).filter((set) => set.name !== name),
  );
}
