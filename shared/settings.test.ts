import { describe, expect, it } from 'vitest'
import { movedPath, SETTINGS_HOME } from './settings.ts'

describe('movedPath', () => {
  it('sends each old settings URL to its page under /settings', () => {
    expect(movedPath('/account')).toBe(SETTINGS_HOME)
    expect(movedPath('/admin')).toBe('/settings/users')
    expect(movedPath('/admin/users')).toBe('/settings/users')
    expect(movedPath('/projects')).toBe('/settings/projects')
    expect(movedPath('/projects/web-app')).toBe('/settings/projects/web-app')
    expect(movedPath('/monitors/channels')).toBe('/settings/channels')
  })

  it('opens /settings on the account page', () => {
    expect(movedPath('/settings')).toBe(SETTINGS_HOME)
    expect(movedPath('/settings/')).toBe(SETTINGS_HOME)
  })

  it('keeps the query string and ignores a trailing slash', () => {
    expect(movedPath('/monitors/channels', '?project=web')).toBe('/settings/channels?project=web')
    expect(movedPath('/projects/web/')).toBe('/settings/projects/web')
  })

  it('leaves current and unrelated paths alone', () => {
    for (const p of ['/', '/settings/account', '/settings/projects/web', '/monitors', '/monitors/new', '/admin/other', '/projects/Web', '/projects/a/b'])
      expect(movedPath(p)).toBeNull()
  })
})
