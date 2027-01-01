import { Timeline, Preferences, useOptions, Seconds } from './refine.tsx';
import { display, clock, cues } from './reference.ts';
import { Cover, Favorite, Navigation, Theme, Reader, Glyph, useView, sentences, starKey } from './blue.tsx';
import { PrivateShelf } from './private.tsx';
import { flatten, toTree } from './tree.ts';
import { selected, privateKey } from './private.tsx';
import { PublicDemoSource, LocalPrivateSource } from './content.ts';
import { paged, windowFor } from './paging.ts';
import {
  account,
  profile,
  refresh as loadProfile,
  offlineAccess,
  pull,
  api,
  flushShelf,
  bindFlush,
  beforeLeave,
  delivery,
  save,
  preference,
} from './cloud.ts';
import { lazy, Suspense, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { type SpeechBook } from '@glottoflux/adapters';
import type { Policy, Step, Selector, SwitchRequest, Range } from '@glottoflux/contracts';
import { preview, effective, compile } from '@glottoflux/core';
import { Library } from './database.ts';
import { countHost, Controller } from './controller.ts';
import { Icon } from './art.tsx';
import './style.css';
import './tokens.css';
import './blue.css';
import './refine.css';
import { leaf } from '@glottoflux/contracts';

// Phase II-5 lazy workspaces: heavy local/ASR/translation/service UIs load on demand and never rebuild a playing controller.
const ServiceCenter = lazy(() => import('./services.tsx').then((m) => ({ default: m.ServiceCenter })));
const TextWorkspace = lazy(() => import('./text-workspace.tsx').then((m) => ({ default: m.TextWorkspace })));
const AudioWorkspace = lazy(() => import('./audio-workspace.tsx').then((m) => ({ default: m.AudioWorkspace })));
const Listening = lazy(() => import('./listening.tsx').then((m) => ({ default: m.Listening })));
const Layers = lazy(() => import('./listening.tsx').then((m) => ({ default: m.Layers })));
const Account = lazy(() => import('./account.tsx').then((m) => ({ default: m.Account })));
const Scopes = lazy(() => import('./account.tsx').then((m) => ({ default: m.Scopes })));
function WorkspaceSuspense({ t }: { t: (zh: string, en: string) => string }) {
  return <Suspense fallback={<p className="twNote" role="status">{t('正在按需加载工作区…', 'Loading workspace on demand…')}</p>} />;
}

const bookId = selected ?? (new URLSearchParams(location.search).get('book') === 'F-B' ? 'F-B' : 'F-A');
const fc = account || selected ? 0 : Number(new URLSearchParams(location.search).get('fc'));
const long = !!fc || bookId === 'F-B';
const path = selected
  ? new LocalPrivateSource(account, selected)
  : new PublicDemoSource(fc ? './F-B' : './' + bookId);
const choices = ['target_full', 'native_full', 'simplified', 'summary', 'explanation'] as const;
const grains = ['phrase', 'sentence', 'count', 'paragraph', 'semantic', 'duration', 'chapter'] as const;
function selector(k: string): Selector {
  if (k === 'target_full' || k === 'native_full') return { role: k };
  if (k === 'summary' || k === 'simplified' || k === 'explanation')
    return { role: 'native_support', supportKind: k };
  throw Error('Invalid selector');
}
function value(s: Selector) {
  return s.role === 'native_support' ? s.supportKind : s.role;
}
const defaults: Policy = {
  schemaVersion: 1,
  id: 'custom',
  revision: 1,
  grain: { kind: 'sentence' },
  steps: ['target_full', 'native_full', 'target_full'].map((k, i) => ({
    id: 's' + i,
    count: 1,
    selector: selector(k),
  })),
  cycleCount: 1,
  rates: { default: 1, target: 1, native: 1 },
  repeatGapMs: 400,
  stepGapMs: 500,
  cycleGapMs: 800,
  unitGapMs: 600,
  advancement: { kind: 'auto' },
};
const span = (r: Range) => r.start + 1 + '–' + r.end;
type T = (zh: string, en: string) => string;
const grainNames = (t: T) => [
  t('意群', 'Phrase'),
  t('句子', 'Sentence'),
  t('多句', 'Count'),
  t('段落', 'Paragraph'),
  t('语义组', 'Semantic'),
  t('时长', 'Duration'),
  t('章节', 'Chapter'),
];
function Num({
  label,
  v,
  set,
  min = 0,
  max = 60000,
  step = 1,
  optional = false,
}: {
  label: string;
  v: number | undefined;
  set: (x: number) => void;
  min?: number;
  max?: number;
  step?: number;
  optional?: boolean;
}) {
  if (max === 60000 && min === 0)
    return (
      <Seconds
        {...{ label, v, set, optional }}
        t={(z, e) => (document.documentElement.lang === 'en' ? e : z)}
      />
    );
  return (
    <input
      aria-label={label}
      type="number"
      min={min}
      max={max}
      step={step}
      placeholder={optional ? '—' : ''}
      value={v === undefined || isNaN(v) ? '' : v}
      onChange={(e) => set(e.target.valueAsNumber)}
    />
  );
}
function Editor({ ctrl, t, jump }: { ctrl: Controller; t: T; jump: (i: number) => void }) {
  const c = ctrl.state.cp;
  const [p, write] = useState(c.pending?.policy ?? c.activePolicy);
  const [undo, history] = useState<Policy[]>([]);
  function set(q: Policy) {
    history((a) => [...a.slice(-19), p]);
    write(q);
  }
  const [when, whenSet] = useState<SwitchRequest['when']>(c.pending?.when ?? 'next_anchor');
  const [keep, retain] = useState(c.pending?.disposition === 'preserve_pending');
  const [add, setAdd] = useState('summary');
  const [open, expand] = useState('');
  const labels = [
    t('目标语全文', 'Target full'),
    t('母语全文', 'Native full'),
    t('母语简化', 'Simplified'),
    t('母语概括', 'Summary'),
    t('母语讲解', 'Explanation'),
  ];
  const gs = grainNames(t);
  const patch = (x: Partial<Policy>) => set({ ...p, ...x });
  const steps = [...p.steps];
  function update(i: number, x: Partial<Step>) {
    steps[i] = { ...steps[i]!, ...x };
    patch({ steps });
  }
  function remove(i: number) {
    const q = { ...p, steps: p.steps.filter((_, k) => k !== i) };
    const ls = p.hierarchy?.layers
      .map((l) => ({ ...l, lo: l.lo - Number(l.lo > i), hi: l.hi - Number(l.hi > i) }))
      .filter((l) => l.hi > l.lo);
    if (ls?.length) q.hierarchy = { version: 1, layers: ls };
    else delete q.hierarchy;
    set(flatten(q, toTree(q)));
  }
  function move(i: number, d: number) {
    const [s] = steps.splice(i, 1);
    steps.splice(i + d, 0, s!);
    patch({ steps });
  }
  function override(i: number, key: 'rate' | 'gapAfterMs' | 'repeatGapMs', v: number) {
    if (!isNaN(v)) return update(i, { [key]: v });
    const s = { ...steps[i]! };
    delete s[key];
    steps[i] = s;
    patch({ steps });
  }
  const optionList = choices.map((k, i) => (
    <option key={k} value={k}>
      {labels[i]}
    </option>
  ));
  const advance = p.advancement;
  let missing = false;
  let report = '',
    invalid = '',
    primary = '',
    candidate: Range | undefined;
  const f = c.storyCursor;
  try {
    primary = compile(p).id ?? '';
    if (f < ctrl.book.content.anchorCount) {
      const q = preview(ctrl.book, p, f);
      missing = !!q.failures.length;
      report = q.failures.length
        ? q.failures
            .map(
              (z) =>
                t('步骤', 'Step') +
                ' ' +
                (1 + p.steps.findIndex((s) => s.id === z.step)) +
                ' ' +
                (z.reason === 'missing_audio'
                  ? t('缺少音频', 'Audio missing')
                  : z.reason === 'missing_representation'
                    ? t('没有对应内容', 'Track missing')
                    : t('当前范围不能可靠拆分', 'No reliable cut for this range')) +
                (z.candidate ? ' → ' + span(z.candidate) : ''),
            )
            .join(', ')
        : t('资源齐备', 'Ready');
      candidate = q.failures.find((z) => z.candidate && z.candidate.start < f)?.candidate;
    } else report = t('已到书末', 'End of book');
  } catch (e) {
    invalid = String(e).includes('LAYER')
      ? t('最多四层，请减少分组或步骤', 'Use at most four levels and 64 nodes')
      : t('请检查播放顺序、主线步骤及次数范围', 'Check the order, progress step and repeat limits');
  }
  const apply = (prefix?: Range, q = p, later = false) => {
    const revision = ctrl.nextIntent();
    const request: SwitchRequest = {
      id: crypto.randomUUID(),
      requestSequence: revision,
      when,
      disposition: keep ? 'preserve_pending' : 'cancel_pending',
      policy: { ...q, revision },
      ...(prefix ? { approvedReplayPrefix: prefix } : {}),
    };
    if (later && ctrl.reviewing) ctrl.onReturn(request);
    else void ctrl.requestPolicy(request);
  };
  const describe = (x: Policy) =>
    gs[grains.indexOf(x.grain.kind)] +
    ' · ' +
    x.steps
      .map((s) => labels[choices.indexOf(value(s.selector))] + (s.count > 1 ? ' ×' + s.count : ''))
      .join(' → ') +
    ' · ×' +
    x.cycleCount;
  return (
    <aside className="card editor" id="plan" tabIndex={-1} aria-label={t('播放策略', 'Listening plan')}>
      <div className="row">
        <h2>
          <Icon name="tune" />
          {t('播放策略', 'Listening plan')}
        </h2>
        <button className="link" onClick={() => set(c.activePolicy)}>
          {t('还原当前', 'Reset draft')}
        </button>
      </div>
      <p className="scopeHint">
        {t('应用仅更改本次收听。长期设置需单独保存。', 'Apply to this journey. Save defaults separately.')}
      </p>
      <h3>{t('播放粒度', 'Listening unit')}</h3>
      <div className="grains">
        {grains.map((k, i) => (
          <button
            key={k}
            data-grain={k}
            aria-pressed={p.grain.kind === k}
            onClick={() =>
              patch({
                grain:
                  k === 'count'
                    ? { kind: k, sentences: 3 }
                    : k === 'duration'
                      ? { kind: k, targetMs: 30000 }
                      : { kind: k },
              })
            }
          >
            {gs[i]}
          </button>
        ))}
      </div>
      {p.grain.kind === 'count' && (
        <label>
          {t('每组句数', 'Sentences')}
          <Num
            label="N"
            v={p.grain.sentences}
            min={1}
            max={1000}
            set={(sentences) => patch({ grain: { kind: 'count', sentences } })}
          />
        </label>
      )}
      {p.grain.kind === 'duration' && (
        <label>
          {t('原速时长', 'Original duration')} (ms)
          <Num
            label="D"
            v={p.grain.targetMs}
            min={1000}
            max={3600000}
            set={(targetMs) => patch({ grain: { kind: 'duration', targetMs } })}
          />
        </label>
      )}
      <Suspense fallback={null}><Layers {...{ p, set, t, primary }} /></Suspense>
      <div className="row">
        <h3>{t('批量调整', 'Batch controls')}</h3>
        <span className="muted">{t('次数含首遍', 'Counts include first play')}</span>
      </div>
      <div className="steps">
        {p.steps.map((s, i) => {
          const k = value(s.selector);
          return (
            <div key={s.id} className="step">
              <div className="stepmain">
                <button
                  className={'num ' + k}
                  title={t('步骤详情', 'Step settings')}
                  onClick={() => expand(open === s.id ? '' : s.id)}
                >
                  {i + 1}
                </button>
                <select
                  aria-label={'Step ' + (i + 1)}
                  value={k}
                  onChange={(e) => update(i, { selector: selector(e.target.value) })}
                >
                  {optionList}
                </select>
                <span className="count">
                  ×
                  <Num
                    label={'Repeat ' + (i + 1)}
                    min={1}
                    max={100}
                    v={s.count}
                    set={(count) => update(i, { count })}
                  />
                </span>
                <button
                  aria-label={'Options ' + (i + 1)}
                  className="rate"
                  onClick={() => expand(open === s.id ? '' : s.id)}
                >
                  {s.rate ?? (k === 'target_full' ? p.rates.target : p.rates.native)}×{' '}
                  <Icon name="down" size={12} />
                </button>
                <button aria-label={'Remove ' + (i + 1)} onClick={() => remove(i)}>
                  <Icon name="close" size={15} />
                </button>
              </div>
              {open === s.id && (
                <div className="detail">
                  <div className="row">
                    <b>{t('步骤设置 · 留空跟随全局', 'Overrides · blank inherits')}</b>
                    <div>
                      <button
                        aria-label="Copy step"
                        onClick={() => patch({ steps: [...steps, { ...s, id: crypto.randomUUID() }] })}
                      >
                        {t('复制', 'Copy')}
                      </button>
                      <button disabled={!i} aria-label="Move up" onClick={() => move(i, -1)}>
                        <Icon name="up" />
                      </button>
                      <button
                        disabled={i === steps.length - 1}
                        aria-label="Move down"
                        onClick={() => move(i, 1)}
                      >
                        <Icon name="down" />
                      </button>
                    </div>
                  </div>
                  <label>
                    {t('语速', 'Speed')} ×
                    <Num
                      label="Step rate"
                      optional
                      min={0.5}
                      max={2.5}
                      step={0.05}
                      v={s.rate}
                      set={(x) => override(i, 'rate', x)}
                    />
                  </label>
                  <label>
                    {t('重复间隔', 'Repeat gap')} {t('秒', 's')}
                    <Num
                      label="Repeat override"
                      optional
                      v={s.repeatGapMs}
                      set={(x) => override(i, 'repeatGapMs', x)}
                    />
                  </label>
                  <label>
                    {t('步骤后间隔', 'Step gap')} {t('秒', 's')}
                    <Num
                      label="Step override"
                      optional
                      v={s.gapAfterMs}
                      set={(x) => override(i, 'gapAfterMs', x)}
                    />
                  </label>
                </div>
              )}
            </div>
          );
        })}
      </div>
      <div className="add">
        <select aria-label="New role" value={add} onChange={(e) => setAdd(e.target.value)}>
          {optionList}
        </select>
        <button
          onClick={() =>
            patch({
              steps: [...steps, { id: crypto.randomUUID(), count: 1, selector: selector(add) }],
            })
          }
        >
          <Icon name="plus" size={16} />
          {t('添加步骤', 'Add step')}
        </button>
      </div>
      <label className="cycle">
        <b>
          <Icon name="loop" />
          {t('整组循环', 'Cycles per unit')}
        </b>
        <span>
          <button
            aria-label="Less cycles"
            disabled={p.cycleCount <= 1}
            onClick={() => patch({ cycleCount: p.cycleCount - 1 })}
          >
            −
          </button>
          <Num
            label="Cycles"
            min={1}
            max={100}
            v={p.cycleCount}
            set={(cycleCount) => patch({ cycleCount })}
          />
          <button
            aria-label="More cycles"
            disabled={p.cycleCount >= 100}
            onClick={() => patch({ cycleCount: p.cycleCount + 1 })}
          >
            +
          </button>
        </span>
      </label>
      <details>
        <summary>
          <Icon name="clock" />
          {t('语速与间隔', 'Speed & gaps')}
          <Icon name="down" size={14} />
        </summary>
        <div className="fields">
          {(['target', 'native'] as const).map((k, i) => (
            <label key={k}>
              {i ? t('母语', 'Native') : t('目标语', 'Target')} ×
              <Num
                label={k}
                v={p.rates[k]}
                min={0.5}
                max={2.5}
                step={0.05}
                set={(x) => patch({ rates: { ...p.rates, [k]: x } })}
              />
            </label>
          ))}
          {(['repeatGapMs', 'stepGapMs', 'cycleGapMs', 'unitGapMs'] as const).map((k, i) => (
            <label key={k}>
              {[t('重复', 'Repeat'), t('步骤', 'Step'), t('循环', 'Cycle'), t('单元', 'Unit')][i]}{' '}
              {t('秒', 's')}
              <Num label={k} v={p[k]} set={(x) => patch({ [k]: x })} />
            </label>
          ))}
        </div>
      </details>
      <details>
        <summary>
          <Icon name="wave" />
          {t('主线推进与预检', 'Advancement & preview')}
          <Icon name="down" size={14} />
        </summary>
        <label>
          {t('以此步骤记录阅读进度', 'Track progress with')}
          <select
            aria-label="Primary"
            value={advance.kind === 'explicit' ? advance.stepId : ''}
            onChange={(e) =>
              patch({
                advancement: e.target.value
                  ? {
                      kind: 'explicit',
                      stepId: e.target.value,
                      allowReduced: false,
                    }
                  : { kind: 'auto' },
              })
            }
          >
            <option value="">{t('自动', 'Auto')}</option>
            {steps.map((s, i) => (
              <option key={s.id} value={s.id}>
                {i + 1} · {labels[choices.indexOf(value(s.selector))]}
              </option>
            ))}
          </select>
        </label>
        {advance.kind === 'explicit' &&
          steps.find((s) => s.id === advance.stepId)?.selector.role === 'native_support' && (
            <label>
              <input
                type="checkbox"
                checked={advance.allowReduced}
                onChange={(e) =>
                  patch({
                    advancement: { ...advance, allowReduced: e.target.checked },
                  })
                }
              />
              {t('授权简化或概括推进（不计全文）', 'Allow reduced advancement, no full credit')}
            </label>
          )}
        <p>
          {t('当前草稿', 'Draft')} · {describe(p)}
        </p>
        <p>
          {t('主步骤', 'Primary')} {1 + steps.findIndex((s) => s.id === primary)} · {report}
        </p>
      </details>
      <button
        disabled={!undo.length}
        onClick={() => {
          write(undo.at(-1)!);
          history(undo.slice(0, -1));
        }}
      >
        {t('撤销', 'Undo')}
      </button>

      <div className="timing">
        <select
          aria-label="When"
          disabled={keep}
          value={keep ? 'next_cycle' : when}
          onChange={(e) => whenSet(e.target.value as SwitchRequest['when'])}
        >
          <option value="now">{t('立即生效', 'Now')}</option>
          <option value="next_anchor">{t('下个锚点', 'Next anchor')}</option>
          <option value="next_cycle">{t('本组结束', 'After group')}</option>
        </select>
        <select
          aria-label="Disposition"
          value={keep ? 'keep' : 'cancel'}
          onChange={(e) => retain(e.target.value === 'keep')}
        >
          <option value="cancel">{t('取消旧剩余步骤', 'Cancel remaining')}</option>
          <option value="keep">{t('保留旧组全部步骤', 'Preserve remaining')}</option>
        </select>
      </div>
      {invalid && <p role="alert">{invalid}</p>}
      {missing && <p role="alert">{report}</p>}
      {candidate && (
        <button
          className="link"
          onClick={() => {
            if (confirm(t('确认扩大重听范围？', 'Replay prefix?') + span(candidate)))
              apply({ ...candidate, end: f });
          }}
        >
          {t('授权重听前缀', 'Approve replay prefix')} {candidate.start}–{f}
        </button>
      )}
      <button className="apply" disabled={!!invalid} onClick={() => apply()}>
        <Icon name="check" />
        {t('应用策略', 'Apply plan')}
      </button>
      <Suspense fallback={null}>
        <Listening
          {...{ ctrl, t, p, set, when, keep }}
          timing={retain}
          changeTime={whenSet}
          commit={(q, later) => apply(undefined, q, later)}
          jump={jump}
        />
      </Suspense>
      <Suspense fallback={null}><Scopes b={bookId} p={p} set={set} invalid={!!invalid} t={t} /></Suspense>
      <div className="foot" aria-live="polite">
        {t('当前', 'Active')} · {describe(c.activePolicy)}
      </div>
      {c.pending && (
        <div className="notice">
          {t('待生效', 'Pending')} · {effective(c.pending)} · {describe(c.pending.policy)}{' '}
          <button onClick={() => ctrl.cancelPending(c.pending!.id)}>{t('撤销', 'Cancel')}</button>
        </div>
      )}
    </aside>
  );
}
function App() {
  useEffect(() => {
    countHost('mounts');
    return () => countHost('unmounts');
  }, []);
  const page = useView();
  const [online, network] = useState(navigator.onLine);
  useEffect(() => {
    const update = () => network(navigator.onLine);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);
  const [query, search] = useState('');
  const [stars, only] = useState(false);
  useEffect(() => {
    if (location.hash && (page === 'editor' || page === 'player'))
      document.getElementById(page === 'player' ? 'listen' : 'plan')?.focus({ preventScroll: true });
  }, [page]);

  const [english, language] = useState(!account && localStorage.getItem('gf-lang') === 'en');
  const t: T = (z, e) => (english ? e : z);
  useEffect(() => {
    document.documentElement.lang = english ? 'en' : 'zh-Hans';
  }, [english]);
  const [diagnostics, showDiagnostics] = useState(false);
  const [status, report] = useState('…');
  const [ctrl, attach] = useState<Controller>();
  const [error, warn] = useState('');
  const [authorized, authorize] = useState(!account);
  const o = useOptions(authorized && !!ctrl);
  const [revealed, reveal] = useState('');
  useEffect(() => {
    ctrl?.audio.setVolume(o.local.volume);
  }, [ctrl, o.local.volume]);
  const shownAt =
    ctrl?.focused?.focus?.job.slice.range.start ??
    ctrl?.state.cp.focus?.job.slice.range.start ??
    ctrl?.state.cp.storyCursor;
  useEffect(() => reveal(''), [shownAt, o.study.rule]);
  const [book, ready] = useState<SpeechBook>();
  const [, refresh] = useState(0);
  const [lib, store] = useState<Library>();
  const [hide, hideNative] = useState(false);
  const [tab, choose] = useState('full');
  const [saved, restored] = useState(false);
  const tick = () => refresh((x) => x + 1);
  async function connect(l: Library, take = false, start?: number) {
    try {
      if (take && account) {
        await l.reserve();
        await loadProfile();
        await pull(l);
        take = false;
      }
      const { state, restore } = await l.claim(
        ctrl?.state.cp.activePolicy ?? preference(bookId) ?? preference('default') ?? defaults,
        take,
        start,
      );
      await windowFor(l.book, state.cp);
      ctrl?.close();
      const host = new Controller(l.book, state, l.device, l, path, tick);
      if (restore) {
        const r = await host.dispatch({
          kind: 'restore',
          freshAttempt: true,
          runId: crypto.randomUUID(),
        });
        if (!r.ok) {
          host.close();
          throw Error(r.error.code);
        }
      }
      restored(restore);
      warn('');
      attach(host);
      return host;
    } catch (e) {
      warn(String(e));
    }
  }
  useEffect(() => {
    void (async () => {
      let offline = false;
      if (account)
        try {
          await loadProfile();
        } catch (e) {
          if (!offlineAccess(e)) throw e;
          offline = true;
          report('离线 · Offline');
        }
      authorize(true);
      const data = fc
        ? { ok: true as const, value: await paged(fc) }
        : { ok: true as const, value: await path.read() };

      ready(data.value);
      const l = await Library.connect(
        data.value.manifest,
        account,
        false,
        path instanceof LocalPrivateSource ? path.identity : undefined,
      );
      store(l);
      if (account && !offline) {
        report(t('恢复中', 'Restoring'));
        language(profile?.settings.find((x) => x.scope === 'language')?.data === '"en"');
        try {
          await pull(l);
        } catch (e) {
          if (offlineAccess(e) && (await l.info())) {
            report('离线 · Offline');
            await connect(l);
            return;
          }
          if (!String(e).includes('CONFLICT') || (await l.staged()) || !(await l.info())) throw e;
          delivery.set(bookId, 'conflict');
          report('CONFLICT');
        }
      }
      if (offline && !(await l.info())) throw Error('OFFLINE_NO_CHECKPOINT');
      await connect(l);
    })().catch((e) => warn(String(e)));
  }, []);
  useEffect(() => {
    if (!lib || !ctrl) return;
    const lost = () => {
      ctrl.close();
      attach(undefined);
      warn('READ_ONLY');
    };
    const check = () =>
      lib
        .renew()
        .then((ok) => {
          if (!ok) lost();
        })
        .catch(lost);
    const timer = setInterval(check, 3000);
    const release = () => {
      void ctrl
        .pause()
        .then(() => lib.renew(true))
        .catch(() => {});
    };
    const key = (e: KeyboardEvent) => {
      if (e.code === 'Space' && (e.target === document.body || (e.target as HTMLElement)?.id === 'listen')) {
        e.preventDefault();
        void toggle();
      }
    };
    window.addEventListener('keydown', key);
    window.addEventListener('pagehide', release);
    return () => {
      clearInterval(timer);
      window.removeEventListener('keydown', key);
      window.removeEventListener('pagehide', release);
    };
  }, [ctrl, lib]);
  useEffect(() => {
    if (!account || !lib || !ctrl) return;
    let busy = false,
      closed = false;
    const others = new Map<string, Library>();
    const releaseOthers = () => {
      for (const other of others.values()) other.close();
      others.clear();
    };
    let again = false,
      debounce = 0;
    const flush = async (urgent = false) => {
      if (closed) return;
      if (busy) {
        again ||= urgent;
        return;
      }
      busy = true;
      try {
        await flushShelf(lib, others, urgent);
        if (!closed)
          report(
            Array.from(
              delivery,
              ([b, v]) =>
                (b === selected ? t('本书', 'This book') : b.slice(0, 8)) +
                ' ' +
                (v === 'local'
                  ? t('本机', 'Local')
                  : v === 'conflict'
                    ? t('冲突 · 同步暂停', 'Conflict · Sync paused')
                    : v === 'retry'
                      ? t('待重试', 'Retry')
                      : v === 'pending'
                        ? t('待同步', 'Pending')
                        : t('已同步', 'Synced')),
            ).join(' · '),
          );
      } catch {
        if (!closed) report('存储不可用 · Storage unavailable');
      } finally {
        busy = false;
        if (closed) releaseOthers();
        else if (again) {
          again = false;
          void flush(true);
        }
      }
    };
    const immediate = () => {
      clearTimeout(debounce);
      return flush(true);
    };
    lib.critical = (merge) => {
      clearTimeout(debounce);
      if (merge) debounce = window.setTimeout(immediate, 350);
      else void immediate();
    };
    const hide = () => {
      if (document.hidden) void immediate();
    };
    window.addEventListener('online', immediate);
    window.addEventListener('pagehide', immediate);
    document.addEventListener('freeze', immediate);
    document.addEventListener('visibilitychange', hide);
    bindFlush(async () => {
      await immediate();
      for (let i = 0; i < 30 && busy; i++) await new Promise((r) => setTimeout(r, 20));
    });
    void immediate();
    const timer = setInterval(() => void flush(), 2500);
    return () => {
      closed = true;
      bindFlush();
      delete lib.critical;
      window.removeEventListener('online', immediate);
      window.removeEventListener('pagehide', immediate);
      document.removeEventListener('freeze', immediate);
      document.removeEventListener('visibilitychange', hide);
      clearTimeout(debounce);
      clearInterval(timer);
      if (!busy) releaseOthers();
    };
  }, [ctrl, lib, english]);
  const [capable, support] = useState(false);
  const [background, allow] = useState(false);
  useEffect(() => {
    if (!ctrl || !('mediaSession' in navigator)) return;
    const media = navigator.mediaSession;
    const actions: MediaSessionAction[] = [];
    const bind = (action: MediaSessionAction, fn: () => void) => {
      try {
        media.setActionHandler(action, fn);
        actions.push(action);
      } catch {
        /* capability varies by action */
      }
    };
    bind('play', () => {
      if (!['playing', 'gap'].includes(ctrl.state.cp.status) && (!document.hidden || ctrl.background))
        void ctrl.play();
    });
    bind('pause', () => void ctrl.pause());
    bind('stop', () => void ctrl.pause());
    for (const [key, label] of [
      ['previoustrack', 'Previous'],
      ['nexttrack', 'Next'],
    ] as const)
      bind(key, () => {
        if (document.hidden) {
          void ctrl.pause();
          warn(t('请返回页面确认跳转', 'Return to confirm navigation'));
          return;
        }
        document.querySelector<HTMLButtonElement>('[aria-label="' + label + '"]')?.click();
      });
    support(actions.includes('play') && actions.includes('pause'));
    if (typeof MediaMetadata !== 'undefined')
      media.metadata = new MediaMetadata({
        title: selected ? 'GlottoFlux' : long ? '夜渡 · The Night Ferry' : '雨中的信 · A Letter in the Rain',
        artist: 'GlottoFlux',
      });
    const off = ctrl.subscribe(({ checkpoint: c }) => {
      media.playbackState = ['playing', 'gap'].includes(c.status) ? 'playing' : 'paused';
    });
    return () => {
      off();
      for (const k of actions) media.setActionHandler(k, null);
      media.playbackState = 'none';
      media.metadata = null;
    };
  }, [ctrl]);
  useEffect(() => {
    if (ctrl) ctrl.background = background && capable;
  }, [ctrl, background, capable]);
  const readingStep = (ctrl?.focused ?? ctrl?.state.cp)?.focus?.job.stepId;
  useEffect(() => {
    if (!readingStep || !ctrl) return;
    const role = (ctrl.focused ?? ctrl.state.cp).activePolicy.steps.find(
      (z) => z.id === readingStep,
    )?.selector;
    choose(role?.role === 'native_support' ? role.supportKind : 'full');
  }, [readingStep, ctrl, ctrl?.focused?.runId, ctrl?.state.cp.activePolicy.revision]);
  async function toggle() {
    if (!ctrl) return;
    restored(false);
    if (ctrl.reviewing) await ctrl.holdFocus();
    else if (['playing', 'gap'].includes(ctrl.state.cp.status)) await ctrl.pause();
    else await ctrl.play();
  }
  const header = (
    <header>
      <Navigation page={page} t={t} />
      <div className="shell">
        <a className="logo" href="#home">
          <span>
            <img width="36" src="./flux.svg" alt="" />
          </span>
          GlottoFlux <small>语样</small>
        </a>
        <div className="tools">
          <Theme t={t} />
          <Icon name="book" />
          <select
            aria-label="Book"
            value={bookId}
            onChange={async (e) => {
              const id = e.target.value;
              if (ctrl) await ctrl.pause();
              if (lib && ctrl) {
                await beforeLeave();
                await lib.renew(true);
              }
              sessionStorage.removeItem(privateKey);
              location.href = './?book=' + id;
            }}
          >
            {selected && <option value={selected}>{t('本机书籍', 'Local book')}</option>}
            <option value="F-A">{t('雨中的信', 'A Letter in the Rain')}</option>
            <option value="F-B">{t('夜渡', 'The Night Ferry')}</option>
          </select>
          <button
            onClick={() => {
              if (account) void save('language', english ? 'zh' : 'en').catch((e) => report(String(e)));
              else localStorage.setItem('gf-lang', english ? 'zh' : 'en');
              language(!english);
            }}
          >
            {english ? '中文' : 'EN'}
          </button>
        </div>
      </div>
      {lib && ctrl && delivery.get(bookId) === 'conflict' && (
        <div className="shell notice">
          {t('独立本地分支，未上传。', 'Local branch retained, not uploaded.')}
          <button
            aria-label="Archive branch"
            onClick={async () => {
              if (
                !confirm(
                  t(
                    '保留本机分支并切换到远端？替换上次封存，合并可确认的累计时长。',
                    'Replace prior archive, reconcile listening totals and switch to server copy?',
                  ),
                )
              )
                return;
              await ctrl.pause();
              try {
                const packet = await lib.batch(true);
                if (packet && packet.delta.some(Boolean)) {
                  const { b, key, v, delta } = packet;
                  await api('settle', { b, key, v, delta });
                }
                await lib.archiveBranch();
                ctrl.close();
                location.reload();
              } catch (e) {
                report(String(e));
              }
            }}
          >
            {t('封存本地并恢复远端', 'Archive and restore remote')}
          </button>
        </div>
      )}
      {fc ? (
        <div className="shell">
          F-C · {fc} · {t('合成压力夹具 · 仅本机', 'Synthetic fixture · Local only')}{' '}
          <a href="./">GlottoFlux</a>
        </div>
      ) : (
        authorized && (
          <Suspense fallback={null}>
            <Account
              pause={async () => {
                if (ctrl && (ctrl.reviewing || ['playing', 'gap'].includes(ctrl.state.cp.status)))
                  await ctrl.pause();
              }}
              t={t}
              status={status}
              book={book?.manifest}
            />
          </Suspense>
        )
      )}{' '}
    </header>
  );
  if ((page === 'services' || page === 'texts' || page === 'audio') && (!ctrl || !book || !lib)) {
    // Local configuration/import UI remains usable even when another tab owns playback
    // (READ_ONLY) and never rebuilds or takes over the playback host.
    return (
      <div className="studio" data-view={page}>
        {header}
        <main className="shell layout">
          <div className="left">
            {page === 'services' ? (
              <Suspense fallback={<WorkspaceSuspense t={t} />}>
                <ServiceCenter
                  t={t}
                  owner={account}
                  pausePlayback={async () => {
                    if (ctrl && (ctrl.reviewing || ['playing', 'gap'].includes(ctrl.state.cp.status)))
                      await ctrl.pause();
                  }}
                />
              </Suspense>
            ) : page === 'texts' ? (
              <Suspense fallback={<WorkspaceSuspense t={t} />}>
                <TextWorkspace t={t} owner={account} />
              </Suspense>
            ) : (
              <Suspense fallback={<WorkspaceSuspense t={t} />}>
                <AudioWorkspace
                  t={t}
                  owner={account}
                  pausePlayback={async () => {
                    if (ctrl && (ctrl.reviewing || ['playing', 'gap'].includes(ctrl.state.cp.status)))
                      await ctrl.pause();
                  }}
                />
              </Suspense>
            )}
          </div>
        </main>
      </div>
    );
  }
  if (!ctrl || !book || !lib)
    return (
      <div className="studio" data-view="loading">
        {header}
        <main className="shell empty">
          {error || t('正在校验本地故事…', 'Checking story…')}
          {error && account && (
            <button onClick={() => location.reload()}>
              {t('恢复中断 · 重新核验', 'Recovery interrupted · Retry')}
            </button>
          )}
          {lib && error.includes('READ_ONLY') && (
            <button
              className="apply"
              onClick={() => {
                if (
                  confirm(
                    t('接管会停止旧会话，可能重听未确认部分。', 'Take over? Unconfirmed audio may replay.'),
                  )
                )
                  void connect(lib, true);
              }}
            >
              {t('接管播放', 'Take over')}
            </button>
          )}
        </main>
      </div>
    );
  const s = ctrl.state,
    c = s.cp,
    f = c.storyCursor,
    x = c.cycle,
    j = c.focus?.job,
    p = c.activePolicy;
  const b = book.manifest,
    N = b.content.anchorCount,
    at = j?.slice.range.start ?? Math.min(f, N - 1);
  const index = cues(b.structures);
  const chapters = index.chapter.list;
  const ch = index.chapter.index(ctrl.focused?.focus?.job.slice.range.start ?? at);
  const chapter = chapters[ch]!.range;
  const playing = ctrl.focused
    ? ctrl.focused.status === 'playing' || ctrl.focused.status === 'gap'
    : c.status === 'playing' || c.status === 'gap';
  const heard = fc ? undefined : index.sentence.previous(f);
  const active = p.steps[x?.stepIndex ?? 0]!;
  const current =
    (ctrl.focused?.cycle ? leaf(ctrl.focused.cycle) : x ? leaf(x) : undefined) ??
    index.sentence.at(at)!.range;
  const pct = fc ? Math.floor((f * 100000) / N) / 1000 : Math.round((f * 100) / N);

  const mood = {
    playing: t('播放中', 'Playing'),
    ready: t('待播放', 'Ready'),
    paused: t('已暂停', 'Paused'),
    gap: t('间隔', 'Gap'),
    finished: t('已结束', 'Finished'),
    blocked: t('资源阻塞', 'Blocked'),
    error: t('播放失败', 'Failed'),
  }[c.status];
  async function jump(to: number, back = false, retain = false) {
    if (!ctrl || !lib) return;
    if (retain && to === ctrl.state.cp.storyCursor && !ctrl.state.cp.cycle) return;
    if (retain && to < N) {
      try {
        if (preview(b, p, to).failures.length) throw Error();
      } catch {
        window.alert(t('目标位置资源缺失或无法安全切分', 'Missing media or unsafe boundary'));
        return;
      }
    }
    if (!back && to === ctrl.state.cp.storyCursor && ctrl.state.cp.cycle) {
      if (
        !confirm(
          t('取消本组剩余任务并留在主线位置？', 'Cancel remaining steps at the current story position?'),
        )
      )
        return;
      if (ctrl.reviewing) await ctrl.endFocus();
      if (!(await ctrl.pause()).ok) return;
      await ctrl.requestPolicy({
        id: crypto.randomUUID(),
        requestSequence: ctrl.nextIntent(),
        when: 'next_anchor',
        disposition: 'cancel_pending',
        policy: ctrl.state.cp.activePolicy,
      });
      if (retain && playing) await ctrl.play();
      return;
    }
    const fork = back || to <= ctrl.state.cp.storyCursor;
    if (
      !confirm(
        (fork
          ? t('覆盖本书当前进度？', 'Replace the current position?')
          : t('确认跳过未听范围？', 'Skip unheard range?')) +
          ' → ' +
          Math.round((to / N) * 1000) / 10 +
          '%',
      )
    )
      return;
    if (ctrl.reviewing) await ctrl.endFocus();
    if (!(await ctrl.pause()).ok) return;
    const host = fork
      ? await connect(lib, false, to)
      : (await ctrl.seekExplicit(to, 'navigation')).ok
        ? ctrl
        : undefined;
    if (!host) {
      window.alert(t('定位失败', 'Seek failed'));
      return;
    }
    if (retain && playing && to < N) await host.play();
  }
  const shown = ctrl.focused?.focus?.job.slice.range.start ?? at;
  const allowed = ctrl.focused?.cycle ? leaf(ctrl.focused.cycle) : current;
  const range = index.paragraph.at(shown)?.range ?? allowed;
  const lines =
    page !== 'lyrics'
      ? []
      : b.representations.filter(
          (r) =>
            (!hide || r.role === 'target_full') &&
            r.kind === tab &&
            r.range.start < range.end &&
            range.start < r.range.end &&
            (r.role !== 'native_support' ||
              r.spans.some((z) => z.range.start >= allowed.start && z.range.end <= allowed.end)),
        );
  const roles = [
    t('目标语全文', 'Target full'),
    t('母语全文', 'Native full'),
    t('简化', 'Simple'),
    t('概括', 'Summary'),
    t('讲解', 'Notes'),
  ];
  const i = choices.indexOf(value(active.selector));
  const hint = s.problem;
  const explain = (code: string) =>
    (
      ({
        missing_audio: t('缺少音频，请重新导入对应语音', 'Missing audio. Reimport the matching files.'),
        missing_representation: t('缺少对应内容', 'Missing text'),
        unsafe_boundary: t('没有可信切分点', 'No trusted cut'),
        incompatible: t('资源版本或上下文不兼容', 'Version or context mismatch'),
        ASSET_MISSING: t('音频文件不可用', 'Audio file missing'),
        ASSET_DIGEST: t('音频校验失败', 'Audio digest mismatch'),
        AUDIO_PERMISSION: t('请允许网页播放声音或使用本机安全连接', 'Allow playback on a secure origin'),
        PAGE_UNAVAILABLE: t(
          '章节载入失败，请检查连接后重新加载',
          'Chapter unavailable · Check connection and reload',
        ),
        INTERRUPTED: t('系统中断音频，请手动继续', 'Audio interrupted · Resume manually'),
        RENDER_TIMEOUT: t('后台渲染已停止，请手动继续', 'Background renderer stopped · Resume manually'),
        STALE_WRITER: t('写入权已转移', 'Another tab took over'),
      }) as Record<string, string>
    )[code] ?? code;
  const title =
    path instanceof LocalPrivateSource
      ? path.title
      : long
        ? t('夜渡', 'The Night Ferry')
        : t('雨中的信', 'A Letter in the Rain');
  const live = ctrl.focused ?? c,
    clip = live.focus,
    source = clip?.job.slice,
    pos = source?.range.start ?? at;
  const sentence = index.sentence.at(pos)?.range ?? current;
  const spoken = source && source.range.end > sentence.end ? source.range : sentence;
  const currentStep = live.activePolicy.steps[live.cycle?.stepIndex ?? 0]!;
  const revealKey = pos + '-' + (source?.range.end ?? sentence.end);
  const visible = display(
    currentStep,
    live.cycle?.repeatIndex ?? 0,
    o.study.rule,
    o.study.after,
    revealed === revealKey,
  );
  const canRead = visible.native && !hide && o.local.language !== 'target';
  const toggleNative =
    visible.tap && !hide && o.local.language !== 'target' ? (
      <button className="reveal" onClick={() => reveal(visible.native ? '' : revealKey)}>
        {visible.native ? t('收起母语', 'Hide native') : t('揭示母语', 'Reveal native')}
      </button>
    ) : null;
  const seek = (n: number) => void jump(n, false, true);
  const entries = [
    ['F-A', t('雨中的信', 'A Letter in the Rain')],
    ['F-B', t('夜渡', 'The Night Ferry')],
  ] as const;
  function switchBook(id: string) {
    if (id === bookId) {
      location.hash = 'player';
      return;
    }
    const el = document.querySelector<HTMLSelectElement>('[aria-label=Book]')!;
    el.value = id;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  const panel = (key: string) =>
    document.querySelector<HTMLButtonElement>('[data-panel="' + key + '"]')?.click();
  return (
    <div className="studio" data-reduce={o.local.reduced} data-view={page}>
      <datalist id="gaps">
        {[0, 0.25, 0.5, 1, 1.5, 2, 3, 5].map((x) => (
          <option key={x} value={x} />
        ))}
      </datalist>
      {header}
      {!online && (
        <p role="status" className="offline">
          {t('当前离线 · 仅使用本机资源', 'Offline · local resources only')}
        </p>
      )}
      <main className="shell layout">
        <div className="left">
          {page === 'services' && (
            <Suspense fallback={<WorkspaceSuspense t={t} />}>
              <ServiceCenter
                t={t}
                owner={account}
                pausePlayback={async () => {
                  if (ctrl && (ctrl.reviewing || ['playing', 'gap'].includes(ctrl.state.cp.status)))
                    await ctrl.pause();
                }}
              />
            </Suspense>
          )}
          {page === 'texts' && (
            <Suspense fallback={<WorkspaceSuspense t={t} />}>
              <TextWorkspace t={t} owner={account} />
            </Suspense>
          )}
          {page === 'audio' && (
            <Suspense fallback={<WorkspaceSuspense t={t} />}>
              <AudioWorkspace
                t={t}
                owner={account}
                pausePlayback={async () => {
                  if (ctrl && (ctrl.reviewing || ['playing', 'gap'].includes(ctrl.state.cp.status)))
                    await ctrl.pause();
                }}
              />
            </Suspense>
          )}
          {page === 'home' && (
            <section className="landing">
              <h1>{t('听见故事', 'Listen in')}</h1>
              <a className="continue" href="#player">
                <Cover id={bookId} />
                <div>
                  <small>{t('继续收听', 'Continue listening')}</small>
                  <h2>{title}</h2>
                  <p>
                    {t('第 ' + (ch + 1) + ' 章', 'Chapter ' + (ch + 1))} · {pct}%
                  </p>
                  <progress value={f} max={N} />
                </div>
                <Glyph k="player" />
              </a>
              <h2>{t('探索书库', 'Explore')}</h2>
              <div className="homeGrid">
                {entries.map(([id, name]) => (
                  <button key={id} onClick={() => switchBook(id)}>
                    <Cover id={id} />
                    <b>{name}</b>
                  </button>
                ))}
                <a href="#library">
                  <Glyph k="library" />
                  {t('导入本机内容', 'Import local books')}
                </a>
                <a href="#modes">
                  <Glyph k="modes" />
                  {t('收听模式', 'Listening modes')}
                </a>
                <a href="#services">
                  <Glyph k="services" />
                  {t('AI 服务中心', 'AI Service Center')}
                </a>
                <a href="#texts">
                  <Glyph k="texts" />
                  {t('导入文本小说', 'Import text novels')}
                </a>
                <a href="#audio">
                  <Glyph k="audio" />
                  {t('导入原声音频', 'Import original audio')}
                </a>
              </div>
            </section>
          )}
          {page === 'library' && (
            <section className="shelf">
              <h1>{t('我的书库', 'Library')}</h1>
              <input
                type="search"
                aria-label="Search library"
                placeholder={t('搜索本机书名', 'Search this device')}
                value={query}
                onChange={(e) => search(e.target.value)}
              />
              <button aria-pressed={stars} onClick={() => only(!stars)}>
                <Glyph k="heart" />
                {t('收藏', 'Favorites')}
              </button>
              <h3>{t('公共示例', 'Public stories')}</h3>
              <div className="books">
                {entries
                  .filter(
                    ([id, name]) =>
                      (!stars || localStorage.getItem(starKey(id))) &&
                      name.toLowerCase().includes(query.toLowerCase()),
                  )
                  .map(([id, name]) => (
                    <button key={id} onClick={() => switchBook(id)}>
                      <Cover id={id} />
                      {name}
                    </button>
                  ))}
              </div>
              <PrivateShelf
                t={t}
                pause={async () => {
                  await ctrl.pause();
                }}
                query={query}
                stars={stars}
              />
              <p>
                <a href="#texts">
                  {t('导入/阅读本地文本小说（TXT/EPUB，无需联网或 AI）', 'Import/read local text novels (TXT/EPUB, no network/AI)')}
                </a>
                {' · '}
                <a href="#audio">
                  {t('导入/收听本地原声音频（MP3/WAV/FLAC/M4A 等）', 'Import/listen local original audio (MP3/WAV/FLAC/M4A etc.)')}
                </a>
              </p>
            </section>
          )}
          {page === 'lyrics' && (
            <Reader {...{ book, ctrl, t, at: pos, jump: seek, o, canRead, visible, toggleNative }} />
          )}
          <section className="card listen">
            <div className="hero">
              <Cover id={bookId} />
              <div className="heroText" id="listen" tabIndex={-1}>
                <div className="mobileActions">
                  <Favorite id={bookId} t={t} />
                  <button onClick={() => panel('sleep')} aria-label="Sleep timer">
                    <Icon name="clock" />
                  </button>
                </div>
                <div className="kicker">
                  <Glyph k="focus" />{' '}
                  {ctrl.reviewing
                    ? t('正在精听 · 原书进度已保留', 'Focus · position saved')
                    : t('正在播放', 'NOW PLAYING')}
                </div>
                <h1>{title}</h1>
                {fc ? (
                  <label>
                    {t('章节', 'Chapter')} {Math.floor(at / 16) + 1} / {fc / 16}
                    <input
                      aria-label="Go to chapter"
                      type="number"
                      min={1}
                      max={fc / 16}
                      placeholder="↵"
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && e.currentTarget.checkValidity() && e.currentTarget.value)
                          void jump((e.currentTarget.valueAsNumber - 1) * 16);
                      }}
                    />
                  </label>
                ) : (
                  <select
                    aria-label="Chapter"
                    value={ch}
                    onChange={(e) => jump(chapters[Number(e.target.value)]!.range.start)}
                  >
                    {chapters.map((z, k) => (
                      <option key={z.id} value={k}>
                        {t('第 ' + (k + 1) + ' 章', 'Chapter ' + (k + 1))} ·{' '}
                        {selected
                          ? ''
                          : long
                            ? [
                                t('绿皮本', 'The notebook'),
                                t('旧旅馆', 'The hotel'),
                                t('午夜汽笛', 'Midnight'),
                              ][k]
                            : [t('匿名来信', 'Unsigned'), t('河岸', 'The bank')][k]}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </div>
            <div className="transport">
              <div className="excerpt">
                {spoken !== sentence && (
                  <small>{t('当前音频覆盖多句', 'Audio spans several sentences')}</small>
                )}
                {visible.target && <h2>{sentences(book, spoken.start, spoken.end, 'target_full')}</h2>}
                {toggleNative}
                {canRead && (
                  <p>
                    {sentences(book, spoken.start, spoken.end, 'native_full') ||
                      t('暂无母语内容', 'Native text unavailable')}
                  </p>
                )}
                <a href="#lyrics">
                  <Glyph k="lyrics" />
                  {t('同步阅读', 'Read along')}
                </a>
                <button onClick={() => panel('focus')}>
                  <Glyph k="focus" />
                  {t('精听', 'Focus')}
                </button>
                <button
                  className="assist"
                  onClick={() => document.querySelector<HTMLButtonElement>('[data-native]')?.click()}
                >
                  <Glyph k="lyrics" />
                  {t('母语', 'Native')}
                </button>
                <button
                  aria-label="Immersive"
                  onClick={() => (location.hash = page === 'wide' ? 'player' : 'wide')}
                >
                  <Glyph k="wide" />
                  {page === 'wide' ? t('收起', 'Exit') : t('沉浸', 'Immerse')}
                </button>
              </div>
              <div className="row">
                <strong>
                  {t('故事进度', 'Story progress')} <em data-testid="frontier">{pct}%</em>
                </strong>
                <span className="muted">
                  {t('本章', 'Chapter')}{' '}
                  {Math.min(
                    100,
                    Math.max(0, Math.round(((f - chapter.start) * 100) / (chapter.end - chapter.start))),
                  )}
                  %
                </span>
              </div>
              <div
                className="bar"
                role="progressbar"
                aria-label={t('故事进度', 'Story progress')}
                aria-valuenow={f}
                aria-valuemax={N}
              >
                <div style={{ width: pct + '%' }} />
                {!fc &&
                  chapters
                    .slice(1)
                    .map((z) => <i key={z.id} style={{ left: (z.range.start / N) * 100 + '%' }} />)}
              </div>
              <footer className="dock">
                <div className="song">
                  <a href="#player">
                    <Cover id={bookId} />
                    <div>
                      <b>{title}</b>
                      <small>
                        {t('第 ' + (ch + 1) + ' 章', 'Chapter ' + (ch + 1))} · {pct}%
                      </small>
                    </div>
                  </a>
                  <Favorite id={bookId} t={t} />
                </div>
                <div className="toolsRight">
                  <button aria-label="Listening modes" onClick={() => panel('modes')}>
                    <Glyph k="modes" />
                  </button>
                  <button aria-label="Timer" onClick={() => panel('sleep')}>
                    <Icon name="clock" />
                  </button>
                  <Glyph k="volume" />
                  <input
                    aria-label="Volume"
                    type="range"
                    min="0"
                    max="1"
                    step=".01"
                    value={o.local.volume}
                    onChange={(e) => o.update({ volume: +e.target.value })}
                  />
                </div>
                <Timeline
                  key={ch}
                  {...{
                    book,
                    ctrl,
                    t,
                    o,
                    r: chapter,
                    ch,
                    step: currentStep,
                    pos,
                    seek,
                    showNative: canRead,
                    showTarget: visible.target,
                  }}
                >
                  <div className="controls">
                    <button
                      aria-label="Replay"
                      title={t('临时重听当前单元', 'Replay unit')}
                      onClick={() => document.querySelector<HTMLButtonElement>('[data-again]')?.click()}
                    >
                      <Icon name="again" size={21} />
                    </button>
                    <button
                      aria-label="Previous"
                      disabled={sentence.start === 0}
                      title={t('上一句', 'Previous sentence')}
                      onClick={() => {
                        const prev = index.sentence.previous(sentence.start);
                        if (prev) seek(prev.range.start);
                        else alert(t('上一句不在当前窗口', 'Previous sentence unavailable'));
                      }}
                    >
                      <Icon name="back" size={24} />
                    </button>
                    <button
                      title={playing ? t('暂停', 'Pause') : t('播放', 'Play')}
                      className="play"
                      aria-label={playing ? 'Pause' : 'Play'}
                      onClick={toggle}
                    >
                      <Icon name={playing ? 'pause' : 'play'} size={29} />
                    </button>
                    <button
                      aria-label="Next"
                      title={t('下一句', 'Next sentence')}
                      disabled={sentence.end >= N}
                      onClick={() => seek(sentence.end)}
                    >
                      <Icon name="next" size={24} />
                    </button>
                    <button
                      className="speed"
                      aria-label="Step speed"
                      title={t('立即调整当前步骤语速', 'Change step speed now')}
                      onClick={() => {
                        if (ctrl.reviewing) {
                          panel('focus');
                          return;
                        }
                        const rate = Number(
                          prompt(t('当前步骤语速 0.5–2.5', 'Step rate 0.5–2.5'), String(j?.rate ?? 1)),
                        );
                        if (
                          c.pending &&
                          rate &&
                          !confirm(
                            t(
                              '变更将替换待生效策略，继续？',
                              'Replace the pending plan with this speed change?',
                            ),
                          )
                        )
                          return;
                        const revision = ctrl.nextIntent();
                        if (rate && (!Number.isFinite(rate) || rate < 0.5 || rate > 2.5)) {
                          warn(t('请选择 0.5–2.5 倍速', 'Choose between 0.5 and 2.5'));
                          return;
                        }
                        if (rate)
                          void ctrl.requestPolicy({
                            id: crypto.randomUUID(),
                            requestSequence: revision,
                            when: 'now',
                            disposition: 'cancel_pending',
                            policy: {
                              ...p,
                              revision,
                              steps: p.steps.map((z) => (z.id === active.id ? { ...z, rate } : z)),
                            },
                          });
                      }}
                    >
                      {live.focus?.job.rate ?? active.rate ?? (i === 0 ? p.rates.target : p.rates.native)}×
                    </button>
                  </div>
                </Timeline>
              </footer>
              <div className="now">
                <Icon name="wave" size={16} />
                <b data-testid="status">
                  {ctrl.reviewing
                    ? t('精听', 'Focus')
                    : ctrl.mode === 'buffering'
                      ? t('加载中', 'Loading')
                      : mood}
                </b>{' '}
                {ctrl.reviewing
                  ? roles[
                      choices.indexOf(value(live.activePolicy.steps[live.cycle?.stepIndex ?? 0]!.selector))
                    ]
                  : roles[i]}{' '}
                {currentStep.count > 1 &&
                  t(
                    ' · 第 ' + ((live.cycle?.repeatIndex ?? 0) + 1) + ' 遍，共 ' + currentStep.count + ' 遍',
                    ' · Pass ' + ((live.cycle?.repeatIndex ?? 0) + 1) + ' of ' + currentStep.count,
                  )}
                {ctrl.reviewing && t(' · 原书进度已保留', ' · Story position saved')}
              </div>
              {heard && (!playing || ctrl.reviewing) && (
                <button
                  aria-label="Review sentence"
                  aria-pressed={ctrl.reviewing}
                  onClick={() => void ctrl.reviewSentence(heard.range.start)}
                >
                  {ctrl.reviewing
                    ? t('停止临时重听', 'Stop preview')
                    : t('重听上一完整句 · 目标语，不改进度', 'Replay last sentence · target, keep position')}
                </button>
              )}
              <details
                className="media"
                data-gap={live.gap ? live.gap.kind + ' · ' + live.gap.remainingMs : ''}
              >
                <summary>{t('收听详情', 'Listening details')}</summary>
                {live.gap
                  ? t('间隔', 'Gap') + ' ' + live.gap.remainingMs / 1000 + ' s'
                  : clip && source
                    ? t('当前片段 ', 'Clip ') +
                      clock(clip.confirmedMediaMs - source.startMs) +
                      ' / ' +
                      clock(source.endMs - source.startMs)
                    : '—'}
                {saved && t(' · 已恢复', ' · Restored')}
              </details>
              <details className="moreNav">
                <summary>{t('章节与跳转', 'Chapter navigation')}</summary>
                <button aria-label="Next unit" onClick={() => jump(current.end)}>
                  {t('下一学习组', 'Next study group')}
                </button>
                <button
                  disabled={!index.sentence.previous(pos)}
                  onClick={() => {
                    const prev = index.sentence.previous(pos);
                    if (prev) void jump(prev.range.start, true);
                  }}
                >
                  {t('上一句', 'Previous sentence')}
                </button>
                <button disabled={sentence.end >= N} onClick={() => jump(sentence.end)}>
                  {t('下一句', 'Next sentence')}
                </button>
                <button aria-label="Restart unit" onClick={() => jump(current.start, true)}>
                  {t('重新开始当前单元', 'Restart unit')}
                </button>
                <button onClick={() => jump(chapter.start, true)}>{t('重听本章', 'Restart chapter')}</button>
                <button onClick={() => jump(0, true)}>{t('从头开始', 'Start over')}</button>
              </details>
              <div className="planJump">
                <span>
                  {t('当前', 'Active')} · {grainNames(t)[grains.indexOf(p.grain.kind)]}{' '}
                  {c.pending && (
                    <strong role="status">
                      {t('待生效', 'Pending')} · {grainNames(t)[grains.indexOf(c.pending.policy.grain.kind)]}
                    </strong>
                  )}
                </span>
                <button aria-label="Edit plan" onClick={() => (location.hash = 'editor')}>
                  <Icon name="tune" />
                  {t('编辑策略', 'Edit plan')}
                </button>
              </div>
              {f === N && x && (
                <p>{t('主线已结束，仍有剩余步骤', 'Story complete, remaining steps active')}</p>
              )}
              {(ctrl.error || error || hint || c.status === 'error') && (
                <div role="alert">
                  {explain(ctrl.error || error || '')}{' '}
                  {typeof hint === 'string'
                    ? explain(hint)
                    : hint?.failures
                        .map(
                          (z) =>
                            explain(z.reason) +
                            ' ' +
                            span(hint.requested) +
                            (z.candidate ? ' → ' + span(z.candidate) : ''),
                        )
                        .join(', ')}{' '}
                  {t('可重试、修改策略或重新加载', 'Retry, edit the plan or reload')}{' '}
                  <button onClick={() => location.reload()}>{t('重新加载', 'Reload')}</button>
                </div>
              )}
            </div>
          </section>
          <div className="card" id="listening" />
          {page === 'lyrics' && (
            <section className="card reading">
              <div className="row">
                <h2>
                  <Icon name="book" />
                  {t('原文与辅助', 'Source & support')}
                </h2>
                <span className="muted">{t('当前单元', 'Unit')}</span>
              </div>
              <label>
                <input
                  type="checkbox"
                  checked={hide}
                  onChange={(e) => {
                    hideNative(e.target.checked);
                    choose('full');
                  }}
                />
                {t('仅看目标语', 'Target only')}
              </label>
              <div className="tabs">
                {['full', 'simplified', 'summary', 'explanation', 'source'].map((k, l) => (
                  <button
                    key={k}
                    aria-pressed={tab === k}
                    onClick={() => {
                      hideNative(false);
                      choose(k);
                    }}
                  >
                    {[t('双语全文', 'Full text'), ...roles.slice(2), t('原文', 'Source')][l]}
                  </button>
                ))}
              </div>
              {tab === 'source' && visible.target && canRead ? (
                <p>
                  {b.anchors
                    .filter((a) => a.ordinal >= range.start && a.ordinal < range.end)
                    .map((a) =>
                      [...book.texts[b.source.textRef]!]
                        .slice(a.sourceLocator.start, a.sourceLocator.end)
                        .join(''),
                    )
                    .join('')}
                </p>
              ) : lines.length ? (
                lines
                  .filter((r) =>
                    r.role === 'target_full'
                      ? visible.target
                      : canRead && (!visible.tap || (r.range.start <= pos && pos < r.range.end)),
                  )
                  .map((r) => {
                    const playingRole =
                      r.role === currentStep.selector.role &&
                      (r.role !== 'native_support' || r.kind === value(currentStep.selector));
                    const text = book.texts[r.textRef]!;
                    return (
                      <article key={r.id} className={r.role + ' ' + (playingRole ? 'lit' : '')}>
                        <small>
                          {r.role === 'target_full'
                            ? roles[0]
                            : r.role === 'native_full'
                              ? roles[1]
                              : roles[choices.indexOf(r.kind as (typeof choices)[number])]}{' '}
                          · {r.language} {r.role === 'native_support' && span(r.range)}
                        </small>
                        <p>
                          {r.spans
                            .filter(
                              (z) =>
                                (!visible.tap || (z.range.start <= pos && pos < z.range.end)) &&
                                z.range.start < range.end &&
                                range.start < z.range.end &&
                                (r.role !== 'native_support' ||
                                  (z.range.start >= allowed.start && z.range.end <= allowed.end)),
                            )
                            .map((z) => (
                              <span
                                key={z.id}
                                className={
                                  playingRole && z.range.start <= shown && shown < z.range.end ? 'hit' : ''
                                }
                              >
                                {[...text].slice(z.start, z.end).join('')}{' '}
                              </span>
                            ))}
                        </p>
                      </article>
                    );
                  })
              ) : (
                <p>{t('当前单元无可安全展示的对应内容', 'No safely aligned content for this unit')}</p>
              )}
            </section>
          )}
          <section className="prefs">
            <Preferences {...{ o, t }} />
            <h2>{t('播放设置', 'Playback settings')}</h2>
            <label>
              {t('本机音量', 'Device volume')}
              <input
                type="range"
                min="0"
                max="1"
                step=".01"
                value={o.local.volume}
                onChange={(e) => o.update({ volume: +e.target.value })}
              />
            </label>
            <p>{t('当前设备 · 播放与显示', 'On this device · playback and display')}</p>
            <div className="row">
              <span>{t('外观', 'Appearance')}</span>
              <button
                onClick={() => document.querySelector<HTMLSelectElement>('.scheme select')?.showPicker()}
              >
                {t('切换主题', 'Change theme')}
              </button>
            </div>
            <label className="autoplay">
              <input
                aria-label="Background"
                type="checkbox"
                disabled={!capable}
                checked={background && capable}
                onChange={(e) => allow(e.target.checked)}
              />
              {capable
                ? t('允许后台收听（本次打开，冻结时暂停）', 'Background audio this tab · Pauses on freeze')
                : t('此浏览器缺少媒体控制，隐藏时暂停', 'Media controls unavailable · Pauses when hidden')}
            </label>
            <label className="autoplay">
              <input
                type="checkbox"
                checked={s.continuous}
                onChange={(e) => ctrl.dispatch({ kind: 'continuous', enabled: e.target.checked })}
              />
              {t('自动继续下一章', 'Continue to next chapter')}
            </label>
            <button
              className="link"
              aria-label="Diagnostics"
              aria-expanded={diagnostics}
              onClick={() => showDiagnostics(!diagnostics)}
            >
              {t('开发者诊断', 'Developer diagnostics')}
            </button>
            {diagnostics && (
              <section className="card diagnostics">
                <h3>
                  {t('最近 32 条运行记录 · 仅在本页保留', 'Last 32 transitions · Kept in this page only')}
                </h3>
                <pre tabIndex={0}>{ctrl.diagnostics()}</pre>
              </section>
            )}
            <h2>{t('关于语样', 'About GlottoFlux')}</h2>
            <p>
              {t(
                'GlottoFlux · 语样，早期中文名为「语漾」。逐句精听或整章连听，随时切换，接着上次的故事听。',
                'GlottoFlux · 语样 (formerly 语漾). Switch between sentence practice and full chapters without losing your place.',
              )}
            </p>
          </section>{' '}
        </div>
        <Editor key={c.journeyId} ctrl={ctrl} t={t} jump={(a) => jump(a, a <= f)} />
      </main>
    </div>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
