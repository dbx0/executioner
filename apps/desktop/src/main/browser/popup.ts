/** What to do with a page's request for a new window (a `target="_blank"` link, `window.open`). */
export type PopupAction =
  /** Open it as a new tab of the same browser. `background` leaves the tab that asked in front. */
  | { kind: 'tab'; url: string; background: boolean }
  | { kind: 'ignore' }

/**
 * Decide where a new-window request goes. It never gets a native window of its
 * own, and it no longer loads over the page that asked, which lost the
 * operator's place and anything they were typing there.
 *
 * Only web addresses open a tab. A scripted empty window (`window.open()` with
 * no address, then written to by its opener) cannot work as a tab, which has no
 * link back to the page that opened it, so it is ignored.
 */
export function popupAction(url: string, disposition: string): PopupAction {
  let protocol: string
  try {
    protocol = new URL(url).protocol
  } catch {
    return { kind: 'ignore' }
  }
  if (protocol !== 'http:' && protocol !== 'https:') return { kind: 'ignore' }
  return { kind: 'tab', url, background: disposition === 'background-tab' }
}
