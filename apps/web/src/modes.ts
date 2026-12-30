import { useRef, useState, useEffect } from 'react';
import { checkModes, type Modes, type Policy, type Grain, type Selector } from '@glottoflux/contracts';
import { account, api, profile, refresh } from './cloud.ts';
const key = 'gf-modes-' + account;
type Copy = { v: number; value: Modes; dirty: boolean };
function remote(): Copy {
  const row = profile?.settings.find((x) => x.scope === 'modes');
  return {
    v: row?.v ?? 0,
    value: row ? checkModes(JSON.parse(row.data)) : { version: 1, items: [], hidden: [], stars: [] },
    dirty: false,
  };
}
function read(k = key): Copy {
  const x = localStorage.getItem(k);
  if (x) {
    const r = JSON.parse(x) as Copy;
    checkModes(r.value);
    return r;
  }
  return remote();
}
export function guestItems() {
  return localStorage.getItem('gf-modes-') ? read('gf-modes-').value.items : [];
}
export function useModes() {
  const [copy, set] = useState(() => {
    const l = read(),
      r = remote();
    return l.dirty || l.v >= r.v ? l : r;
  });
  // One request and one latest local copy. Only a same-tab successor may
  // inherit the version acknowledged for its predecessor.
  const sending = useRef(false),
    own = useRef<Copy | undefined>(undefined),
    mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [status, note] = useState('');
  function update(value: Modes) {
    try {
      const next = { v: copy.v, value: checkModes(value), dirty: !!account };
      localStorage.setItem(key, JSON.stringify(next));
      own.current = next;
      set(next);
    } catch {
      note('无法保存，请检查名称、策略及容量 / Check name, policy and storage');
    }
  }
  async function reload() {
    try {
      await refresh();
      const r = remote();
      localStorage.setItem(key, JSON.stringify(r));
      set(r);
      note('');
    } catch {
      note('网络不可用 / Offline');
    }
  }
  useEffect(() => {
    let alive = true,
      timer = 0;
    async function sync() {
      if (!account || !copy.dirty || !alive || sending.current) return;
      sending.current = true;
      try {
        const v = await api<number>('setting', { scope: 'modes', v: copy.v, value: copy.value });
        if (!mounted.current) return;
        const local = read();
        if (local.v !== copy.v || !local.dirty) return;
        const latest = JSON.stringify(local) === JSON.stringify(copy);
        if (!latest && JSON.stringify(local) !== JSON.stringify(own.current)) {
          note('模式库冲突，保留本机修改 / Conflict · local edits kept');
          return;
        }
        const clean = { v, value: local.value, dirty: !latest };
        localStorage.setItem(key, JSON.stringify(clean));
        own.current = clean;
        set(clean);
        note('');
      } catch (e) {
        if (!mounted.current) return;
        if (!alive && own.current) {
          set({ ...own.current });
          return;
        }
        if (String(e).includes('CONFLICT')) note('模式库冲突，保留本机修改 / Conflict · local edits kept');
        else {
          note('待同步 / Offline');
          timer = window.setTimeout(sync, 30000);
        }
      } finally {
        sending.current = false;
      }
    }
    const online = () => {
      clearTimeout(timer);
      void sync();
    };
    const storage = (e: StorageEvent) => {
      if (e.key === key && e.newValue) set(read());
    };
    window.addEventListener('storage', storage);
    window.addEventListener('online', online);
    timer = window.setTimeout(sync, 350);
    return () => {
      alive = false;
      clearTimeout(timer);
      window.removeEventListener('online', online);
      window.removeEventListener('storage', storage);
    };
  }, [copy]);
  return { library: copy.value, update, status, reload, dirty: copy.dirty };
}
export const templates = [
  ['自然泛听', 'Natural Listening'],
  ['逐句双语', 'Bilingual Sentences'],
  ['双语巩固', 'Bilingual Reinforcement'],
  ['意群精听', 'Phrase Practice'],
  ['段落理解', 'Paragraph Comprehension'],
  ['整体复习', 'Whole Passage Review'],
  ['分层精听', 'Layered Listening'],
  ['睡前收听', 'Bedtime Listening'],
] as const;
export function builtin(i: number): Policy {
  const grain = (
    [
      { kind: 'chapter' },
      { kind: 'sentence' },
      { kind: 'sentence' },
      { kind: 'phrase' },
      { kind: 'paragraph' },
      { kind: 'paragraph' },
      { kind: 'paragraph' },
      { kind: 'chapter' },
    ] as Grain[]
  )[i]!;
  const steps = [...'t tn tnt tn tst t tnt t'.split(' ')[i]!].map((k, j) => {
    const selector: Selector =
      k === 's'
        ? { role: 'native_support', supportKind: 'summary' }
        : { role: k === 't' ? 'target_full' : 'native_full' };
    return { id: 's' + j, selector, count: j === 0 ? [1, 1, 2, 3, 1, 2, 1, 1][i]! : 1 };
  });
  return {
    id: 'custom',
    schemaVersion: 1,
    revision: 1,
    grain,
    steps,
    cycleCount: 1,
    ...(i === 6
      ? {
          hierarchy: {
            version: 1 as const,
            layers: [{ lo: 0, hi: 2, cycles: 1, grain: { kind: 'sentence' as const } }],
          },
        }
      : {}),
    rates: { default: 1, target: i === 7 ? 0.85 : 1, native: 1 },
    repeatGapMs: 400,
    stepGapMs: 500,
    cycleGapMs: 800,
    unitGapMs: 0,
    advancement: { kind: 'auto' },
  };
}
