import { Seconds } from './refine.tsx';
import { overrides } from '@glottoflux/contracts';
import { toTree, flatten, type Item } from './tree.ts';
import { Glyph } from './blue.tsx';
import { due, type Alarm } from './boundary.ts';
import { useEffect, useState, useMemo } from 'react';
import { createPortal } from 'react-dom';
import {
  canonical,
  type Policy,
  type Grain,
  type Step,
  type SwitchRequest,
  type Selector,
} from '@glottoflux/contracts';
import { descend, successor, estimate, preview, partition, effective, compile } from '@glottoflux/core';
import type { Controller } from './controller.ts';
import { builtin, templates, guestItems, useModes } from './modes.ts';
import { account } from './cloud.ts';
import './listening.css';
type T = (zh: string, en: string) => string;
const grains = ['phrase', 'sentence', 'count', 'paragraph', 'semantic', 'duration', 'chapter'] as const;
const labels = (t: T) => [
  t('意群', 'Phrase'),
  t('句', 'Sentence'),
  t('多句', 'Count'),
  t('段', 'Paragraph'),
  t('语义组', 'Semantic'),
  t('原速时长', 'Duration'),
  t('章', 'Chapter'),
];
function grain(k: string): Grain {
  return k === 'count'
    ? { kind: k, sentences: 3 }
    : k === 'duration'
      ? { kind: k, targetMs: 30000 }
      : ({ kind: k } as Grain);
}
function GrainPicker({ g, t, set }: { g: Grain; t: T; set: (g: Grain) => void }) {
  return (
    <>
      <select aria-label="Layer grain" value={g.kind} onChange={(e) => set(grain(e.target.value))}>
        {grains.map((k, i) => (
          <option key={k} value={k}>
            {labels(t)[i]}
          </option>
        ))}
      </select>
      {g.kind === 'count' && (
        <input
          type="number"
          aria-label="Sentences"
          value={g.sentences}
          onChange={(e) => set({ ...g, sentences: +e.target.value })}
        />
      )}
      {g.kind === 'duration' && (
        <label>
          s{' '}
          <input
            type="number"
            value={g.targetMs / 1000}
            onChange={(e) => set({ ...g, targetMs: +e.target.value * 1000 })}
          />
        </label>
      )}
    </>
  );
}
const fmt = (ms?: number) =>
  ms === undefined ? '—' : Math.floor(ms / 60000) + ':' + String(Math.floor(ms / 1000) % 60).padStart(2, '0');
