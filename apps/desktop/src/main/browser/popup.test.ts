import { describe, expect, it } from 'vitest'
import { popupAction } from './popup'

describe('popupAction', () => {
  it('opens a link in a new tab, in front unless it was a background click', () => {
    expect(popupAction('https://example.com/docs', 'foreground-tab')).toEqual({ kind: 'tab', url: 'https://example.com/docs', background: false })
    expect(popupAction('https://example.com/docs', 'new-window')).toEqual({ kind: 'tab', url: 'https://example.com/docs', background: false })
    expect(popupAction('http://example.com/', 'background-tab')).toEqual({ kind: 'tab', url: 'http://example.com/', background: true })
  })

  it('never opens a tab for anything but a web address', () => {
    for (const url of ['about:blank', '', 'javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,hi']) {
      expect(popupAction(url, 'foreground-tab')).toEqual({ kind: 'ignore' })
    }
  })
})
