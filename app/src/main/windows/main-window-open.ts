import { isSafeReleasePageUrl } from '../../shared/release-update.js';

export function handleMainWindowOpen(
  url: string,
  openExternal: (target: string) => Promise<void>,
): { action: 'deny' } {
  if (isSafeReleasePageUrl(url)) {
    void openExternal(url).catch(() => {});
  }
  return { action: 'deny' };
}
