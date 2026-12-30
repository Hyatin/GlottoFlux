import { sha256Text, type SpeechBook } from '@glottoflux/adapters';
import type { Book, Range, Checkpoint, Input } from '@glottoflux/contracts';
import hashes from './templates.json';

const windows = new WeakMap<Book, (positions: number[]) => Promise<void>>();
const width = 16;
export async function windowFor(book: Book, c: Checkpoint, input?: Input) {
  const load = windows.get(book);
  if (!load) return;
  const target = input?.kind === 'seek_explicit' ? input.ordinal : c.storyCursor;
  await load([target, target - width, target + width, c.storyCursor, c.cycle?.range.start ?? c.storyCursor]);
}
export async function paged(size: number) {
  if (size !== 10000 && size !== 100000) throw Error('BAD_DIRECTORY');
  const bookId = 'F-C-' + size,
    id = bookId + '-1';
  const manifestDigest = await sha256Text(JSON.stringify({ id, width, hashes }));
  const cache = new Map<number, SpeechBook>();
  const range = (start: number, end: number) => ({ contentVersionId: id, start, end });
  async function page(index: number) {
    const template = index % hashes.length;
    const response = await fetch('./F-C/' + template + '.json', { signal: AbortSignal.timeout(6000) });
    if (!response.ok) throw Error('PAGE_MISSING');
    const raw = await response.text();
    if ((await sha256Text(raw)) !== hashes[template]) throw Error('PAGE_DIGEST');
    const source: SpeechBook = JSON.parse(raw);
    const m = source.manifest,
      start = index * width,
      delta = start - template * width;
    const shift = (r: Range) => range(r.start + delta, r.end + delta);
    const key = (s: string) => index + '~' + s;
    const chapterId = key('chapter');
    return {
      texts: source.texts,
      manifest: {
        ...m,
        content: { ...m.content, id, bookId, manifestDigest, anchorCount: size },
        context: { ...m.context, id, bookId, contentVersionId: id },
        anchors: m.anchors.map((a) => ({ ...a, id: key(a.id), chapterId, ordinal: a.ordinal + delta })),
        structures: [
          { id: chapterId, kind: 'chapter' as const, range: range(start, start + width) },
          ...m.structures.map((x) => ({ ...x, id: key(x.id), range: shift(x.range) })),
        ],
        representations: m.representations.map((r) => ({
          ...r,
          id: key(r.id),
          range: shift(r.range),
          spans: r.spans.map((s) => ({ ...s, range: shift(s.range) })),
        })),
        assets: m.assets.map((a) => ({
          ...a,
          id: key(a.id),
          representationId: key(a.representationId),
          contentVersionId: id,
          boundaries: a.boundaries.map((x) => ({ ...x, ordinal: x.ordinal + delta })),
        })),
      },
    } satisfies SpeechBook;
  }
  const root = await page(0);
  const out: SpeechBook = { manifest: { ...root.manifest }, texts: {} };
  cache.set(0, root);
  let previous = '';
  const load = async (positions: number[]) => {
    const indexes = [
      ...new Set(positions.map((i) => Math.floor(Math.min(size - 1, Math.max(i, 0)) / width))),
    ].sort((a, b) => a - b);
    const stamp = indexes.join();
    if (previous === stamp) return;
    const next = new Map<number, SpeechBook>();
    for (const k of indexes) next.set(k, cache.get(k) ?? (await page(k)));
    const pages = [...next.values()];
    let source = '';
    const anchors = pages.flatMap((p) => {
      const m = p.manifest,
        off = [...source].length - m.anchors[0]!.sourceLocator.start;
      source += p.texts[m.source.textRef]!;
      return m.anchors.map((a) => ({
        ...a,
        sourceLocator: {
          ...a.sourceLocator,
          start: a.sourceLocator.start + off,
          end: a.sourceLocator.end + off,
        },
      }));
    });
    Object.assign(out.manifest, {
      anchors,
      structures: pages.flatMap((p) => p.manifest.structures),
      representations: pages.flatMap((p) => p.manifest.representations),
      assets: pages.flatMap((p) => p.manifest.assets),
    });
    Object.assign(out, {
      texts: Object.assign({}, ...pages.map((p) => p.texts), { [out.manifest.source.textRef]: source }),
    });
    cache.clear();
    next.forEach((v, k) => cache.set(k, v));
    previous = stamp;
  };
  windows.set(out.manifest, load);
  await load([0, width]);
  return out;
}
