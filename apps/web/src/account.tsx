import { Deletion } from './deletion.tsx';
import { GuestImport } from './ownership.tsx';
import { PrivateShelf, privateKey, selected } from './private.tsx';
import { useRef, useState } from 'react';
import {
  beforeLeave,
  account,
  api,
  auth,
  exit,
  migrateGuest,
  profile,
  refresh,
  save,
  preference,
} from './cloud.ts';
import type { Book, Policy } from '@glottoflux/contracts';
type T = (z: string, e: string) => string;
export function Scopes({
  t,
  b,
  p,
  set,
  invalid,
}: {
  t: T;
  b: string;
  p: Policy;
  set: (p: Policy) => void;
  invalid: boolean;
}) {
  const [msg, note] = useState('');
  if (!account) return null;
  return (
    <div className="scopes">
      {[b, 'default'].map((k) => {
        const label = k === b ? t('本书', 'book') : t('账户默认', 'default');
        return (
          <div key={k}>
            <button
              disabled={invalid}
              aria-label={'Save ' + k}
              onClick={() =>
                save(k, p)
                  .then(() => note(t('已保存', 'Saved') + ' · ' + label))
                  .catch((e) => note(String(e)))
              }
            >
              {t('保存为', 'Save as ')}
              {label}
            </button>
            <button
              aria-label={'Restore ' + k}
              disabled={!preference(k)}
              onClick={() => {
                set(preference(k)!);
                note(t('草稿已恢复，请应用', 'Draft restored · Apply to play'));
              }}
            >
              {t('恢复', 'Restore ')}
              {label}
            </button>
          </div>
        );
      })}
      <small role="status">{msg}</small>
    </div>
  );
}
export function Account({
  t,
  status,
  book,
  pause,
}: {
  pause: () => Promise<void>;
  t: T;
  status: string;
  book: Book | undefined;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [epoch, reset] = useState(0);
  const [error, warn] = useState('');
  const [, update] = useState(0);
  const [busy, wait] = useState(false);
  const name = useRef<HTMLInputElement>(null),
    pw = useRef<HTMLInputElement>(null);
  async function run(task: () => Promise<unknown>) {
    wait(true);
    warn('');
    try {
      if ((await task()) === 'IMPORTED') warn(t('已迁入，无需重复操作', 'Already imported'));
      update((x) => x + 1);
    } catch (e) {
      const code = String(e);
      const hint = code.includes('QuotaExceededError')
        ? t('空间不足，请备份后释放空间再试。', 'Storage full. Back up files and free space before retrying.')
        : code.includes('LOCAL_CONFLICT')
          ? t(
              '目标已有不同资源。原件未清除，请先分别导出。',
              'Different destination copy. Originals retained. Export both first.',
            )
          : code.includes('EDITION_MISMATCH')
            ? t('版本不同，无法套用进度。', 'Different edition. Progress cannot be applied.')
            : '';
      warn(code + ' ' + hint);
    } finally {
      wait(false);
    }
  }
  const title = account
    ? (profile?.name ?? t('账户', 'Account'))
    : t('游客 · 仅保存在本机', 'Guest · Local only');
  return (
    <div className="identity">
      <button
        aria-label="Account"
        onClick={() => {
          dialog.current?.showModal();
          if (account) void run(refresh);
        }}
      >
        {title}　{account && status}　›
      </button>
      <dialog
        ref={dialog}
        onClose={() => {
          reset((i) => i + 1);
          if (pw.current) pw.current.value = '';
        }}
      >
        <div className="row">
          <h2>{title}</h2>
          <button aria-label="Close" onClick={() => dialog.current?.close()}>
            ✕
          </button>
        </div>
        <fieldset disabled={busy}>
          <PrivateShelf pause={pause} t={t} />
          {account && <GuestImport t={t} run={run} pause={pause} />}
          {!account ? (
            <>
              <p>
                {t(
                  '无需注册即可收听。登录后可在其他设备续听，游客记录由你决定是否迁入。',
                  'Listen without signing up. Sign in to resume elsewhere. Guest import is optional.',
                )}
              </p>
              <label>
                {t('用户名 · 3–48 位英文、数字、_ 或 -', 'Username · 3–48 letters, digits, _ or -')}
                <input ref={name} autoComplete="username" aria-label="Username" />
              </label>
              <label>
                {t('密码 · 至少 12 个字符', 'Password · 12 characters minimum')}
                <input ref={pw} autoComplete="current-password" aria-label="Password" type="password" />
              </label>
              {['login', 'register'].map((k) => (
                <button
                  key={k}
                  className={k === 'login' ? 'solid' : ''}
                  aria-label={k}
                  onClick={() =>
                    run(async () => {
                      await pause();
                      await auth(k, name.current!.value, pw.current!.value);
                    })
                  }
                >
                  {k === 'login' ? t('登录', 'Sign in') : t('注册', 'Register')}
                </button>
              ))}
            </>
          ) : (
            <>
              <p>{status}</p>
              <h3>{t('我的书库', 'My library')}</h3>
              {['F-A', 'F-B'].map((b, i) => {
                const h = profile?.books.find((x) => x.b === b);
                return (
                  <a
                    key={b}
                    onClick={(e) => {
                      e.preventDefault();
                      void run(async () => {
                        await pause();
                        await beforeLeave();
                        sessionStorage.removeItem(privateKey);
                        location.href = './?book=' + b;
                      });
                    }}
                    href={'/?book=' + b}
                  >
                    {i ? t('夜渡', 'The Night Ferry') : t('雨中的信', 'A Letter in the Rain')}
                    <span>
                      {h
                        ? t('继续', 'Resume') + ' · ' + h.cursor + ' / ' + (i ? 96 : 13)
                        : t('开始', 'Start')}{' '}
                      ›
                    </span>
                  </a>
                );
              })}
              <p>
                {t(
                  '页首切换界面语言。策略编辑器可保存本书或账户默认设置。',
                  'Change language in the header. Save book or account defaults in the editor.',
                )}
              </p>
              <div className="langprefs">
                {['target', 'native'].map((k, i) => {
                  const pref = profile?.settings.find((x) => x.scope === k);
                  return (
                    <label key={k}>
                      {i ? t('母语', 'Native') : t('目标语', 'Target')}
                      <input
                        key={pref?.v ?? 0}
                        aria-label={'Preferred ' + k}
                        maxLength={35}
                        defaultValue={pref ? JSON.parse(pref.data) : i ? 'zh' : 'en'}
                        onBlur={(e) => {
                          const code = e.currentTarget.value;
                          if (code !== (pref ? JSON.parse(pref.data) : i ? 'zh' : 'en'))
                            void run(() => save(k, code));
                        }}
                      />
                    </label>
                  );
                })}
              </div>
              <small>
                {t('语言偏好不改变本书音轨', 'Language preferences leave this edition unchanged')}
              </small>
              <br />
              <button
                aria-label="Import"
                hidden={!!selected}
                disabled={!!selected}
                onClick={() =>
                  !selected &&
                  book &&
                  confirm(
                    t(
                      '迁入本书游客记录？已有账户进度将阻止迁入。',
                      'Import this guest journey? Existing progress blocks import.',
                    ),
                  ) &&
                  run(async () => {
                    await pause();
                    return migrateGuest(book);
                  })
                }
              >
                {t('迁入本书游客记录', 'Import guest journey')}
              </button>
              <h3>{t('登录设备 · 到期时间', 'Sessions · Expiry')}</h3>
              {profile?.devices.map((d) => (
                <div className="row" key={d.handle}>
                  <small>
                    {d.device.slice(0, 8)} · {new Date(d.expires).toLocaleDateString()}
                  </small>
                  {profile?.handle === d.handle ? (
                    t('当前', 'This tab')
                  ) : (
                    <button
                      onClick={() =>
                        run(async () => {
                          await api('revoke', { handle: d.handle });
                          await refresh();
                        })
                      }
                    >
                      {t('撤销', 'Revoke')}
                    </button>
                  )}
                </div>
              ))}
              <button
                aria-label="Export"
                onClick={() =>
                  run(async () => {
                    const a = document.createElement('a');
                    a.download = 'GlottoFlux.json';
                    const chunks: string[] = [
                      '{"version":2,"account":' +
                        JSON.stringify(account) +
                        ',"name":' +
                        JSON.stringify(profile?.name) +
                        ',"devices":' +
                        JSON.stringify(profile?.devices),
                    ];
                    for (const table of ['settings', 'stamps']) {
                      chunks.push(',"' + table + '":[');
                      let after = 0;
                      for (;;) {
                        const rows = await api<{ position: number }[]>('exportPage', { table, after });
                        if (!rows.length) break;
                        chunks.push((after ? ',' : '') + JSON.stringify(rows).slice(1, -1));
                        after = rows.at(-1)!.position;
                      }
                      chunks.push(']');
                    }
                    chunks.push('}');
                    a.href = URL.createObjectURL(new Blob(chunks));
                    a.click();
                    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
                  })
                }
              >
                {t('导出服务端数据', 'Export server data')}
              </button>
              <button
                aria-label="Logout"
                className="solid"
                onClick={() =>
                  run(async () => {
                    await pause();
                    await exit(false);
                  })
                }
              >
                {t('退出登录', 'Sign out')}
              </button>
              <p>
                {t(
                  '导出不含本地未同步记录。退出后这些记录留在本机，重新登录继续同步。',
                  'Exports exclude unsent changes. They stay here until you sign back in.',
                )}
              </p>
              <Deletion key={epoch} pause={pause} run={run} t={t} />
            </>
          )}
          {error && (
            <p role="alert">
              {error} · {t('请检查凭据、连接或书库冲突', 'Check credentials, connection or conflicts')}
            </p>
          )}
        </fieldset>
      </dialog>
    </div>
  );
}
