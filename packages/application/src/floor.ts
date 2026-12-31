/** Largest index i with a[i] <= n, clamped to 0; requires nondecreasing a. */
export function floorIndex(a: number[], n: number) {
  let l = 0,
    h = a.length;
  while (l < h) {
    const mid = (l + h) >>> 1;
    if (a[mid]! <= n) l = mid + 1;
    else h = mid;
  }
  return Math.max(0, l - 1);
}
