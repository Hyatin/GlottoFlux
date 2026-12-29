import { randomUUID, createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { canonical } from '@glottoflux/contracts';
import { resolve } from 'node:path';
const dir = process.argv[2];
if (!dir) throw Error('Provide an empty local output directory');
const digest = (x) => 'sha256:' + createHash('sha256').update(x).digest('hex');
for (const id of ['F-A', 'F-B']) {
  const root = 'apps/web/public/' + id;
  const book = JSON.parse(await readFile(root + '/book.json', 'utf8')),
    m = book.manifest;
  const ref = m.source.textRef;
  book.texts[ref] += '\nGF_PRIVATE_CANARY_7824';
  m.source.digest = digest(book.texts[ref]);
  m.content.manifestDigest = '';
  m.content.manifestDigest = digest(canonical(m));
  const parts = await Promise.all(m.assets.map((a) => readFile(root + '/' + a.id + '.flac')));
  const h = {
    format: 1,
    b: randomUUID(),
    edition: randomUUID(),
    media: randomUUID(),
    title: 'Private ' + id,
    author: 'GlottoFlux',
    book,
    lengths: parts.map((p) => p.length),
  };
  async function generate(name, header, files) {
    const text = Buffer.from(JSON.stringify(header)),
      size = Buffer.alloc(4);
    size.writeUInt32BE(text.length);
    await writeFile(resolve(dir, name + '.gflux'), Buffer.concat([size, text, ...files]), { flag: 'wx' });
  }
  await generate(id, h, parts);
  if (id === 'F-A') {
    await generate('text', { ...h, lengths: h.lengths.map(() => 0) }, []);
    await generate('partial', { ...h, lengths: h.lengths.map((n, i) => (i ? 0 : n)) }, [parts[0]]);
    await generate('edition', { ...h, edition: randomUUID() }, parts);
    await generate('voice', { ...h, media: randomUUID() }, parts);
    await generate('bad', { ...h, title: '../escape' }, parts);
    parts[0][20] ^= 1;
    await generate('damaged', h, parts);
  }
}
