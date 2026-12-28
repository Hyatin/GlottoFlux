// Test-only: six immutable 16-anchor templates from the reviewed F-B fixture.
import data from '../apps/web/public/F-B/book.json' with { type: 'json' };
import { mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
const dir = 'apps/web/public/F-C';
mkdirSync(dir, { recursive: true });
const hashes = [];
const m = data.manifest;
for (let n = 0; n < 6; n++) {
  const start = n * 16,
    end = start + 16;
  const inside = (x) => x.range.start >= start && x.range.end <= end;
  const reps = m.representations.filter(inside);
  const ids = new Set(reps.map((r) => r.id));
  assert(reps.length && reps.every((r) => !r.contextRanges.length));
  const anchors = m.anchors.slice(start, end);
  const text = [...data.texts[m.source.textRef]]
    .slice(anchors[0].sourceLocator.start, anchors.at(-1).sourceLocator.end)
    .join('');
  const body =
    JSON.stringify({
      manifest: {
        ...m,
        anchors,
        structures: m.structures.filter(inside),
        representations: reps,
        assets: m.assets.filter((a) => ids.has(a.representationId)),
      },
      texts: {
        ...Object.fromEntries(reps.map((r) => [r.textRef, data.texts[r.textRef]])),
        [m.source.textRef]: text,
      },
    }) + '\n';
  hashes.push('sha256:' + createHash('sha256').update(body).digest('hex'));
  writeFileSync(dir + '/' + n + '.json', body);
}
writeFileSync('apps/web/src/templates.json', JSON.stringify(hashes, null, 2) + '\n');
