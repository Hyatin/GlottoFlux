import { useEffect, useState } from 'react';
import { opaque } from '@glottoflux/contracts';
import { account, profile, beforeLeave } from './cloud.ts';
import { shelf, importBook, exportBook, removeBook, removeAudio, type Summary } from './content.ts';
export const privateKey = 'gf-private-' + account;
export const selected = sessionStorage.getItem(privateKey);
export function PrivateShelf({
  query = '',
  stars = false,
  t,
  pause,
}: {
  query?: string;
  stars?: boolean;
  pause: () => Promise<void>;
  t: (z: string, e: string) => string;
}) {
  const [items, set] = useState<Summary[]>([]),
    [message, show] = useState('');
  useEffect(() => {
    void shelf(account)
      .then(set)
      .catch(() => show('STORAGE_UNAVAILABLE'));
  }, []);
  const run = async (fn: () => Promise<void>) => {
    try {
      show('');
      await fn();
      set(await shelf(account));
    } catch (e) {
      show(String(e));
    }
  };
  const choose = async (b: string) => {
    await pause();
    await beforeLeave();
    sessionStorage.setItem(privateKey, b);
    location.href = './';
  };
  return (
    <details open={location.hash === '#library'} className="private-shelf">
      <summary>{t('本机私人书库', 'Private library')}</summary>
      <p>
        {t(
          '登录不会备份小说和音频。浏览器清理可能导致丢失，请先导出 .gflux。删除账户前请另存私人书籍。',
          'Signing in does not back up books or audio. Export .gflux before clearing storage or deleting your account.',
        )}
      </p>
      <label>
        {t('导入或重新关联', 'Import or reconnect')}
        <input
          type="file"
          aria-label="Import package"
          accept=".gflux"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file)
              void run(async () => {
                await pause();
                const id = await importBook(account, file);
                if (selected === id) location.reload();
              });
          }}
        />
      </label>
      {items
        .filter(
          (x) =>
            x.title.toLowerCase().includes(query.toLowerCase()) &&
            (!stars || localStorage.getItem('glottoflux.star.' + account + '.' + x.b)),
        )
        .map((x) => (
          <section key={x.b}>
            <b>{x.title}</b> · {x.available}/{x.count}
            <div>
              <button aria-label="Open private" onClick={() => run(() => choose(x.b))}>
                {t('继续收听', 'Resume')}
              </button>
              <button
                aria-label="Export package"
                onClick={() =>
                  run(async () => {
                    const a = document.createElement('a');
                    a.href = URL.createObjectURL(await exportBook(account, x.b));
                    a.download = 'GlottoFlux.gflux';
                    a.click();
                    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
                  })
                }
              >
                {t('导出', 'Export')}
              </button>
              {['audio', 'book'].map((k) => (
                <button
                  key={k}
                  aria-label={'Delete ' + k}
                  onClick={() =>
                    confirm(
                      t('仅删除本机资源，确认已有备份？', 'Delete locally? Confirm you have a backup.'),
                    ) &&
                    run(async () => {
                      if (selected === x.b) await pause();
                      await (k === 'audio' ? removeAudio : removeBook)(account, x.b);
                      if (selected === x.b) {
                        sessionStorage.removeItem(privateKey);
                        location.href = './';
                      }
                    })
                  }
                >
                  {k === 'audio' ? t('删除语音', 'Remove audio') : t('删除本书', 'Remove book')}
                </button>
              ))}
            </div>
          </section>
        ))}
      {profile?.books
        .filter((h) => opaque(h.b) && !items.some((i) => i.b === h.b))
        .map((h) => (
          <p key={h.b}>
            {h.b.slice(0, 8)} · A{h.cursor} ·{' '}
            {t('本地缺书，请导入原包', 'Missing locally. Import the original package.')}
          </p>
        ))}
      {message && (
        <p role="alert">
          {message} · {t('检查版本、完整性与剩余空间', 'Check version, integrity and storage quota')}
        </p>
      )}
    </details>
  );
}
