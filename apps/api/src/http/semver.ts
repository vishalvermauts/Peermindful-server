/** Compares x.y.z (ignores pre-release suffixes). Returns negative when a < b. */
export function compareSemver(a: string, b: string): number {
  const pa = a.split(/[.+-]/).slice(0, 3).map((n) => Number.parseInt(n, 10));
  const pb = b.split(/[.+-]/).slice(0, 3).map((n) => Number.parseInt(n, 10));
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}
export const isSemver = (v: string) => /^\d+\.\d+\.\d+([.+-][0-9A-Za-z.-]+)?$/.test(v);
