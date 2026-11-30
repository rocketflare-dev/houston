// Pages that moved under /settings, and /settings itself: where each lives now. The SPA's router answers these with
// a redirect (replace) that keeps the query string, so old links and bookmarks still land.
export const SETTINGS_HOME = '/settings/account'

const MOVED: [RegExp, string][] = [
  [/^\/settings$/, SETTINGS_HOME],
  [/^\/account$/, SETTINGS_HOME],
  [/^\/admin(?:\/users)?$/, '/settings/users'],
  [/^\/projects(\/[a-z0-9-]+)?$/, '/settings/projects$1'],
  [/^\/monitors\/channels$/, '/settings/channels'],
]

/** The new home of a moved path (with `search` kept), or null when the path hasn't moved. */
export function movedPath(path: string, search = ''): string | null {
  path = path.replace(/\/+$/, '') || '/'
  const hit = MOVED.find(([re]) => re.test(path))
  return hit ? path.replace(hit[0], hit[1]) + search : null
}
