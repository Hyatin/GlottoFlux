export const directions = ['time', 'phrase', 'sentence', 'paragraph', 'group'] as const;
export const visibility = ['always', 'never', 'native', 'tap', 'first', 'after'] as const;
export const overrides = ['both', 'target', 'native', 'none', 'tap'] as const;
export const standard = {
  version: 1,
  rule: 'always',
  after: 2,
  back: 'time',
  forward: 'time',
  minus: 10,
  plus: 15,
  review: true,
  preview: false,
};
export function displaySettings(x: unknown): typeof standard {
  const p = x as typeof standard;
  if (
    !p ||
    p.version !== 1 ||
    Object.keys(p).length !== Object.keys(standard).length ||
    !Object.keys(standard).every((k) => Object.hasOwn(p, k)) ||
    !visibility.some((v) => v === p.rule) ||
    ![p.back, p.forward].every((k) => directions.some((d) => d === k)) ||
    ![p.after, p.minus, p.plus].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 3600) ||
    p.after > 100 ||
    typeof p.review !== 'boolean' ||
    typeof p.preview !== 'boolean'
  )
    throw Error('DISPLAY');
  return p;
}
