import { useState } from 'react';
import { account, profile, upload, offlineAccess, api } from './cloud.ts';
import { LocalPrivateSource, copyLocked, ownership, shelf, type Summary } from './content.ts';
import { Library } from './database.ts';

export type Actions = {
  t: (zh: string, en: string) => string;
  run: (task: () => Promise<unknown>) => Promise<void>;
  pause: () => Promise<void>;
};
export function checkOwner() {
  if (
    !account ||
    localStorage.getItem('gf-removing-' + account) ||
    sessionStorage.getItem('gf-account') !== account
  )
    throw Error('IDENTITY');
}

async function library(owner: string, b: string) {
  const src = new LocalPrivateSource(owner, b);
  const data = await src.read();
  return Library.connect(data.manifest, owner, true, src.identity);
}
function srcIdentity({ b, edition, media }: Summary) {
  return { b, edition, media };
}
async function inspect(row: Summary) {
  const src = await library('', row.b);
  try {
    const info = await src.info();
    const remote = profile?.books.find((x) => x.b === row.b);
    const dst = await Library.connect(src.book, account, true, srcIdentity(row));
    try {
      const local = await dst.info();
      return {
        ...row,
        guest: info?.state.cp.storyCursor,
        current: local?.state.cp.storyCursor ?? remote?.cursor,
        mismatch: remote && remote.edition !== row.edition,
      };
    } catch (e) {
      if (!String(e).includes('EDITION_MISMATCH')) throw e;
      return { ...row, guest: info?.state.cp.storyCursor, current: remote?.cursor, mismatch: true };
    } finally {
      dst.close();
    }
  } finally {
    src.close();
  }
}

async function migrate(row: Awaited<ReturnType<typeof inspect>>) {
  let copyOnly = row.current !== undefined;
  if (!copyOnly)
    try {
      const remote = await api<{ stamp?: { edition: string } }>('pull', { b: row.b });
      if (remote.stamp && remote.stamp.edition !== row.edition) throw Error('EDITION_MISMATCH');
      copyOnly = !!remote.stamp;
    } catch (e) {
      if (!offlineAccess(e)) throw e;
      copyOnly = true;
    }
  const dst = await ownership(async () => {
    checkOwner();
    const current = await inspect(row);
    if (current.mismatch) throw Error('EDITION_MISMATCH');
    await copyLocked('', account, row.b);
    if (copyOnly || current.current !== undefined) return;
    const guest = await library('', row.b);
    try {
      const info = await guest.info();
      if (!info) return;
      const target = await library(account, row.b);
      try {
        checkOwner();
        await target.adopt(guest.stamp(info.state), info.h.counters);
        return target;
      } catch (e) {
        target.close();
        throw e;
      }
    } finally {
      guest.close();
    }
  });
  if (dst) {
    try {
      checkOwner();
      await upload(dst, true);
    } finally {
      dst.close();
    }
  }
}
export function GuestImport({ t, run, pause }: Actions) {
  const [rows, list] = useState<Awaited<ReturnType<typeof inspect>>[]>([]);
  const [ids, select] = useState<string[]>([]);
  const [result, note] = useState('');
  async function load() {
    checkOwner();
    const all = [];
    for (const row of await shelf('')) all.push(await inspect(row));
    list(all);
    select([]);
    note(all.length ? '' : t('没有游客私人书籍', 'No private guest books'));
  }
  return (
    <section>
      <button aria-label="Guest library" onClick={() => run(load)}>
        {t('查看本机游客私人书籍', 'Browse local guest books')}
      </button>
      {!!rows.length && (
        <>
          <p>
            {t(
              '仅在本机复制，保留游客原件。无账户记录时迁入进度、策略和时长并尝试同步。已有记录只补齐相同内容。离线仅复制书，联网后请先重试迁入再打开。',
              'Copies stay on this device. Guest originals remain. Import and sync position, policy and time only for new journeys. Existing progress wins. Offline copies books only. Retry online before opening.',
            )}
          </p>
          {rows.map((x) => (
            <label key={x.b} className="guest-choice" id={'choice-' + x.b}>
              <input
                aria-label="Select guest"
                aria-labelledby={'choice-' + x.b}
                type="checkbox"
                disabled={!!x.mismatch}
                checked={ids.includes(x.b)}
                onChange={(e) => select(e.target.checked ? [...ids, x.b] : ids.filter((i) => i !== x.b))}
              />
              {x.title} · {t('游客', 'Guest')} {x.guest ?? '—'} · {t('账户', 'Account')}{' '}
              {x.mismatch
                ? t('版本冲突', 'Edition mismatch')
                : (x.current ?? (profile ? t('无', 'None') : '?'))}
            </label>
          ))}
          <button
            aria-label="Copy selected"
            disabled={!ids.length}
            onClick={() =>
              run(async () => {
                if (!confirm(t('复制所选书籍并迁入新进度？', 'Copy selected books and import new progress?')))
                  return;
                await pause();
                note(
                  t(
                    '如中断可重试。已复制的书籍保留，未确认进度留在本机。',
                    'Retry if interrupted. Copies and pending changes stay here.',
                  ),
                );
                for (const row of rows) if (ids.includes(row.b)) await migrate(row);
                list([]);
                select([]);
                location.reload();
              })
            }
          >
            {t('迁入所选', 'Import selected')}
          </button>
          <button
            onClick={() => {
              list([]);
              select([]);
            }}
          >
            {t('取消', 'Cancel')}
          </button>
        </>
      )}
      <small role="status">{result}</small>
    </section>
  );
}
