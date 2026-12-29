import { useState } from 'react';
import { account, exit, refresh } from './cloud.ts';
import { shelf, ownership, copyLocked, clearLocked, exportBook, type Summary } from './content.ts';
import { checkOwner, type Actions } from './ownership.tsx';

export function Deletion({ t, run, pause }: Actions) {
  const [rows, set] = useState<Summary[]>();
  const [saved, mark] = useState<string[]>([]);
  async function start() {
    checkOwner();
    const books = await shelf(account);
    mark([]);
    set(books);
    if (!books.length) await finish('empty', books);
  }
  async function finish(mode: 'empty' | 'transfer' | 'erase' | 'export', books: Summary[]) {
    const warning =
      mode === 'transfer'
        ? t('转入游客后，本机其他人也能查看这些书。', 'Guest copies are visible to other users here.')
        : mode === 'export'
          ? t('已确认所有下载完整并能打开？', 'Have you checked every download opens correctly?')
          : mode === 'erase'
            ? t(
                '永久删除本机私人原件，无法撤销！',
                'Permanently erase local originals. This cannot be undone!',
              )
            : '';
    if (
      !confirm(
        warning +
          ' ' +
          t(
            '确认删除账户和全部进度（含未同步记录）？',
            'Delete account and all progress including unsent changes?',
          ),
      )
    )
      return;
    await pause();
    await refresh();
    await ownership(async () => {
      checkOwner();
      if (mode === 'transfer') for (const x of books) await copyLocked(account, '', x.b);
      checkOwner();
      const key = 'gf-removing-' + account;
      localStorage.setItem(key, '1');
      try {
        await clearLocked(account, books);
        await exit(true);
      } catch (e) {
        localStorage.removeItem(key);
        throw e;
      }
    });
  }
  if (!rows?.length)
    return (
      <button className="danger" aria-label="Delete" onClick={() => run(start)}>
        {t('删除账户', 'Delete account')}
      </button>
    );
  return (
    <section>
      <h3>
        {t('本机私人书籍', 'Private books here')} · {rows.length}
      </h3>
      <p>
        {t(
          '请先备份。转入游客只复制书籍，不覆盖已有书籍或迁入进度。每项选择均先清除本机账户原件，再删除服务端账户。即使网络失败，本机操作仍生效，重新登录即可重试。其他离线设备不会被远程擦除。',
          'Back up first. Guest transfer copies books only, without replacing existing books or moving progress. All choices remove local account originals before server deletion. Local changes persist if the network fails. Sign in again to retry. Other offline devices are not wiped.',
        )}
      </p>
      {rows.map((x) => (
        <button
          key={x.b}
          aria-label="Download backup"
          onClick={() =>
            run(async () => {
              const link = document.createElement('a');
              link.href = URL.createObjectURL(await exportBook(account, x.b));
              link.download = x.b + '.gflux';
              link.click();
              setTimeout(() => URL.revokeObjectURL(link.href), 30000);
              mark((old) => [...new Set([...old, x.b])]);
            })
          }
        >
          {t('导出', 'Export')} · {x.title}
        </button>
      ))}
      <button
        aria-label="After export"
        disabled={saved.length !== rows.length}
        onClick={() => run(() => finish('export', rows))}
      >
        {t('已核实全部备份，继续删除', 'Backups verified, continue deletion')}
      </button>
      <button aria-label="Transfer to guest" onClick={() => run(() => finish('transfer', rows))}>
        {t('转入本机游客后删除账户', 'Transfer to guest and delete account')}
      </button>
      <button className="danger" aria-label="Erase local" onClick={() => run(() => finish('erase', rows))}>
        {t('同时永久删除本机书库', 'Delete account and local library')}
      </button>
      <button aria-label="Cancel deletion" onClick={() => set(undefined)}>
        {t('取消', 'Cancel')}
      </button>
    </section>
  );
}
