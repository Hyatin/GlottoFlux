export type Position = {
  storyCursor: number;
  status: string;
  cycle?: { range: { start: number } };
  focus?: { job: { slice: { range: { start: number } } } };
};
export function reached(cp: Position, end: number, group = false) {
  return (
    cp.status === 'finished' ||
    (group
      ? (cp.cycle?.range.start ?? cp.storyCursor)
      : (cp.focus?.job.slice.range.start ?? cp.cycle?.range.start ?? cp.storyCursor)) >= end
  );
}
export type Alarm = {
  label: string;
  deadline?: number;
  edge?: number;
  review?: boolean;
  run?: string;
  group?: boolean;
};
export function due(
  a: Alarm | undefined,
  main: Position,
  focus: (Position & { runId: string }) | undefined,
  now: number,
) {
  if (!a) return false;
  if (a.deadline !== undefined) return now >= a.deadline;
  if (a.review && (!focus || focus.runId !== a.run)) return true;
  if (!!a.review !== !!focus || a.edge === undefined) return false;
  return reached(focus ?? main, a.edge, a.group);
}
