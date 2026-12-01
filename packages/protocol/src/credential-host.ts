/** A credential's binding: a lowercase hostname and, when given, the one port it is valid on. */
export interface HostBinding {
  hostname: string
  port: number | null
}

const HOSTNAME = /^(?:[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?)(?:\.(?:[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?))*$/
const IPV6 = /^\[[0-9a-f:.]+\]$/

/**
 * Reduce what an operator or agent typed to `hostname[:port]`. A pasted URL
 * loses its scheme, path and userinfo. Returns null when no usable host is left,
 * and for wildcards: a credential is bound to one named host.
 */
export function normaliseHost(input: string): string | null {
  let text = input.trim().toLowerCase()
  if (text === '') return null
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//.exec(text)
  if (scheme !== null) text = text.slice(scheme[0].length)
  text = text.split(/[/?#]/)[0] ?? ''
  const at = text.lastIndexOf('@')
  if (at !== -1) text = text.slice(at + 1)
  const parsed = parseHost(text)
  if (parsed === null) return null
  return parsed.port === null ? parsed.hostname : `${parsed.hostname}:${String(parsed.port)}`
}

/** Split a normalised `hostname[:port]`. */
export function parseHost(text: string): HostBinding | null {
  let hostname = text
  let port: number | null = null
  const colon = text.lastIndexOf(':')
  if (colon !== -1 && !text.endsWith(']')) {
    const digits = text.slice(colon + 1)
    if (!/^\d{1,5}$/.test(digits)) return null
    port = Number(digits)
    if (port < 1 || port > 65535) return null
    hostname = text.slice(0, colon)
  }
  if (hostname.endsWith('.')) hostname = hostname.slice(0, -1)
  if (!HOSTNAME.test(hostname) && !IPV6.test(hostname)) return null
  return { hostname, port }
}

/**
 * How well a binding covers a request's host: 3 for the exact host on its named
 * port, 2 for the exact host on any port, 1 for a subdomain when the credential
 * allows them, 0 for no match. A binding with a port never matches another port.
 *
 * Shared by the engine's proxy and the desktop's browser driver, so a
 * credential is sent to exactly the same hosts from a shell and from the browser.
 */
export function hostMatch(binding: string, includeSubdomains: boolean, hostname: string, port: number): number {
  const b = parseHost(binding)
  if (b === null) return 0
  const host = hostname.toLowerCase().replace(/\.$/, '')
  if (b.port !== null && b.port !== port) return 0
  if (host === b.hostname) return b.port !== null ? 3 : 2
  if (includeSubdomains && host.endsWith(`.${b.hostname}`)) return 1
  return 0
}
