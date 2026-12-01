import { readdirSync } from 'node:fs';

/**
 * The entry of `entries` named `name`: the exact name when present, otherwise an entry differing
 * only in letter case, otherwise undefined.
 */
export function matchEntry(entries: readonly string[], name: string): string | undefined {
  if (entries.includes(name)) return name;
  const lower = name.toLowerCase();
  return entries.find((entry) => entry.toLowerCase() === lower);
}

/**
 * The directory entry of parent named `name` (see matchEntry). Comparing real entry names keeps
 * lookups case-sensitive on case-insensitive file systems, so every platform resolves the same
 * names. Throws when parent cannot be listed.
 */
export function entryNamed(parent: string, name: string): string | undefined {
  return matchEntry(readdirSync(parent), name);
}
