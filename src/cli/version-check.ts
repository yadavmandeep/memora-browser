// Compares two Orbis versions ("0.5.2", "0.6.0-rc.1"). A release is newer than its own pre-releases.
// Anything that is not a version is never newer, so a bad server reply cannot cause an update notice.
const VERSION = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/;

export function isNewerVersion(candidate: unknown, current: string): boolean {
  const a = VERSION.exec(String(candidate));
  const b = VERSION.exec(current);
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i++) {
    const diff = Number(a[i]) - Number(b[i]);
    if (diff) return diff > 0;
  }
  if (!a[4] || !b[4]) return !a[4] && !!b[4];
  return a[4].localeCompare(b[4], 'en', { numeric: true }) > 0;
}
