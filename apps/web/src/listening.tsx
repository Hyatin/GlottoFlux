import { useEffect, useState, useMemo } from 'react';
import { createPortal } from 'react-dom';
import {
  canonical,
  pathFor,
  type Policy,
  type Grain,
  type Layer,
  type Step,
  type SwitchRequest,
  type Selector,
} from '@glottoflux/contracts';
import { estimate, preview, partition, effective, compile } from '@glottoflux/core';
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
export function Layers({ p, set, t }: Draft) {
  const layers = p.hierarchy?.layers ?? [];
  function change(ls: Layer[]) {
    const q = { ...p };
    if (ls.length) q.hierarchy = { version: 1, layers: ls };
    else delete q.hierarchy;
    set(q);
  }
  return (
    <div className="layers">
      <strong>
        {t('分层编排', 'Layers')} · {labels(t)[grains.indexOf(p.grain.kind)]}
      </strong>
      {p.steps.map((s, i) => (
        <div key={s.id} style={{ paddingInlineStart: 12 * pathFor(p, i).length }}>
          {pathFor(p, i).map((l, j) => (
            <span key={j}>
              {labels(t)[grains.indexOf(l.grain.kind)]} ×{l.cycles} ›{' '}
            </span>
          ))}
          {i + 1}.{' '}
          {s.selector.role === 'target_full'
            ? t('目标语', 'Target')
            : s.selector.role === 'native_full'
              ? t('母语', 'Native')
              : 'supportKind' in s.selector
                ? s.selector.supportKind
                : ''}{' '}
          ×{s.count}
        </div>
      ))}
      {layers.map((l, i) => {
        const patch = (x: Partial<Layer>) => change(layers.map((a) => (a === l ? { ...l, ...x } : a)));
        return (
          <fieldset key={i}>
            <legend>
              {t('子组', 'Layer')} {i + 1}
            </legend>
            <label>
              {t('从步骤', 'Steps')}{' '}
              <input
                type="number"
                min={1}
                value={l.lo + 1}
                onChange={(e) => patch({ lo: +e.target.value - 1 })}
              />
            </label>
            <label>
              {t('至', 'to')}{' '}
              <input type="number" value={l.hi} onChange={(e) => patch({ hi: +e.target.value })} />
            </label>
            <GrainPicker t={t} g={l.grain} set={(grain) => patch({ grain })} />
            <label>
              ×{' '}
              <input
                type="number"
                min={1}
                max={100}
                value={l.cycles}
                onChange={(e) => patch({ cycles: +e.target.value })}
              />
            </label>
            <details>
              <summary>{t('层内间隔（空白继承）', 'Gaps · blank inherits')} ms</summary>
              {(['repeatGapMs', 'stepGapMs', 'cycleGapMs', 'unitGapMs'] as const).map((k, j) => (
                <label key={k}>
                  {[t('重复', 'Repeat'), t('步骤', 'Step'), t('周期', 'Cycle'), t('单元', 'Unit')][j]}
                  <input
                    type="number"
                    min={0}
                    value={l[k] ?? ''}
                    onChange={(e) => {
                      const a = { ...l };
                      if (e.target.value) a[k] = +e.target.value;
                      else delete a[k];
                      change(layers.map((x) => (x === l ? a : x)));
                    }}
                  />
                </label>
              ))}
            </details>
            <button
              disabled={!i}
              onClick={() => {
                const a = layers.slice();
                a.splice(i, 1);
                a.splice(i - 1, 0, l);
                change(a);
              }}
            >
              ↑ {t('上移', 'Move')}
            </button>
            <button onClick={() => change(layers.filter((x) => x !== l))}>
              {t('移除层', 'Remove layer')}
            </button>
          </fieldset>
        );
      })}
      <button
        disabled={!p.steps.length || layers.length >= 63}
        onClick={() =>
          change([...layers, { lo: 0, hi: p.steps.length, cycles: 1, grain: { kind: 'sentence' } }])
        }
      >
        ＋ {t('子粒度', 'Add layer')}
      </button>
    </div>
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
type Alarm = { label: string; deadline?: number; edge?: number; group?: boolean };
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
  const [minutes, minutesSet] = useState(15),
    [alarm, sleep] = useState<Alarm>();
  const loc = c.focus?.job.slice.range.start ?? Math.min(at, b.content.anchorCount - 1);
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
    modes.find((x) => identity(x.policy) === identity(q))?.name ??
    t('自定义 / 临时调整', 'Custom / adjusted');
  const active = estimate(b, c.activePolicy, at, c),
    draft = estimate(b, p, at);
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
      note('');
    } catch {
      note(t('请检查层级和主步骤', 'Check layers and primary step'));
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
      const cp = ctrl.state.cp;
      if (
        alarm.deadline
          ? Date.now() >= alarm.deadline
          : cp.status === 'finished' ||
            (alarm.group
              ? (cp.cycle?.range.start ?? cp.storyCursor) >= alarm.edge!
              : cp.storyCursor >= alarm.edge!)
      ) {
        fired = true;
        sleep(undefined);
        void ctrl.pause();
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
  if (!slot) return null;
  const edit = () => {
    show('');
    document.getElementById('plan')?.focus();
    document.getElementById('plan')?.scrollIntoView();
  };
  const tab = (v: string, s: string) => (
    <button
      aria-pressed={panel === v}
      data-panel={v}
      onClick={() => {
        note('');
        show(panel === v ? '' : v);
      }}
    >
      {s}
    </button>
  );
  const pending = ctrl.returning ?? c.pending;
  return createPortal(
    <div className="experience">
      <div className="ribbon">
        <strong>{label(c.activePolicy)}</strong> ·{' '}
        {t('理论剩余 · 步骤 / 组 / 章', 'Theoretical · step / group / chapter')} {fmt(active?.unit)} /{' '}
        {fmt(active?.group)} / {fmt(active?.chapter)}
        {!active?.chapter && t(' · — 暂不可估', ' · — unavailable')}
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
            {ctrl.focused?.status === 'paused' ? t('继续精听', 'Resume focus') : t('暂停精听', 'Pause focus')}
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
      {tab('modes', t('收听模式', 'Listening modes'))}
      {tab('quick', t('快速调整', 'Quick edit'))}
      {tab('focus', t('精听', 'Focus'))}
      <button data-again onClick={() => hear('unit')}>
        {t('再听', 'Again')}
      </button>
      <button onClick={() => hear('sentence', 1)}>{t('母语全文', 'Native full')}</button>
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
        <div className="drawer">
          <button style={{ float: 'right' }} onClick={() => show('')}>
            × {t('关闭', 'Close')}
          </button>
          {panel === 'modes' && (
            <>
              <h3>{t('收听模式 · 本组理论用时', 'Listening modes · group time')}</h3>
              {modes
                .filter((m) => !library.hidden.includes(+m.id))
                .map((m, i) => {
                  const star = library.stars.includes(m.id),
                    custom = m.id.length > 1;
                  return (
                    <div className="entry" key={m.id}>
                      <button data-mode={m.id} onClick={() => apply(m.policy)}>
                        {m.name} · {fmt(estimate(b, m.policy, at)?.group)}
                      </button>
                      <button
                        aria-pressed={star}
                        title={t('收藏', 'Favorite')}
                        onClick={() =>
                          update({
                            ...library,
                            stars: star ? library.stars.filter((k) => k !== m.id) : [...library.stars, m.id],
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
                      if (!dirty || confirm(t('放弃本机未同步模式修改？', 'Discard unsynced mode changes?')))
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
                {t('默认步骤间隔', 'Default step gap')} ms
                <input
                  type="number"
                  value={p.stepGapMs}
                  onChange={(e) => set({ ...p, stepGapMs: +e.target.value })}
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
              <Layers {...{ p, set, t }} />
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
              <h3>{t('临时精听', 'Focused listening')}</h3>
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
                ×{' '}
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
                const label = [t('句末', 'Sentence end'), t('组末', 'Group end'), t('章末', 'Chapter end')][
                  i
                ]!;
                return (
                  <button
                    key={k}
                    onClick={() => {
                      sleep({
                        label,
                        group: i === 1,
                        edge:
                          i === 1 && c.cycle
                            ? c.cycle.range.end
                            : partition(b, loc, i === 1 ? c.activePolicy.grain : grain(k)).end,
                      });
                      show('');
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
      {(status || hint || dirty) && (
        <small role="status">
          {hint} {status || (dirty ? t('待同步', 'Pending sync') : '')}
        </small>
      )}
    </div>,
    slot,
  );
}
