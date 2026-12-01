/** The actions the engine can ask the desktop's embedded browser to perform. */
export const BROWSER_ACTIONS = [
  'ensure',
  'navigate',
  'back',
  'forward',
  'reload',
  'snapshot',
  'click',
  'type',
  'press',
  'select',
  'eval',
  'wait',
  'screenshot',
  'log',
  'network',
  'response_body',
  'rewrite',
  'upload',
  'mouse',
  'drag',
  'emulate',
  'credentials',
  'fill_credential',
  'tabs',
  'new_tab',
  'select_tab',
  'close_tab',
  'close',
] as const

export type BrowserAction = (typeof BROWSER_ACTIONS)[number]

export type DialogChoice = 'accept' | 'dismiss'

/**
 * One call from the engine to the desktop host. `agent: false` marks an
 * operator-driven call (address bar) that main must not count toward the agent
 * dialog window.
 */
export interface BrowserCall {
  id: string
  browserId: string
  action: BrowserAction
  args: Record<string, unknown>
  agent: boolean
}

/**
 * A vault credential as the engine hands it to the desktop's browser driver,
 * which applies it over CDP: it answers auth challenges, adds headers and types
 * into login forms. This is the one place a value crosses a process boundary,
 * over the engine's own authenticated loopback socket; it never goes to an agent.
 */
export interface BrowserCredential {
  name: string
  kind: 'basic' | 'bearer' | 'header' | 'login' | 'code'
  host: string
  includeSubdomains: boolean
  username: string
  headerName: string
  secret: string
}

export type BrowserReply = { id: string; ok: true; result: unknown } | { id: string; ok: false; error: string }

export const BROWSER_APP_CLOSED = 'The browser needs the Executioner app open on this engagement.'
export const STALE_REF = 'stale reference, take a new snapshot'
