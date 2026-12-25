/**
 * In-memory copy of the first page of each list, so returning to a page shows its last known
 * rows at once while the hook refreshes them from the server. The server stays authoritative.
 *
 * - Keys include the organization, so one organization's rows are never shown in another.
 * - AuthContext empties it when the session ends or the signed-in user changes (conversations
 *   are private to their creator). Nothing is written to browser storage.
 * - A change (upload, rename, delete, ...) drops the affected lists. A response requested
 *   before a drop is not stored (see `version`), so it cannot bring back old rows.
 */

export const LIST_CACHE_MAX_AGE_MS = 5 * 60 * 1000;

const entries = new Map();
let version = 0;

export const listKey = (kind, organizationId, params = {}) => `${kind}:${organizationId}:${JSON.stringify(params)}`;

/** Take this before requesting a list and pass it to writeList(). */
export const listCacheVersion = () => version;

export function readList(key) {
  const entry = entries.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > LIST_CACHE_MAX_AGE_MS) {
    entries.delete(key);
    return null;
  }
  return entry.value;
}

export function writeList(key, value, requestedAtVersion) {
  if (requestedAtVersion === version) entries.set(key, { value, at: Date.now() });
}

/** Forget every list of one kind ('documents' | 'conversations'), in all organizations. */
export function dropLists(kind) {
  version += 1;
  for (const key of [...entries.keys()]) if (key.startsWith(`${kind}:`)) entries.delete(key);
}

export function clearListCache() {
  version += 1;
  entries.clear();
}
