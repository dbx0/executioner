import { existsSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { canonicaliseAsset, evaluateScope, isCanonicalAsset, type BrowserAction, type BrowserCredential } from '@exe/protocol'
import type { Project } from '@exe/project'
import type { ToolCaller } from '../mcp/toolset.js'
import type { BrowserHostHub } from './host-hub.js'
import type { BrowserRegistry } from './registry.js'
import type { CredentialVault, ResolvedCredential } from '../vault/vault.js'
import { engineLog, errorFields } from '../infra/log.js'

/** A tool result that also carries an image, which rpc.ts turns into MCP image content. */
export interface McpImageResult {
  __mcpImage: { data: string; mimeType: 'image/png' }
  result: unknown
}

export const BROWSER_TOOL_NAMES = [
  'browser_open',
  'browser_navigate',
  'browser_snapshot',
  'browser_click',
  'browser_type',
  'browser_press',
  'browser_select',
  'browser_eval',
  'browser_wait',
  'browser_screenshot',
  'browser_log',
  'browser_network',
  'browser_response_body',
  'browser_rewrite_rules',
  'browser_upload',
  'browser_mouse',
  'browser_drag',
  'browser_emulate',
  'browser_ask_operator',
  'browser_fill_credential',
  'browser_tabs',
] as const

export type BrowserToolName = (typeof BROWSER_TOOL_NAMES)[number]

const MAX_WAIT_MS = 30_000
// Agent CLIs give up on a tool call after about a minute, so a wait returns
// before that and the agent calls again to keep waiting.
const DEFAULT_ASK_TIMEOUT_SEC = 45
const MAX_ASK_TIMEOUT_SEC = 50
const DEFAULT_WAIT_MS = 5_000

const dialog = { dialog: z.enum(['accept', 'dismiss']).optional(), promptText: z.string().optional() }

const MAX_NETWORK_LIMIT = 500
const DEFAULT_NETWORK_LIMIT = 100
const DEFAULT_DRAG_STEPS = 10
const MAX_BODY_BYTES = 1_000_000

const brandVersion = z.object({ brand: z.string(), version: z.string() })
/** CDP Emulation.UserAgentMetadata: what client hints and navigator.userAgentData report. */
const userAgentMetadata = z.object({
  brands: z.array(brandVersion).optional(),
  fullVersionList: z.array(brandVersion).optional(),
  fullVersion: z.string().optional(),
  platform: z.string(),
  platformVersion: z.string(),
  architecture: z.string(),
  model: z.string(),
  mobile: z.boolean(),
  bitness: z.string().optional(),
  wow64: z.boolean().optional(),
})

/** One request or response rewrite. `null` in setHeaders removes that header. */
const ruleSchema = z.object({
  id: z.string().optional(),
  urlPattern: z.string().min(1),
  stage: z.enum(['request', 'response']).optional(),
  method: z.string().min(1).optional(),
  setHeaders: z.record(z.string(), z.string().nullable()).optional(),
  body: z.string().optional(),
  status: z.number().int().min(100).max(599).optional(),
})

export type Rule = z.infer<typeof ruleSchema>

const point = z.object({ x: z.number(), y: z.number() })
const target = z.union([z.string().min(1), point])
const nullable = <T extends z.ZodType>(schema: T) => schema.nullable().optional()

const ARGS = {
  browser_open: z.object({ url: z.string().min(1).optional() }),
  browser_navigate: z.object({ url: z.string().min(1), ...dialog }),
  browser_snapshot: z.object({}),
  browser_click: z.object({ ref: z.string().min(1), ...dialog }),
  browser_type: z.object({
    ref: z.string().min(1),
    text: z.string(),
    clear: z.boolean().optional(),
    submit: z.boolean().optional(),
    ...dialog,
  }),
  browser_press: z.object({ key: z.string().min(1), ...dialog }),
  browser_select: z.object({ ref: z.string().min(1), values: z.array(z.string()) }),
  browser_eval: z.object({ expression: z.string().min(1), frame: z.string().optional(), ...dialog }),
  browser_wait: z.object({
    selector: z.string().min(1).optional(),
    navigation: z.boolean().optional(),
    timeoutMs: z.number().int().positive().max(MAX_WAIT_MS).default(DEFAULT_WAIT_MS),
  }),
  browser_screenshot: z.object({ fullPage: z.boolean().optional() }),
  browser_log: z.object({ since: z.number().int().nonnegative().optional() }),
  browser_network: z.object({
    since: z.number().int().nonnegative().optional(),
    urlContains: z.string().optional(),
    limit: z.number().int().positive().max(MAX_NETWORK_LIMIT).default(DEFAULT_NETWORK_LIMIT),
  }),
  browser_response_body: z.object({
    requestId: z.string().min(1),
    offset: z.number().int().nonnegative().optional(),
    maxBytes: z.number().int().positive().max(MAX_BODY_BYTES).optional(),
  }),
  browser_rewrite_rules: z.object({ rules: z.array(ruleSchema) }),
  browser_upload: z.object({ ref: z.string().min(1), paths: z.array(z.string().min(1)).min(1) }),
  browser_mouse: z.object({
    action: z.enum(['move', 'click', 'double', 'down', 'up', 'wheel']),
    x: z.number(),
    y: z.number(),
    button: z.enum(['left', 'right', 'middle']).optional(),
    deltaX: z.number().optional(),
    deltaY: z.number().optional(),
  }),
  browser_drag: z.object({
    from: target,
    to: target,
    steps: z.number().int().positive().max(200).default(DEFAULT_DRAG_STEPS),
  }),
  browser_emulate: z.object({
    userAgent: nullable(z.string()),
    userAgentMetadata: nullable(userAgentMetadata),
    geolocation: nullable(
      z.object({ latitude: z.number(), longitude: z.number(), accuracy: z.number().positive().optional() }),
    ),
    locale: nullable(z.string()),
    timezone: nullable(z.string()),
  }),
  browser_ask_operator: z.object({
    message: z.string().min(1),
    timeoutSec: z
      .number()
      .positive()
      .default(DEFAULT_ASK_TIMEOUT_SEC)
      .transform((sec) => Math.min(sec, MAX_ASK_TIMEOUT_SEC)),
  }),
  browser_tabs: z.object({
    action: z.enum(['list', 'select', 'new', 'close']).default('list'),
    index: z.number().int().positive().optional(),
    url: z.string().optional(),
  }),
  browser_fill_credential: z.object({
    name: z.string().min(1),
    passwordRef: z.string().min(1).optional(),
    fieldRef: z.string().min(1).optional(),
    usernameRef: z.string().min(1).optional(),
    submit: z.boolean().default(true),
  }),
} as const satisfies Record<BrowserToolName, z.ZodType>

/** The tools that forward to the browser; browser_ask_operator is engine only. */
const ACTION: Record<Exclude<BrowserToolName, 'browser_ask_operator'>, BrowserAction> = {
  browser_fill_credential: 'fill_credential',
  // Refined per call: list, select, new and close are separate actions on the host.
  browser_tabs: 'tabs',
  browser_open: 'ensure',
  browser_navigate: 'navigate',
  browser_snapshot: 'snapshot',
  browser_click: 'click',
  browser_type: 'type',
  browser_press: 'press',
  browser_select: 'select',
  browser_eval: 'eval',
  browser_wait: 'wait',
  browser_screenshot: 'screenshot',
  browser_log: 'log',
  browser_network: 'network',
  browser_response_body: 'response_body',
  browser_rewrite_rules: 'rewrite',
  browser_upload: 'upload',
  browser_mouse: 'mouse',
  browser_drag: 'drag',
  browser_emulate: 'emulate',
}

export interface BrowserToolsDeps {
  registry: BrowserRegistry
  hub: BrowserHostHub
  project: Project
  /** The credential vault the browser authenticates from. Absent, the browser uses none. */
  vault?: CredentialVault
}

function wire(c: ResolvedCredential): BrowserCredential {
  return {
    name: c.name,
    kind: c.kind,
    host: c.host,
    includeSubdomains: c.includeSubdomains,
    username: c.username,
    headerName: c.headerName,
    secret: c.secret,
  }
}

/**
 * Keeps each embedded browser's copy of the vault current. The desktop driver
 * applies credentials itself (auth challenges, headers), so it needs the values;
 * they are sent again whenever the vault changes or the browser changes hands,
 * since a session-only credential follows the browser's owner.
 */
export class BrowserCredentialSync {
  /** browser id → the `host/version/owner` its driver last received. */
  private readonly sent = new Map<string, string>()

  constructor(private readonly deps: { registry: BrowserRegistry; hub: BrowserHostHub; vault: CredentialVault }) {}

  /** Bring one browser up to date. Does nothing when its copy is current. */
  async sync(browserId: string): Promise<void> {
    const { registry, hub, vault } = this.deps
    const item = registry.get(browserId)
    if (item === undefined || !hub.connected()) return
    const stamp = `${String(hub.generation)}/${String(vault.version)}/${item.owner ?? ''}`
    if (this.sent.get(browserId) === stamp) return
    this.sent.set(browserId, stamp)
    try {
      await hub.call(browserId, 'credentials', { credentials: vault.forBrowser(item.owner).map(wire) })
    } catch (e) {
      // Not delivered: send it again next time rather than leave the browser with a stale copy.
      this.sent.delete(browserId)
      throw e
    }
  }

  /** Bring every open browser up to date, for the operator's own browsing. Best-effort. */
  syncAll(): void {
    for (const item of this.deps.registry.list()) {
      void this.sync(item.id).catch((e: unknown) => engineLog.debug('vault', 'Browser credentials not synced', errorFields(e)))
    }
  }

}

function isBrowserTool(name: string): name is BrowserToolName {
  return (BROWSER_TOOL_NAMES as readonly string[]).includes(name)
}

/** The agent-facing browser tools. Each call drives the browser its own session owns, never one named by the agent. */
export class BrowserTools {
  readonly credentials: BrowserCredentialSync | undefined

  constructor(private readonly deps: BrowserToolsDeps) {
    this.credentials =
      deps.vault === undefined ? undefined : new BrowserCredentialSync({ registry: deps.registry, hub: deps.hub, vault: deps.vault })
  }

  /** Judged against the scope rules for the agent's information; never enforced. */
  private scopeStatus(url: string): string | undefined {
    const asset = canonicaliseAsset({ kind: 'url', value: url })
    if (!isCanonicalAsset(asset)) return undefined
    return evaluateScope(asset, this.deps.project.scopeRules.all()).status
  }

  async call(name: BrowserToolName, args: unknown, caller: ToolCaller): Promise<unknown> {
    if (!isBrowserTool(name)) throw new Error(`unknown tool: ${String(name)}`)
    const { registry, hub, project } = this.deps
    const sessionId = caller.sessionId
    if (sessionId === undefined || sessionId === '') throw new Error('Browser tools need an agent session.')
    let parsed = ARGS[name].parse(args ?? {}) as Record<string, unknown>
    const item = registry.browserFor(sessionId)
    let spentCode: ResolvedCredential | undefined

    if (name === 'browser_ask_operator') {
      // No activity mark: the page is the operator's while the agent waits.
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), Number(parsed.timeoutSec) * 1000)
      // A caller that hangs up stops waiting, so a later answer is kept for its next call.
      const signal = caller.signal === undefined ? ctrl.signal : AbortSignal.any([ctrl.signal, caller.signal])
      try {
        const answer = await registry.ask(item.id, String(parsed.message), signal)
        return answer.answered || answer.reason === 'closed' ? answer : { ...answer, pending: true }
      } finally {
        clearTimeout(timer)
      }
    }

    if (name === 'browser_upload') {
      // Relative paths mean the engagement root; main only ever sees absolute ones.
      const paths = (parsed.paths as string[]).map((p) => resolve(project.root, p))
      for (const path of paths) if (!existsSync(path)) throw new Error(`No such file: ${path}`)
      parsed.paths = paths
    }

    if (name === 'browser_fill_credential') {
      const vault = this.deps.vault
      if (vault === undefined) throw new Error('The credential vault is not available in this session.')
      const cred = vault.byName(String(parsed.name), sessionId)
      if (cred === undefined) throw new Error(`No credential named ${String(parsed.name)}. Call list_credentials, or request_credential to ask the operator for one.`)
      if (cred.kind !== 'login' && cred.kind !== 'basic' && cred.kind !== 'code') {
        throw new Error(`${cred.name} is a ${cred.kind} credential, which is sent as a header for you. Only a login, basic or code credential fills a form.`)
      }
      const fieldRef = cred.kind === 'code' ? (parsed.fieldRef ?? parsed.passwordRef) : (parsed.passwordRef ?? parsed.fieldRef)
      if (fieldRef === undefined) throw new Error(cred.kind === 'code' ? 'Pass fieldRef, the ref of the code input.' : 'Pass passwordRef, the ref of the password input.')
      parsed.passwordRef = fieldRef
      spentCode = cred.kind === 'code' ? cred : undefined
      // The value goes to the desktop driver, which types it; the agent gets back only that it was filled.
      parsed = { passwordRef: parsed.passwordRef, usernameRef: parsed.usernameRef, submit: parsed.submit, credential: wire(cred) }
      vault.touch(cred)
    }

    // The driver applies credentials itself, so it must hold the current set before it acts.
    await this.credentials?.sync(item.id).catch((e: unknown) => engineLog.debug('vault', 'Browser credentials not synced', errorFields(e)))

    let action: BrowserAction = ACTION[name]
    if (name === 'browser_tabs') {
      const needsIndex = parsed.action === 'select' || parsed.action === 'close'
      if (needsIndex && parsed.index === undefined) throw new Error(`Pass index, the number of the tab to ${String(parsed.action)}, from the tab list.`)
      action = parsed.action === 'select' ? 'select_tab' : parsed.action === 'close' ? 'close_tab' : parsed.action === 'new' ? 'new_tab' : 'tabs'
      parsed = { ...(parsed.index === undefined ? {} : { index: parsed.index }), ...(parsed.url === undefined ? {} : { url: parsed.url }) }
    }

    registry.activity(item.id, true)
    let raw: unknown
    try {
      raw = await hub.call(item.id, action, parsed)
      // A one-time code is spent once typed, so it cannot be filled anywhere a second time.
      if (spentCode !== undefined) this.deps.vault?.remove(spentCode.id)
    } finally {
      registry.activity(item.id, false)
    }

    const result = (raw ?? {}) as Record<string, unknown>
    const url = typeof result.url === 'string' ? result.url : undefined
    const title = typeof result.title === 'string' ? result.title : undefined
    if (url !== undefined || title !== undefined) {
      registry.update(item.id, { ...(url === undefined ? {} : { url }), ...(title === undefined ? {} : { title }) })
    }

    // An action that opened a tab says so, whatever it is: calls from here on act on the tab in front.
    const openedTab = result.openedTab === undefined ? {} : { openedTab: result.openedTab }

    switch (name) {
      case 'browser_tabs':
        return { tabs: result.tabs ?? [], url: url ?? '', title: title ?? '', ...this.withScope(url) }
      case 'browser_open':
        return { browserId: item.id, url: url ?? '', title: title ?? '', ...this.withScope(url) }
      case 'browser_navigate':
        return { url: url ?? '', title: title ?? '', ...this.withScope(url) }
      case 'browser_snapshot':
        return { url: url ?? '', title: title ?? '', snapshot: result.snapshot }
      case 'browser_click':
      case 'browser_type':
      case 'browser_press':
      case 'browser_select':
        return { url: url ?? '', title: title ?? '', ...openedTab }
      case 'browser_eval':
        return { value: result.value, ...openedTab }
      case 'browser_fill_credential':
        return { filled: result.filled === true, url: url ?? '', title: title ?? '' }
      case 'browser_wait':
        return { url: url ?? '', title: title ?? '', matched: result.matched === true }
      case 'browser_log':
      case 'browser_network':
        return { entries: result.entries ?? [], next: result.next ?? 0 }
      case 'browser_response_body':
        return {
          body: result.body ?? '',
          base64Encoded: result.base64Encoded === true,
          truncated: result.truncated === true,
          totalBytes: typeof result.totalBytes === 'number' ? result.totalBytes : 0,
          offset: typeof result.offset === 'number' ? result.offset : 0,
          ...(typeof result.nextOffset === 'number' ? { nextOffset: result.nextOffset } : {}),
        }
      case 'browser_rewrite_rules':
        return { rules: result.rules ?? [] }
      case 'browser_upload':
      case 'browser_mouse':
      case 'browser_drag':
        return { url: url ?? '', title: title ?? '' }
      case 'browser_emulate':
        return { emulation: result.emulation ?? {} }
      case 'browser_screenshot': {
        const data = typeof result.data === 'string' ? result.data : ''
        if (data === '') throw new Error('The browser returned no screenshot.')
        const path = join(project.evidenceDir('browser'), `${Date.now()}-${item.id}.png`)
        writeFileSync(path, Buffer.from(data, 'base64'))
        const out: McpImageResult = { __mcpImage: { data, mimeType: 'image/png' }, result: { path } }
        return out
      }
    }
  }

  private withScope(url: string | undefined): { scopeStatus?: string } {
    const status = url === undefined ? undefined : this.scopeStatus(url)
    return status === undefined ? {} : { scopeStatus: status }
  }
}
