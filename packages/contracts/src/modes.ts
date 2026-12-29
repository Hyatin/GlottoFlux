import type { Policy } from './model.ts';
import { only, opaque, requireField, safePolicy, uint } from './stamp.ts';
export type SavedMode = { id: string; name: string; policy: Policy };
export type Modes = { version: 1; items: SavedMode[]; hidden: number[]; stars: string[] };
export function checkModes(x: Modes) {
  only(x, 'version items hidden stars');
  requireField(
    x.version === 1 &&
      Array.isArray(x.items) &&
      x.items.length <= 32 &&
      Array.isArray(x.hidden) &&
      x.hidden.length <= 8 &&
      Array.isArray(x.stars) &&
      x.stars.length <= 40,
  );
  const ids = new Set(Array.from({ length: 8 }, (_, i) => String(i)));
  for (const m of x.items) {
    only(m, 'id name policy');
    requireField(
      opaque(m.id) &&
        !ids.has(m.id) &&
        typeof m.name === 'string' &&
        m.name.trim().length > 0 &&
        m.name.length <= 40 &&
        !/[\p{Cc}]/u.test(m.name),
    );
    safePolicy(m.policy);
    ids.add(m.id);
  }
  for (const i of x.hidden) uint(i, 7);
  for (const i of x.stars) requireField(ids.has(i));
  requireField(new Set(x.stars).size === x.stars.length && new Set(x.hidden).size === x.hidden.length);
  requireField(new TextEncoder().encode(JSON.stringify(x)).length <= 60000);
  return x;
}
