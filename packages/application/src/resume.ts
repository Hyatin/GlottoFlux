import { leaf } from '@glottoflux/contracts';
import { verifyStack } from '@glottoflux/core';
import {
  checkStamp,
  validateSession,
  requireField as check,
  type Stamp,
  type Book,
  type Session,
  type SwitchRequest,
} from '@glottoflux/contracts';
import { initial, compile, first, rate } from '@glottoflux/core';
export function resumeStamp(
  book: Book,
  x: Stamp,
  b: string,
  edition: string,
  media: string,
  run: string,
): Session {
  checkStamp(x);
  if (x.b !== b || x.edition !== edition) throw Error('EDITION_MISMATCH');
  const s = initial(book, x.active, x.j, run, x.cursor),
    c = s.cp;
  c.status = 'paused';
  s.intent = x.intent;
  s.continuous = x.continuous;
  const range = (start: number, end: number) => ({ contentVersionId: book.content.id, start, end });
  if (x.pending) {
    const { prefix, ...p } = x.pending;
    c.pending = {
      ...p,
      requestSequence: x.intent,
      ...(prefix !== undefined ? { approvedReplayPrefix: range(prefix, x.cursor) } : {}),
    } as SwitchRequest;
    if (x.blocked) s.boundaryBlocked = true;
  }
  const g = x.group;
  if (g) {
    const r = range(g.start, g.end);
    c.cycle = {
      ...(g.frames ? { frames: g.frames } : {}),
      range: r,
      stepIndex: g.step,
      repeatIndex: g.repeat,
      cycleIndex: g.cycle,
      sliceIndex: g.slice,
    };
    verifyStack(book, x.active, c.cycle);
    const local = leaf(c.cycle);
    if (x.gap) c.gap = x.gap;
    if (g.offset === undefined) s.resumeAt = g.at;
    else {
      const step = x.active.steps[g.step]!;
      const { slice } = first(book, step.selector, range(g.at, local.end));
      const primary =
        step.id === compile(x.active).id && !g.repeat && !g.cycle && !g.frames?.some((z) => z.cycle);
      check(slice.range.start === g.at && (!primary || g.at <= x.cursor));
      const offset = media === x.media ? g.offset : slice.startMs;
      if (offset > slice.startMs) {
        check(g.wall !== undefined && g.expected !== undefined);
        s.prefix = { to: offset, wall: g.wall, expected: g.expected };
      }
      c.focus = {
        confirmedMediaMs: offset,
        job: {
          logicalId: run,
          attemptId: run,
          epoch: 0,
          runId: run,
          policyRevision: x.active.revision,
          groupRange: local,
          stepId: step.id,
          cycleIndex: g.cycle,
          repeatIndex: g.repeat,
          slice,
          primary,
          rate: rate(x.active, step),
        },
      };
    }
  }
  check(validateSession(s, book));
  return s;
}
