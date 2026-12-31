import { cues, floorIndex } from './reference.ts';
import { Rule, type Options } from './refine.tsx';
import { useState, useEffect, useRef } from 'react';
import type { SpeechBook } from '@glottoflux/adapters';
import type { Controller } from './controller.ts';
import { builtin } from './modes.ts';
import { account } from './cloud.ts';
type T = (z: string, e: string) => string;
const paths = {
  timer: 'M21 13a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M10 1h4 M12 13l3-4',
  again: 'M3 10a9 9 0 1 1 1 8 M3 4v6h6',
  home: 'M3 10l9-8 9 8v11h-7v-7h-4v7H3z',
  player: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M10 8l6 4-6 4z',
  library: 'M4 4v16M9 4v16m5-15 6 14',
  lyrics: 'M4 5h16M4 10h10M4 15h16M4 20h10',
  modes:
    'M3 7h3m5 0h10M3 17h10m5 0h3M6 7a2.5 2.5 0 1 1 5 0 2.5 2.5 0 1 1-5 0M13 17a2.5 2.5 0 1 1 5 0 2.5 2.5 0 1 1-5 0',
  editor: 'M2 7l10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5',
  services:
    'M4 5h7v6H4zM13 5h7v6h-7zM4 13h7v6H4zM13 13h7v6h-7zM7 8h.01M16 8h.01M7 16h.01M16 16h.01',
  texts: 'M5 4h11l3 3v13H5zM8 10h8M8 14h8M8 18h5M15 4v4h4',
  audio: 'M4 9v6h4l5 4V5L8 9H4zM16 9q3 3 0 6M19 6q6 6 0 12',
  settings:
    'M12 2v3m0 14v3M2 12h3m14 0h3M5 5l2 2m10 10 2 2M5 19l2-2M17 7l2-2M19 12a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  heart: 'M12 21 3 12C-2 4 7 1 12 7c5-6 14-3 9 5z',
  wide: 'M3 9V3h6m6 0h6v6m0 6v6h-6m-6 0H3v-6',
  moon: 'M20 15A9 9 0 0 1 9 3a9 9 0 1 0 11 12',
  volume: 'M3 9h4l5-4v14l-5-4H3zM16 9q3 3 0 6M19 6q6 6 0 12',
  focus: 'M3 10v4m4-8v12m5-15v18m5-15v12m4-8v4',
};
export function Glyph({ k }: { k: keyof typeof paths }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width="21"
      height="21"
      stroke="currentColor"
      fill="none"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[k]} />
    </svg>
  );
}
export function Cover({ id }: { id: string }) {
  return (
    <div className={'art ' + (id === 'F-B' ? 'ferry' : id === 'F-A' ? 'letter' : 'local')} aria-hidden="true">
      {id === 'F-A' ? (
        <>
          <b>雨中的信</b>
          <small>A LETTER IN THE RAIN</small>
        </>
      ) : id === 'F-B' ? (
        <>
          <b>夜 渡</b>
          <small>THE NIGHT FERRY</small>
        </>
      ) : (
        <Glyph k="focus" />
      )}
    </div>
  );
}
export function useView() {
  const valid = () =>
    ['home', 'library', 'player', 'wide', 'lyrics', 'modes', 'editor', 'services', 'texts', 'audio', 'settings'].find(
      (x) => location.hash === '#' + x,
    ) ?? 'player';
  const [page, set] = useState(valid);
  useEffect(() => {
    const change = () => {
      set(valid());
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', change);
    return () => window.removeEventListener('hashchange', change);
  }, []);
  return page;
}
export function Navigation({ t, page }: { t: T; page: string }) {
  const links = {
    home: t('首页', 'Home'),
    player: t('正在播放', 'Now playing'),
    library: t('我的书库', 'Library'),
    lyrics: t('同步阅读', 'Reading'),
    modes: t('收听模式', 'Modes'),
    editor: t('编排', 'Arrange'),
    services: t('AI 服务中心', 'AI services'),
    texts: t('文本工作区', 'Text workspace'),
    audio: t('音频工作区', 'Audio workspace'),
    settings: t('设置', 'Settings'),
  };
  return (
    <nav className="rail">
      {Object.entries(links).map(([k, v]) => (
        <a key={k} href={'#' + k} aria-current={page === k ? 'page' : undefined}>
          <Glyph k={k as keyof typeof links} />
          {v}
        </a>
      ))}
    </nav>
  );
}
export function Theme({ t }: { t: T }) {
  const [theme, set] = useState(localStorage.getItem('glottoflux.theme') ?? 'system');
  useEffect(() => {
    const q = matchMedia('(prefers-color-scheme: dark)');
    const sync = () =>
      document.documentElement.classList.toggle(
        'night',
        theme === 'dark' || (theme === 'system' && q.matches),
      );
    sync();
    q.addEventListener('change', sync);
    return () => q.removeEventListener('change', sync);
  }, [theme]);
  return (
    <label className="scheme">
      <Glyph k="moon" />
      <select
        aria-label="Theme"
        value={theme}
        onChange={(e) => {
          set(e.target.value);
          localStorage.setItem('glottoflux.theme', e.target.value);
        }}
      >
        <option value="system">{t('跟随系统', 'System')}</option>
        <option value="light">{t('浅色', 'Light')}</option>
        <option value="dark">{t('深色', 'Dark')}</option>
      </select>
    </label>
  );
}
export function starKey(id: string) {
  return 'glottoflux.star.' + account + '.' + id;
}
export function Favorite({ id, t }: { id: string; t: T }) {
  const [on, set] = useState(() => !!localStorage.getItem(starKey(id)));
  useEffect(() => {
    const update = () => set(!!localStorage.getItem(starKey(id)));
    window.addEventListener('gf:favorite', update);
    return () => window.removeEventListener('gf:favorite', update);
  }, [id]);
  return (
    <button
      aria-pressed={on}
      aria-label={t('收藏本书', 'Favorite book')}
      onClick={() => {
        if (on) localStorage.removeItem(starKey(id));
        else localStorage.setItem(starKey(id), '1');
        window.dispatchEvent(new Event('gf:favorite'));
      }}
    >
      <Glyph k="heart" />
    </button>
  );
}
type Reps = SpeechBook['manifest']['representations'];
function subtitles(rows: Reps) {
  const list = rows
    .filter((r) => r.quality === 'reviewed' && r.role !== 'native_support')
    .sort((a, b) => a.range.start - b.range.start);
  let hi = 0;
  const ends = list.map((r) => (hi = Math.max(hi, r.range.end)));
  return { list, ends };
}
const cueText = new WeakMap<Reps, ReturnType<typeof subtitles>>();
export function sentences(book: SpeechBook, start: number, end: number, role: string) {
  const rows = book.manifest.representations;
  let cached = cueText.get(rows);
  if (!cached) {
    cached = subtitles(rows);
    cueText.set(rows, cached);
  }
  const out: string[] = [];
  const { list, ends } = cached;
  for (let j = start < ends[0]! ? 0 : floorIndex(ends, start) + 1; j < list.length; j++) {
    const r = list[j]!;
    if (r.range.start >= end) break;
    if (r.role !== role || r.range.end <= start) continue;
    const chars = [...book.texts[r.textRef]!];
    for (const s of r.spans)
      if (s.range.start >= start && s.range.end <= end) out.push(chars.slice(s.start, s.end).join(''));
  }
  return out.join(' ');
}
type Props = {
  o: Options;
  canRead: boolean;
  visible: { target: boolean; tap: boolean };
  toggleNative: React.ReactNode;
  ctrl: Controller;
  book: SpeechBook;
  t: T;
  at: number;
  jump: (n: number) => void;
};
export function Reader({ o, canRead, visible, toggleNative, ctrl, book, t, at, jump }: Props) {
  const {
    local: { view, size, language, spacing: lh, center },
    update,
  } = o;
  const single = view === 'focus',
    continuous = view === 'continuous';
  const running = ctrl.focused ?? ctrl.state.cp;
  const slice = running.focus?.job.slice.range;
  const [free, scroll] = useState(false),
    [anchor, pin] = useState(at),
    [choice, choose] = useState<number>();
  const ref = useRef<HTMLDivElement>(null);
  const index = cues(book.manifest.structures),
    ranges = index.sentence.list;
  const [support, assist] = useState('full');
  const explain =
    single && support !== 'full'
      ? book.manifest.representations.find(
          (x) =>
            x.kind === support &&
            x.role === 'native_support' &&
            x.quality === 'reviewed' &&
            x.range.start <= at &&
            at < x.range.end,
        )
      : undefined;
  const trusted =
    running.cycle?.frames?.at(-1) ?? running.cycle?.range ?? slice ?? index.sentence.at(at)?.range;
  const snippet = explain?.spans
    .filter(
      (x) =>
        trusted &&
        x.range.start >= trusted.start &&
        x.range.end <= trusted.end &&
        x.range.start <= at &&
        at < x.range.end,
    )
    .map((x) => [...book.texts[explain.textRef]!].slice(x.start, x.end).join(''))
    .join(' ');

  const i = Math.max(0, index.sentence.index(free && !single ? anchor : at));
  useEffect(() => {
    if (!free && (single || o.local.follow)) centerLine();
  }, [free, i, view, size, lh, language]);
  function centerLine() {
    const el = ref.current,
      line = el?.querySelector<HTMLElement>('.current');
    if (el && line)
      el.scrollTo({
        top: line.offsetTop - (el.clientHeight - line.offsetHeight) / 2,
        behavior:
          o.local.reduced || matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
      });
  }
  const hold = () => {
    if (single) return;
    if (!free) {
      pin(at);
      scroll(true);
    }
  };
  return (
    <section className="reader">
      <div className="readerTools">
        <button onClick={() => update({ view: continuous ? 'lyrics' : 'continuous' })}>
          {continuous ? t('沉浸跟读', 'Lyrics') : t('连续阅读', 'Read continuously')}
        </button>
        <button
          aria-pressed={single}
          onClick={() => {
            scroll(false);
            choose(undefined);
            update({ view: single ? 'lyrics' : 'focus' });
          }}
        >
          {single ? t('退出专注', 'Exit focus') : t('单句专注', 'Focus view')}
        </button>
        <Rule {...{ o, t }} />
        {toggleNative}
        {single && canRead && language !== 'target' && (
          <select aria-label="Native representation" value={support} onChange={(e) => assist(e.target.value)}>
            {['full', 'simplified', 'summary', 'explanation'].map((v, index) => (
              <option key={v} value={v}>
                {
                  [t('全文', 'Full'), t('简化', 'Simple'), t('概括', 'Summary'), t('讲解', 'Explanation')][
                    index
                  ]
                }
              </option>
            ))}
          </select>
        )}
        <select
          aria-label="Languages"
          value={language}
          onChange={(e) => update({ language: e.target.value })}
        >
          <option value="both">{t('双语', 'Bilingual')}</option>
          <option value="target">{t('目标语', 'Target')}</option>
          <option value="native">{t('母语', 'Native')}</option>
        </select>
        <button onClick={() => update({ size: Math.max(16, size - 2) })}>A−</button>
        <button onClick={() => update({ size: Math.min(40, size + 2) })}>A+</button>
        <button onClick={() => update({ spacing: lh === 1.7 ? 2.2 : 1.7 })}>{t('行距', 'Spacing')}</button>
        <button onClick={() => update({ center: !center })}>{t('对齐', 'Align')}</button>
        {free && (
          <button
            onClick={() => {
              scroll(false);
              choose(undefined);
            }}
          >
            {t('回到当前', 'Follow')}
          </button>
        )}
      </div>
      <div
        className={'pageText ' + (continuous ? 'continuous' : '')}
        ref={ref}
        onPointerDown={hold}
        onWheel={hold}
        onTouchMove={hold}
        onKeyDown={hold}
        style={{
          fontFamily: o.local.font,
          maxWidth: o.local.width,
          marginInline: 'auto',
          fontSize: single ? size + 5 : size,
          lineHeight: lh,
          textAlign: center ? 'center' : 'left',
        }}
      >
        {!single &&
          [-1, 1].map((d) => (
            <button
              key={d}
              className={'pageTurn ' + (d === 1 ? 'bottom' : '')}
              disabled={d === 1 ? i + 10 >= ranges.length - 1 : i <= 10}
              onClick={() => {
                scroll(true);
                pin(ranges[Math.min(ranges.length - 1, Math.max(0, i + d * 10))]!.range.start);
                ref.current?.scrollTo(0, 0);
              }}
            >
              {d < 0 ? t('上一页', 'Previous page') : t('下一页', 'Next page')}
            </button>
          ))}
        {single && slice && slice.end > (ranges[i]?.range.end ?? at) && (
          <small>{t('当前音频覆盖多句，按整段展示', 'Multi-sentence audio · showing range')}</small>
        )}
        {(single
          ? slice && slice.end > (ranges[i]?.range.end ?? at)
            ? [{ range: slice }]
            : ranges.slice(i, i + 1)
          : ranges.slice(Math.max(0, i - 10), i + 11)
        ).map(({ range: r }) => (
          <button
            data-paragraph={index.paragraph.at(r.start)?.range.start === r.start}
            className={r.start <= at && at < r.end ? 'current' : ''}
            key={r.start}
            onClick={() => {
              hold();
              choose(r.start);
            }}
          >
            {visible.target &&
              language !== 'native' &&
              (single &&
              slice &&
              slice.start >= r.start &&
              slice.end <= r.end &&
              (slice.start > r.start || slice.end < r.end) &&
              sentences(book, r.start, r.end, 'target_full') ===
                [
                  sentences(book, r.start, slice.start, 'target_full'),
                  sentences(book, slice.start, slice.end, 'target_full'),
                  sentences(book, slice.end, r.end, 'target_full'),
                ]
                  .filter(Boolean)
                  .join(' ') ? (
                <>
                  {sentences(book, r.start, slice.start, 'target_full')}{' '}
                  <mark>{sentences(book, slice.start, slice.end, 'target_full')}</mark>{' '}
                  {sentences(book, slice.end, r.end, 'target_full')}
                </>
              ) : (
                sentences(book, r.start, r.end, 'target_full')
              ))}
            {canRead && (!visible.tap || (r.start <= at && at < r.end)) && language !== 'target' && (
              <small>
                {(single && support !== 'full' ? snippet : sentences(book, r.start, r.end, 'native_full')) ||
                  t('暂无母语内容', 'No native text')}
              </small>
            )}
          </button>
        ))}
      </div>
      {single && (
        <div className="readerTools">
          <button disabled={!ranges[i - 1]} onClick={() => jump(ranges[i - 1]!.range.start)}>
            {t('上一句', 'Previous')}
          </button>
          <button
            onClick={() =>
              void ctrl.focus(ranges[i]?.range.start ?? at, { ...builtin(0), grain: { kind: 'sentence' } })
            }
          >
            {t('重听本句', 'Replay sentence')}
          </button>
          <button disabled={!ranges[i + 1]} onClick={() => jump(ranges[i + 1]!.range.start)}>
            {t('下一句', 'Next')}
          </button>
        </div>
      )}
      {choice !== undefined && (
        <div className="readerTools actionLine">
          {[0, 1].map((k) => (
            <button
              key={k}
              onClick={() => {
                const q = builtin(1);
                void ctrl.focus(choice, { ...q, steps: [q.steps[k]!] });
              }}
            >
              {k ? t('收听母语', 'Native') : t('精听', 'Focus')}
            </button>
          ))}
          <button onClick={() => jump(choice)}>{t('主线跳至此句', 'Move story here')}</button>
          <button onClick={() => choose(undefined)}>×</button>
        </div>
      )}
    </section>
  );
}