type Draft = { p: Policy; set: (p: Policy) => void; t: T };
export function Layers({ p, set, t, primary }: Draft & { primary?: string }) {
  const root = toTree(p);
  const [edit, select] = useState('');
  function all(show: boolean) {
    document
      .querySelectorAll<HTMLDetailsElement>('.editor .layers .children')
      .forEach((el) => (el.open = show));
    select('');
  }

  const save = () => {
    const q = flatten(p, root);
    if (
      q.steps.length + (q.hierarchy?.layers.length ?? 0) > 63 ||
      q.steps.some((_, i) => (q.hierarchy?.layers.filter((x) => x.lo <= i && i < x.hi).length ?? 0) > 3)
    ) {
      window.alert(t('最多四层、64 个节点', 'Limit of four levels and 64 nodes'));
      return;
    }
    set(q);
  };
  const wrap = (items: Item[]): Item => ({
    group: { grain: { kind: 'sentence' }, cycles: 1, lo: 0, hi: 0 },
    items,
  });
  function clone(n: Item): Item {
    return 'group' in n
      ? { group: { ...n.group }, items: n.items.map(clone) }
      : { ...n, id: crypto.randomUUID() };
  }
  function draw(items: Item[], depth: number, parent?: (n: Item) => void): React.ReactNode {
    return items.map((n, i) => {
      const branch = 'group' in n;
      const before = items[i - 1];
      const id = branch ? 'b' + depth + '-' + n.group.lo : n.id;
      const g = branch ? n.group.grain : null;
      const info = g?.kind === 'count' ? g.sentences : g?.kind === 'duration' ? g.targetMs / 1000 + 's' : '';

      function move(d: number) {
        items.splice(i, 1);
        items.splice(i + d, 0, n);
        save();
      }
      return (
        <div className="twig" key={branch ? 'g' + i : n.id}>
          <div className="branchTools">
            <button
              className="branchRow"
              aria-expanded={edit === id}
              onClick={() => select(edit === id ? '' : id)}
            >
              {branch ? (
                <>
                  <b>
                    {t('每', 'Each ')}
                    {labels(t)[grains.indexOf(n.group.grain.kind)]} {info}
                  </b>
                  <span>
                    ×{n.group.cycles} · {n.items.length} {t('项', 'items')}
                  </span>
                </>
              ) : (
                <>
                  <b>
                    {describe({ ...n, count: 1 }, t).replace(/ ×1$/, '')}
                    {primary === n.id ? t(' · 主线', ' · Story') : ''}
                  </b>
                  <span>
                    {n.rate ?? (n.selector.role === 'target_full' ? p.rates.target : p.rates.native)}×　×
                    {n.count}
                  </span>
                </>
              )}
            </button>
            {edit === id && (
              <div className="branchEdit">
                {!branch && (
                  <>
                    <select
                      aria-label="Branch role"
                      value={choices.findIndex((c) => canonical(c) === canonical(n.selector))}
                      onChange={(e) => {
                        items[i] = { ...n, selector: choices[+e.target.value]! };
                        save();
                      }}
                    >
                      {choices.map((selector, k) => (
                        <option key={k} value={k}>
                          {describe({ ...n, selector, count: 1 }, t)}
                        </option>
                      ))}
                    </select>
                    <label>
                      {t('遍数', 'Plays')}
                      <input
                        type="number"
                        min={1}
                        max={100}
                        value={n.count}
                        onChange={(e) => {
                          items[i] = { ...n, count: +e.target.value };
                          save();
                        }}
                      />
                    </label>
                    <label>
                      {t('语速', 'Speed')}
                      <input
                        type="number"
                        min={0.5}
                        max={2.5}
                        step={0.05}
                        value={n.rate ?? ''}
                        placeholder={t('继承', 'Inherit')}
                        onChange={(e) => {
                          const x = { ...n };
                          if (e.target.value) x.rate = +e.target.value;
                          else delete x.rate;
                          items[i] = x;
                          save();
                        }}
                      />
                    </label>
                    <label>
                      {t('字幕', 'Text')}
                      <select
                        aria-label="Step display"
                        value={n.display ?? ''}
                        onChange={(e) => {
                          const x = { ...n };
                          const d = overrides.find((a) => a === e.target.value);
                          if (d) x.display = d;
                          else delete x.display;
                          items[i] = x;
                          save();
                        }}
                      >
                        <option value="">{t('继承显示偏好', 'Inherit')}</option>
                        {overrides.map((v, k) => (
                          <option value={v} key={v}>
                            {
                              [
                                t('双语', 'Both'),
                                t('仅目标语', 'Target'),
                                t('仅母语', 'Native'),
                                t('隐藏', 'Hidden'),
                                t('点击揭示', 'Reveal'),
                              ][k]
                            }
                          </option>
                        ))}
                      </select>
                    </label>
                  </>
                )}
                {!branch && (
                  <details>
                    <summary>{t('步骤间隔 · 秒', 'Step gaps · s')}</summary>
                    {(['repeatGapMs', 'gapAfterMs'] as const).map((k, j) => (
                      <label key={k}>
                        {j ? t('步骤后', 'After') : t('重复', 'Repeat')}
                        <Seconds
                          t={t}
                          label={'Branch ' + k}
                          optional
                          v={n[k]}
                          set={(v) => {
                            const x = { ...n };
                            if (isNaN(v)) delete x[k];
                            else x[k] = v;
                            items[i] = x;
                            save();
                          }}
                        />
                      </label>
                    ))}
                  </details>
                )}
                <div className="actions">
                  <button
                    onClick={() => {
                      items.splice(i + 1, 0, { id: crypto.randomUUID(), selector: choices[0]!, count: 1 });
                      save();
                    }}
                  >
                    {t('添加同级步骤', 'Add sibling')}
                  </button>
                  <button disabled={!i} aria-label="Move branch up" onClick={() => move(-1)}>
                    ↑
                  </button>
                  <button
                    disabled={i === items.length - 1}
                    aria-label="Move branch down"
                    onClick={() => move(1)}
                  >
                    ↓
                  </button>
                  <button
                    onClick={() => {
                      items.splice(i + 1, 0, clone(n));
                      save();
                    }}
                  >
                    {t('复制', 'Copy')}
                  </button>
                  {depth < 3 && (
                    <button
                      onClick={() => {
                        items[i] = wrap([n]);
                        save();
                      }}
                    >
                      {t('嵌套', 'Group')}
                    </button>
                  )}
                  {before && 'group' in before && (
                    <button
                      onClick={() => {
                        before.items.push(n);
                        items.splice(i, 1);
                        save();
                      }}
                    >
                      {t('移入上组', 'Nest above')}
                    </button>
                  )}
                  {parent && (
                    <button
                      onClick={() => {
                        items.splice(i, 1);
                        parent(n);
                        save();
                      }}
                    >
                      {t('移出', 'Outdent')}
                    </button>
                  )}
                  {branch ? (
                    <button
                      onClick={() => {
                        items.splice(i, 1, ...n.items);
                        select('');
                        save();
                      }}
                    >
                      {t('解组', 'Ungroup')}
                    </button>
                  ) : (
                    <button
                      aria-pressed={p.advancement.kind === 'explicit' && p.advancement.stepId === n.id}
                      onClick={() =>
                        set({ ...p, advancement: { kind: 'explicit', stepId: n.id, allowReduced: false } })
                      }
                    >
                      {t('以此步骤记录阅读进度', 'Track progress here')}
                    </button>
                  )}
                  <button
                    onClick={() => {
                      items.splice(i, 1);
                      save();
                    }}
                  >
                    {t('删除', 'Remove')}
                  </button>
                </div>
              </div>
            )}
          </div>
          {branch && edit === id && (
            <div className="branchEdit">
              <GrainPicker
                t={t}
                g={n.group.grain}
                set={(grain) => {
                  n.group = { ...n.group, grain };
                  save();
                }}
              />
              <label>
                {t('整组遍数', 'Group plays')}
                <input
                  type="number"
                  min={1}
                  max={100}
                  value={n.group.cycles}
                  onChange={(e) => {
                    n.group = { ...n.group, cycles: +e.target.value };
                    save();
                  }}
                />
              </label>
              <details>
                <summary>{t('组内间隔 · 秒，留空继承', 'Group gaps · s, blank inherits')}</summary>
                {(['repeatGapMs', 'stepGapMs', 'cycleGapMs', 'unitGapMs'] as const).map((key, j) => (
                  <label key={key}>
                    {[t('重复', 'Repeat'), t('步骤', 'Step'), t('周期', 'Cycle'), t('单元', 'Unit')][j]}
                    <Seconds
                      optional
                      t={t}
                      label={'Group ' + key}
                      v={n.group[key]}
                      set={(v) => {
                        const g = { ...n.group };
                        if (isNaN(v)) delete g[key];
                        else g[key] = v;
                        n.group = g;
                        save();
                      }}
                    />
                  </label>
                ))}
              </details>
            </div>
          )}
          {branch && (
            <details className="children" open>
              <summary>{t('子步骤', 'Children')}</summary>
              {draw(n.items, depth + 1, (x: Item) => items.splice(i + 1, 0, x))}
              <button
                onClick={() => {
                  n.items.push({ id: crypto.randomUUID(), selector: choices[0]!, count: 1 });
                  save();
                }}
              >
                ＋ {t('组内步骤', 'Step inside')}
              </button>
            </details>
          )}
        </div>
      );
    });
  }
  return (
    <div className="layers">
      <h3>
        {t('播放顺序', 'Playing order')} · {labels(t)[grains.indexOf(p.grain.kind)]}
      </h3>
      <div className="fold">
        <button onClick={() => all(true)}>{t('展开全部', 'Expand all')}</button>
        <button onClick={() => all(false)}>{t('折叠全部', 'Collapse all')}</button>
      </div>
      {draw(root, 0)}
      <button
        disabled={
          !root.length ||
          p.hierarchy?.layers.some(
            (l) => p.hierarchy!.layers.filter((x) => x.lo <= l.lo && l.lo < x.hi).length >= 3,
          )
        }
        onClick={() => set(flatten(p, [wrap(root)]))}
      >
        ＋ {t('将以上步骤分组', 'Group all')}
      </button>
    </div>
  );
}
function describe(s: Step, t: T) {
  const k = choices.findIndex((x) => canonical(x) === canonical(s.selector));
  return (
    [
      t('目标语', 'Target'),
      t('母语', 'Native'),
      t('简化', 'Simple'),
      t('概括', 'Summary'),
      t('讲解', 'Notes'),
    ][k] +
    ' ×' +
    s.count
  );
}
function identity(p: Policy) {
  return canonical({ ...p, revision: 1, id: 'custom' });
}
const choices: Selector[] = [
  { role: 'target_full' },
  { role: 'native_full' },
  { role: 'native_support', supportKind: 'simplified' },
  { role: 'native_support', supportKind: 'summary' },
  { role: 'native_support', supportKind: 'explanation' },
];
export function Listening({
  ctrl,
  t,
  p,
  set,
  when,
  keep,
  timing,
  changeTime,
  commit,
  jump,
}: Draft & {
  ctrl: Controller;
  when: SwitchRequest['when'];
  keep: boolean;
  timing: (b: boolean) => void;
  changeTime: (w: SwitchRequest['when']) => void;
  commit: (q: Policy, later: boolean) => void;
  jump: (i: number) => void;
}) {
  const { library, update, status, reload, dirty } = useModes();
  const c = ctrl.state.cp,
    b = ctrl.book,
    at = c.storyCursor;
  const [slot, target] = useState<HTMLElement | null>(null);
  useEffect(() => target(document.getElementById('listening')), []);
  const [panel, show] = useState(''),
    [name, rename] = useState(''),
    [id, select] = useState(''),
    [hint, note] = useState(''),
    [later, defer] = useState(false);
  const [speed, rate] = useState(0.75),
    [loops, times] = useState(1),
    [repeat, forever] = useState(false),
    [resume, restore] = useState(false),
    [role, choose] = useState(0);
  function sample() {
    try {
      compile(p);
      const range = partition(b, at, p.grain);
      let stepIndex = 0,
        frames = descend(b, p, range, 0),
        cycleIndex = 0;
      const result: string[] = [];
      const units = new Map<string, Set<number>>();
      for (let n = 0; n < 6; n++) {
        const f = frames.at(-1) ?? range;
        const s = p.steps[stepIndex]!;
        let unit = t('整组', 'Whole');
        if (frames.length) {
          const grain = p.hierarchy!.layers.filter((l) => l.lo <= stepIndex && stepIndex < l.hi).at(-1)!.grain
            .kind;
          const key = frames.length + '-' + grain;
          const starts = units.get(key) ?? new Set<number>();
          starts.add(f.start);
          units.set(key, starts);
          unit = labels(t)[grains.indexOf(grain)] + ' ' + ([...starts].indexOf(f.start) + 1);
        }
        result.push(unit + ' · ' + describe(s, t));
        const next = successor(b, p, {
          range,
          frames,
          stepIndex,
          cycleIndex,
          repeatIndex: s.count - 1,
          sliceIndex: 0,
        });
        if (!next) break;
        if (next.kind === 'cycle' && !next.d) cycleIndex++;
        stepIndex = next.stepIndex;
        frames = next.frames;
      }
      return result.join(' → ');
    } catch {
      return t('无法预览，请检查分组及本书资源', 'Check groups and available media');
    }
  }
  const [minutes, minutesSet] = useState(15),
    [alarm, sleep] = useState<Alarm>();
  const playing = ctrl.focused ?? c;
  const loc =
    playing.focus?.job.slice.range.start ??
    playing.cycle?.range.start ??
    Math.min(at, b.content.anchorCount - 1);
  const start = (k: string) =>
    b.structures.find((x) => x.kind === k && x.range.start <= loc && loc < x.range.end)?.range.start;
  const modes = useMemo(
    () => [
      ...library.items,
      ...templates.map(([z, e], i) => ({ id: String(i), name: t(z, e), policy: builtin(i) })),
    ],
    [library, t],
  );
  const label = (q: Policy) =>
    modes.find((x) => identity(x.policy) === identity(q))?.name ?? t('自定义收听', 'Custom listening');
  const active = useMemo(() => estimate(b, c.activePolicy, at, c), [b, c, at]);
  const draft = useMemo(() => estimate(b, p, at), [b, p, at]);
  const [inspect, scope] = useState('sentence');
  function apply(q: Policy) {
    try {
      compile(q);
      if (at < b.content.anchorCount && preview(b, q, at).failures.length) {
        set(q);
        note(
          t(
            '缺少音频或可信边界，保留原模式。请检查步骤或在编辑器授权重听。',
            'Missing audio or boundary. Current plan kept. Check steps or approve replay in editor.',
          ),
        );
        return;
      }
      set(q);
      commit(q, later);
      show('');
      if (location.hash === '#modes') location.hash = 'player';
      note('');
    } catch {
      note(t('请检查分组和记录进度的步骤', 'Check groups and the progress step'));
    }
  }
  function save(overwrite: boolean) {
    try {
      compile(p);
      if (!name.trim()) throw Error();
      const m = { name: name.trim(), policy: p, id: overwrite ? id : crypto.randomUUID() };
      update({
        ...library,
        items: overwrite ? library.items.map((x) => (x.id === id ? m : x)) : [...library.items, m],
      });
      select(m.id);
      note('');
    } catch {
      note(t('请填写名称并检查编排', 'Check name and plan'));
    }
  }
  function focus(q: Policy, a?: number, loop = repeat) {
    try {
      if (a === undefined || preview(b, q, a, undefined, true).failures.length) throw Error();
      void ctrl.focus(a, q, loop, resume).then((r) => {
        if (!r.ok) note(t('无法试听', 'Preview unavailable'));
      });
      show('');
      if (location.hash === '#modes') location.hash = 'player';
      note('');
    } catch {
      note(t('此范围没有可靠的对应资源', 'No reliable media for this range'));
    }
  }
  function hear(k: string, r = role) {
    const previous = k === 'previous',
      kind = previous ? 'sentence' : k;
    const a = previous
      ? b.structures.filter((s) => s.kind === 'sentence' && s.range.end <= (start('sentence') ?? loc)).at(-1)
          ?.range.start
      : k === 'unit'
        ? (c.cycle?.range.start ?? loc)
        : start(kind);
    const step: Step = { id: 's0', selector: choices[r]!, count: loops, rate: speed };
    focus(
      {
        ...builtin(0),
        grain: k === 'unit' ? c.activePolicy.grain : grain(kind),
        steps: [step],
        advancement: { kind: 'review_only' },
      },
      a,
    );
  }
  useEffect(() => {
    if (!alarm) return;
    let fired = false;
    const check = () => {
      if (fired) return;
      if (due(alarm, ctrl.state.cp, ctrl.focused, Date.now())) {
        fired = true;
        sleep(undefined);
        if (ctrl.reviewing) void ctrl.endFocus(false);
        else if (ctrl.state.cp.status !== 'finished') void ctrl.pause();
      }
    };
    const timer = window.setInterval(check, 250);
    const off = ctrl.subscribe(check);
    document.addEventListener('visibilitychange', check);
    return () => {
      clearInterval(timer);
      off();
      document.removeEventListener('visibilitychange', check);
    };
  }, [ctrl, alarm]);
  useEffect(() => {
    const route = () => show(location.hash === '#modes' ? 'modes' : '');
    route();
    window.addEventListener('hashchange', route);
    return () => window.removeEventListener('hashchange', route);
  }, []);
  useEffect(() => {
    if (!panel) return;
    const close = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        show('');
        if (location.hash === '#modes') location.hash = 'player';
      }
    };
    document.addEventListener('keydown', close);
    return () => document.removeEventListener('keydown', close);
  }, [panel]);
  useEffect(() => {
    if (!panel) return;
    const close = document.querySelector<HTMLButtonElement>('.drawer>button');
    close?.focus({ preventScroll: true });
  }, [panel]);
  if (!slot) return null;
  const edit = () => {
    show('');
    location.hash = 'editor';
    document.getElementById('plan')?.focus();
    document.getElementById('plan')?.scrollIntoView();
  };
  const tab = (v: string, s: string) => (
    <button
      aria-pressed={panel === v}
      data-panel={v}
      onClick={() => {
        note('');
        show(panel === v ? (location.hash === '#modes' ? 'modes' : '') : v);
      }}
    >
      <Glyph k={v === 'modes' ? 'modes' : v === 'quick' ? 'editor' : v === 'sleep' ? 'timer' : 'focus'} />
      {s}
    </button>
  );
  const pending = ctrl.returning ?? c.pending;
  return (
    <>
      {location.hash === '#editor' && (
        <div className="sample">
          <b>
            {t('播放预览 · 前六步', 'Up next · first six')} · {fmt(draft?.group)}
          </b>
          <p>{sample()}</p>
          <button data-audition onClick={() => focus(p, loc, false)}>
            {t('试听一组', 'Preview group')}
          </button>
          <button onClick={() => show('quick')}>{t('保存为模式', 'Save mode')}</button>
        </div>
      )}
      {createPortal(
        <div className="experience">
          <div className="ribbon">
            <button
              className="modeChip"
              aria-pressed={panel === 'modes'}
              data-panel="modes"
              onClick={() => show('modes')}
            >
              <Glyph k="modes" />
              {label(c.activePolicy)}
            </button>
            <details className="remaining">
              <summary>
                {t('本章预计剩余 ', 'Chapter left ')}
                {fmt(active?.chapter)}
              </summary>
              {t('当前单元 ', 'Unit ')}
              {fmt(active?.unit)} · {t('当前组 ', 'Group ')}
              {fmt(active?.group)}
            </details>
          </div>
          {pending && (
            <div role="status">
              {t('待生效', 'Pending')} · {label(pending.policy)} ·{' '}
              {ctrl.returning
                ? t('退出精听后', 'On return')
                : effective(pending) === 'next_cycle'
                  ? t('外层组全部完成后', 'After outer group')
                  : t('当前片段后', 'After segment')}{' '}
              {ctrl.returning ? (
                <button onClick={() => ctrl.cancelReturn()}>{t('取消', 'Cancel')}</button>
              ) : (
                <button onClick={() => ctrl.cancelPending(pending.id)}>{t('取消', 'Cancel')}</button>
              )}
            </div>
          )}
          {ctrl.reviewing && (
            <div className="ribbon">
              {ctrl.looping ? t('持续循环 ∞', 'Loop ∞') : t('临时精听', 'Focused listening')} ·{' '}
              {ctrl.focused?.focus?.job.rate}×
              <button data-hold onClick={() => ctrl.holdFocus()}>
                {ctrl.focused?.status === 'paused'
                  ? t('继续精听', 'Resume focus')
                  : t('暂停精听', 'Pause focus')}
              </button>
              <button data-exit onClick={() => ctrl.endFocus(true)}>
                {t('退出精听', 'Exit focus')}
              </button>
              <button
                onClick={() => {
                  const a = ctrl.focused?.journeyStart;
                  if (a !== undefined && confirm(t('从这里改变主线？', 'Move story here?')))
                    void ctrl.endFocus().then(() => jump(a));
                }}
              >
                {t('从此处继续', 'Move story here')}
              </button>
            </div>
          )}
          {tab('quick', t('快速调整', 'Quick edit'))}
          {tab('focus', t('精听', 'Focus'))}
          <button data-again onClick={() => hear('unit')}>
            <Glyph k="again" /> {t('再听', 'Again')}
          </button>
          <button data-native onClick={() => hear('sentence', 1)}>
            {' '}
            <Glyph k="lyrics" /> {t('母语全文', 'Native full')}
          </button>
          {tab('sleep', alarm?.label ?? t('定时', 'Sleep'))}
          {library.stars
            .map((k) => modes.find((m) => m.id === k))
            .map(
              (m) =>
                m && (
                  <button key={m.id} onClick={() => apply(m.policy)}>
                    ★ {m.name}
                  </button>
                ),
            )}
          {panel && (
            <div
              className="drawer"
              data-open={panel}
              role="region"
              aria-label={t('收听选项', 'Listening options')}
            >
              {(status || hint) && <p className="message">{hint || status}</p>}
              <button
                style={{ float: 'right' }}
                onClick={() => {
                  show('');
                  if (location.hash === '#modes') location.hash = 'player';
                  else if (!location.hash || location.hash === '#player') window.scrollTo(0, 0);
                }}
              >
                × {t('关闭', 'Close')}
              </button>
              {panel === 'modes' && (
                <>
                  <h3>{t('收听模式', 'Listening modes')}</h3>
                  {modes
                    .filter((m) => !library.hidden.includes(+m.id))
                    .map((m, i) => {
                      const star = library.stars.includes(m.id),
                        custom = m.id.length > 1;
                      return (
                        <div className="entry" key={m.id}>
                          <button data-mode={m.id} onClick={() => apply(m.policy)}>
                            <Glyph
                              k={
                                (
                                  [
                                    'player',
                                    'lyrics',
                                    'focus',
                                    'editor',
                                    'library',
                                    'heart',
                                    'modes',
                                    'moon',
                                  ] as const
                                )[Number(m.id)] ?? 'focus'
                              }
                            />
                            <strong>
                              {m.name} {identity(c.activePolicy) === identity(m.policy) ? '✓' : ''}
                            </strong>
                            <small>
                              {labels(t)[grains.indexOf(m.policy.grain.kind)]} ·{' '}
                              {m.policy.steps.map((s) => describe(s, t)).join(' → ')} · {t('本章', 'Chapter')}{' '}
                              {fmt(estimate(b, m.policy, at)?.chapter)}
                            </small>
                          </button>
                          <button
                            aria-pressed={star}
                            title={t('收藏', 'Favorite')}
                            onClick={() =>
                              update({
                                ...library,
                                stars: star
                                  ? library.stars.filter((k) => k !== m.id)
                                  : [...library.stars, m.id],
                              })
                            }
                          >
                            {star ? '★' : '☆'}
                          </button>
                          <button
                            data-edit={m.id}
                            onClick={() => {
                              select(m.id);
                              rename(m.name);
                              set(m.policy);
                              show('quick');
                            }}
                          >
                            {t('编辑 / 复制', 'Edit / copy')}
                          </button>
                          {custom && i > 0 && (
                            <button
                              onClick={() => {
                                const items = library.items.slice();
                                items.splice(i, 1);
                                items.splice(i - 1, 0, m);
                                update({ ...library, items });
                              }}
                            >
                              ↑
                            </button>
                          )}
                          <button
                            onClick={() => {
                              if (custom && !confirm(t('删除此模式？', 'Delete mode?'))) return;
                              update({
                                ...library,
                                items: library.items.filter((x) => x !== m),
                                stars: library.stars.filter((x) => x !== m.id),
                                hidden: custom ? library.hidden : [...library.hidden, +m.id],
                              });
                            }}
                          >
                            {custom ? t('删除', 'Delete') : t('隐藏', 'Hide')}
                          </button>
                        </div>
                      );
                    })}
                  <button onClick={() => update({ ...library, hidden: [] })}>
                    {t('恢复内置模板', 'Restore templates')}
                  </button>
                  {account && (
                    <>
                      <button
                        onClick={() => {
                          if (confirm(t('迁入本机游客模式及名称？', 'Import guest modes including names?')))
                            update({
                              ...library,
                              items: [
                                ...library.items,
                                ...guestItems().filter((x) => !library.items.some((y) => x.id === y.id)),
                              ],
                            });
                        }}
                      >
                        {t('迁入游客模式', 'Import guest modes')}
                      </button>
                      <button
                        onClick={() => {
                          if (
                            !dirty ||
                            confirm(t('放弃本机未同步模式修改？', 'Discard unsynced mode changes?'))
                          )
                            void reload();
                        }}
                      >
                        {t('读取云端版本', 'Reload remote')}
                      </button>
                    </>
                  )}
                </>
              )}
              {panel === 'quick' && (
                <>
                  <h3>
                    {t('外层组 · 本次草稿', 'Outer group · draft')} {fmt(draft?.group)}
                  </h3>
                  <GrainPicker t={t} g={p.grain} set={(grain) => set({ ...p, grain })} />
                  {(['target', 'native'] as const).map((k) => (
                    <label key={k}>
                      {k === 'target' ? t('目标语', 'Target') : t('母语', 'Native')} ×
                      <input
                        type="number"
                        min={0.5}
                        max={2.5}
                        step={0.05}
                        value={p.rates[k]}
                        onChange={(e) => set({ ...p, rates: { ...p.rates, [k]: +e.target.value } })}
                      />
                    </label>
                  ))}
                  <label>
                    {t('组重复', 'Cycles')}
                    <input
                      type="number"
                      value={p.cycleCount}
                      onChange={(e) => set({ ...p, cycleCount: +e.target.value })}
                    />
                  </label>
                  <label>
                    {t('默认步骤间隔', 'Default step gap')} {t('秒', 's')}
                    <Seconds
                      t={t}
                      label="Quick gap"
                      v={p.stepGapMs}
                      set={(stepGapMs) => set({ ...p, stepGapMs })}
                    />
                  </label>
                  <p>{t('按步骤调整，位置所属层级保持不变', 'Steps · each slot keeps its layer')}</p>
                  {p.steps.map((s, i) => (
                    <div key={s.id}>
                      <label>
                        {i + 1} ·{' '}
                        {s.selector.role === 'native_support'
                          ? s.selector.supportKind
                          : s.selector.role === 'target_full'
                            ? t('目标语', 'Target')
                            : t('母语', 'Native')}{' '}
                        ×
                        <input
                          type="number"
                          aria-label={'Quick repeat ' + (i + 1)}
                          min={1}
                          max={100}
                          value={s.count}
                          onChange={(e) =>
                            set({
                              ...p,
                              steps: p.steps.map((z) => (z === s ? { ...z, count: +e.target.value } : z)),
                            })
                          }
                        />
                      </label>
                      <button
                        disabled={!i}
                        onClick={() => {
                          const steps = p.steps.slice();
                          steps.splice(i, 1);
                          steps.splice(i - 1, 0, s);
                          set({ ...p, steps });
                        }}
                      >
                        ↑ {t('上移', 'Move')}
                      </button>
                    </div>
                  ))}
                  <details className="advanced">
                    <summary>{t('查看分组与播放顺序', 'Show groups and order')}</summary>
                    <Layers {...{ p, set, t }} />
                  </details>
                  <button onClick={edit}>{t('调整顺序、语速和步骤', 'Order, speed & steps')}</button>
                  <button data-preview onClick={() => focus(p, loc, false)}>
                    {t('试听一组', 'Preview group')}
                  </button>
                  <button
                    onClick={() => {
                      set(c.activePolicy);
                      select('');
                      rename('');
                    }}
                  >
                    {t('取消修改', 'Reset draft')}
                  </button>
                  <button data-use onClick={() => apply(p)}>
                    {t('仅本次应用', 'Apply once')}
                  </button>
                  <p>
                    {account
                      ? t('名称和配置将同步到账户', 'Name and configuration sync to account')
                      : t('仅存本机', 'Local only')}
                  </p>
                  <input
                    aria-label="Mode name"
                    maxLength={40}
                    placeholder={t('模式名称', 'Mode name')}
                    value={name}
                    onChange={(e) => rename(e.target.value)}
                  />
                  <button data-save onClick={() => save(false)}>
                    {t('另存为', 'Save as')}
                  </button>
                  {library.items.some((m) => m.id === id) && (
                    <button onClick={() => save(true)}>{t('更新当前模式', 'Update mode')}</button>
                  )}
                </>
              )}
              {['quick', 'modes'].includes(panel) && (
                <div>
                  <select
                    aria-label="Mode timing"
                    disabled={keep}
                    value={keep ? 'next_cycle' : when}
                    onChange={(e) => changeTime(e.target.value as SwitchRequest['when'])}
                  >
                    <option value="now">{t('立即', 'Now')}</option>
                    <option value="next_anchor">{t('当前片段后', 'After segment')}</option>
                    <option value="next_cycle">{t('外层组后', 'After outer group')}</option>
                  </select>
                  <label>
                    <input type="checkbox" checked={keep} onChange={(e) => timing(e.target.checked)} />
                    {t('完成剩余复听', 'Finish remaining repeats')}
                  </label>
                  {ctrl.reviewing && (
                    <label>
                      <input type="checkbox" checked={later} onChange={(e) => defer(e.target.checked)} />
                      {t('返回后应用', 'Apply on return')}
                    </label>
                  )}
                </div>
              )}
              {panel === 'focus' && (
                <>
                  <h3>
                    <Glyph k="focus" /> {t('临时精听', 'Focused listening')}
                  </h3>
                  <p>
                    {t(
                      '原书进度保留。结束后回到原来的位置。',
                      'Your story stays in place while you practise.',
                    )}
                  </p>
                  <div className="picks">
                    {[0.75, 0.9, 1, 1.25].map((n) => (
                      <button key={n} aria-pressed={speed === n} onClick={() => rate(n)}>
                        {n}×
                      </button>
                    ))}
                  </div>
                  <select aria-label="Focus role" value={role} onChange={(e) => choose(+e.target.value)}>
                    {[
                      t('目标语', 'Target'),
                      t('母语全文', 'Native full'),
                      t('简化', 'Simplified'),
                      t('概括', 'Summary'),
                      t('讲解', 'Explanation'),
                    ].map((x, i) => (
                      <option key={x} value={i}>
                        {x}
                      </option>
                    ))}
                  </select>
                  <label>
                    {t('速度', 'Speed')} ×{' '}
                    <input
                      type="number"
                      min={0.5}
                      step={0.05}
                      max={2.5}
                      value={speed}
                      onChange={(e) => rate(+e.target.value)}
                    />
                  </label>
                  <label>
                    {t('重复', 'Repeats')}
                    <input
                      type="number"
                      min={1}
                      max={100}
                      value={loops}
                      onChange={(e) => times(+e.target.value)}
                    />
                  </label>
                  <label>
                    <input type="checkbox" checked={repeat} onChange={(e) => forever(e.target.checked)} />
                    {t('持续循环 ∞', 'Loop ∞')}
                  </label>
                  <label>
                    <input type="checkbox" checked={resume} onChange={(e) => restore(e.target.checked)} />
                    {t('若主线原本播放则自动继续', 'Resume if previously playing')}
                  </label>
                  <select aria-label="Focus range" value={inspect} onChange={(e) => scope(e.target.value)}>
                    {['previous', 'phrase', 'sentence', 'paragraph', 'unit'].map((k, i) => (
                      <option key={k} value={k}>
                        {
                          [
                            t('上一句', 'Previous sentence'),
                            t('当前意群', 'Phrase'),
                            t('当前句', 'Sentence'),
                            t('当前段', 'Paragraph'),
                            t('当前单元', 'Unit'),
                          ][i]
                        }
                      </option>
                    ))}
                  </select>
                  <button data-hear onClick={() => hear(inspect)}>
                    {t('开始精听', 'Start focus')}
                  </button>
                </>
              )}
              {panel === 'sleep' && (
                <>
                  <h3>{t('睡眠定时 · 暂停也计时', 'Sleep · includes pauses')}</h3>
                  {[10, 15, 30, 45, 60, minutes].map((n, i) => (
                    <button
                      key={i}
                      disabled={n <= 0 || n > 1440}
                      onClick={() => {
                        sleep({ deadline: Date.now() + n * 60000, label: n + ' min' });
                        show('');
                      }}
                    >
                      {i === 5 ? t('自定义', 'Custom') : ''} {n} min
                    </button>
                  ))}
                  <input
                    aria-label="Sleep minutes"
                    type="number"
                    min={0.01}
                    max={1440}
                    step="any"
                    value={minutes}
                    onChange={(e) => minutesSet(+e.target.value)}
                  />
                  {['sentence', 'group', 'chapter'].map((k, i) => {
                    const label = [
                      t('句末', 'Sentence end'),
                      t('组末', 'Group end'),
                      t('章末', 'Chapter end'),
                    ][i]!;
                    return (
                      <button
                        key={k}
                        onClick={() => {
                          try {
                            sleep({
                              label,
                              review: ctrl.reviewing,
                              run: playing.runId,
                              group: i === 1,
                              edge:
                                i === 1 && playing.cycle
                                  ? playing.cycle.range.end
                                  : partition(b, loc, i === 1 ? playing.activePolicy.grain : grain(k)).end,
                            });
                            show('');
                          } catch {
                            note(t('当前位置没有可信停止边界', 'No reliable stop boundary here'));
                          }
                        }}
                      >
                        {label}
                      </button>
                    );
                  })}
                  <button onClick={() => sleep(undefined)}>{t('取消定时', 'Cancel timer')}</button>
                </>
              )}
            </div>
          )}
          {((!panel && (status || hint || dirty)) || (panel && !status && !hint && dirty)) && (
            <small role="status">
              {hint} {status || (dirty ? t('待同步', 'Pending sync') : '')}
            </small>
          )}
        </div>,
        slot,
      )}
    </>
  );
}
