export function hostMatches(host: string, domain: string): boolean {
  const normalize = (s: string) => s.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  const h = normalize(host);
  const d = normalize(domain);
  return !!d && (h === d || h.endsWith('.' + d));
}

export const extractAccountFromTitle = (title: string) =>
  title.match(/[\w.+%-]+@[\w.-]+\.[a-z]{2,}/i)?.[0];
