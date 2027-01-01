import { randomUUID } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { ChatApproval, ChatAttachment, ChatDecision, ChatDriver, ChatEvent, ChatModelState, ChatState } from './chat-drivers/types.js'
import type { Subscription } from './session.js'
import { resolveLaunch } from './windows-launch.js'

/** How long an interrupted agent gets to exit on its own before it is killed. */
const INTERRUPT_GRACE_MS = 5_000
/** How long after the agent exits its output may stay open, held by something it left running. */
const EXIT_GRACE_MS = 1_000

/**
 * How long one approval call waits before the agent is told to call again.
 * Agents drop an HTTP call that stays silent for five minutes, and an approved
 * command still has to run within it.
 */
const APPROVAL_WAIT_MS = 150_000

/** 'pending' means the operator has not answered yet; the same call made again keeps waiting. */
export type ApprovalOutcome = 'allowed' | 'denied' | 'pending'

interface PendingApproval {
  request: ChatApproval
  /** Set when the operator answered while the agent was between calls. */
  answer?: 'allowed' | 'denied'
  waiters: Set<(outcome: ApprovalOutcome) => void>
}

export interface ChatLaunch {
  argv: string[]
  env?: Record<string, string>
  /** Releases what the launch holds (tokens, temp files). May be called more than once. */
  cleanup?: () => void
}

/** One message on its way to the agent. */
export interface ChatTurn {
  text: string
  attachments: ChatAttachment[]
  /** The model to run it on; undefined for the agent's default. */
  model: string | undefined
  effort: string | undefined
}

export interface ChatSessionOptions {
  driver: ChatDriver
  cwd: string
  /** Builds the command for one turn, continuing conversation `resumeId` when given. */
  launch: (turn: ChatTurn, resumeId: string | undefined) => ChatLaunch
  /** Inherited environment variables the agent must not see. */
  unsetEnv?: readonly string[]
  /** A conversation from an earlier run to continue. */
  resumeId?: string | undefined
  model?: string | undefined
  effort?: string | undefined
}

/**
 * A chat conversation backed by one headless agent process per turn. Messages
 * sent while a turn runs are queued and run in order once it finishes.
 */
export class ChatSession {
  private turn: { proc: ChildProcess; cleanup: () => void } | undefined
  private listeners: Array<(e: ChatEvent) => void> = []
  private closeListeners: Array<() => void> = []
  private readonly queue: Omit<ChatTurn, 'model' | 'effort'>[] = []
  private closed = false
  private interrupted = false
  private readonly approvals = new Map<string, PendingApproval>()
  private allowAll = false
  state: ChatState = 'idle'
  resumeId: string | undefined
  private selectedModel: string | undefined
  private selectedEffort: string | undefined
  private usingModel: string | undefined

  constructor(private readonly options: ChatSessionOptions) {
    this.resumeId = options.resumeId
    this.selectedModel = options.model
    this.selectedEffort = options.effort
  }

  sendMessage(text: string, attachments: ChatAttachment[] = []): void {
    if (this.closed) return
    this.emit({ type: 'user-message', id: `user-${randomUUID()}`, text, ...(attachments.length === 0 ? {} : { attachments }) })
    this.queue.push({ text, attachments })
    if (this.state === 'idle') this.next()
  }

  get model(): ChatModelState {
    return { selected: this.selectedModel ?? null, effort: this.selectedEffort ?? null, using: this.usingModel ?? null }
  }

  /** Choose the model and effort for the turns that have not started yet; null goes back to the agent's default. */
  selectModel(model: string | null, effort: string | null): void {
    if (model !== (this.selectedModel ?? null)) this.usingModel = undefined
    this.selectedModel = model ?? undefined
    this.selectedEffort = effort ?? undefined
    this.emit({ type: 'model', ...this.model })
  }

  /** Stops the running turn. Messages already queued still run. */
  interrupt(): void {
    const proc = this.turn?.proc
    if (proc === undefined) return
    this.interrupted = true
    this.dropApprovals()
    proc.kill('SIGINT')
    setTimeout(() => {
      if (this.turn?.proc === proc) proc.kill('SIGKILL')
    }, INTERRUPT_GRACE_MS).unref()
  }

  /** The requests still waiting for the operator. */
  pendingApprovals(): ChatApproval[] {
    return [...this.approvals.values()].filter((a) => a.answer === undefined).map((a) => a.request)
  }

  /** Ask the operator whether the running turn may make this call. */
  requestApproval(call: Omit<ChatApproval, 'id'>, signal?: AbortSignal): Promise<ApprovalOutcome> {
    if (this.turn === undefined || this.interrupted || signal?.aborted === true) return Promise.resolve('denied')
    if (this.allowAll) return Promise.resolve('allowed')

    let approval = [...this.approvals.values()].find(({ request }) => request.tool === call.tool && request.input === call.input)
    if (approval?.answer !== undefined) {
      this.approvals.delete(approval.request.id)
      return Promise.resolve(approval.answer)
    }
    if (approval === undefined) {
      const request = { id: `approval-${randomUUID()}`, ...call }
      approval = { request, waiters: new Set() }
      this.approvals.set(request.id, approval)
      this.emit({ type: 'approval-request', approval: request })
    }
    const { waiters } = approval
    return new Promise((resolve) => {
      const done = (outcome: ApprovalOutcome): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', stopWaiting)
        waiters.delete(done)
        resolve(outcome)
      }
      const stopWaiting = (): void => done('pending')
      const timer = setTimeout(stopWaiting, APPROVAL_WAIT_MS)
      signal?.addEventListener('abort', stopWaiting)
      waiters.add(done)
    })
  }

  /** The operator's answer to a pending request. An unknown or answered id is ignored. */
  answerApproval(id: string, decision: ChatDecision): void {
    const approval = this.approvals.get(id)
    if (approval === undefined || approval.answer !== undefined) return
    if (decision === 'always') {
      this.allowAll = true
      for (const pending of [...this.approvals.values()]) this.settleApproval(pending, 'allowed')
      return
    }
    this.settleApproval(approval, decision === 'allow' ? 'allowed' : 'denied')
  }

  private settleApproval(approval: PendingApproval, answer: 'allowed' | 'denied'): void {
    if (approval.answer !== undefined) return
    approval.answer = answer
    this.emit({ type: 'approval-end', id: approval.request.id })
    if (approval.waiters.size === 0) return
    this.approvals.delete(approval.request.id)
    for (const done of [...approval.waiters]) done(answer)
  }

  /** Nothing asked by a turn outlives it, or a later turn could use its answer. */
  private dropApprovals(): void {
    for (const approval of [...this.approvals.values()]) this.settleApproval(approval, 'denied')
    this.approvals.clear()
  }

  onEvent(listener: (e: ChatEvent) => void): Subscription {
    this.listeners.push(listener)
    return {
      dispose: () => {
        this.listeners = this.listeners.filter((l) => l !== listener)
      },
    }
  }

  /** Runs once when the session is closed. */
  onClose(listener: () => void): void {
    if (this.closed) listener()
    else this.closeListeners.push(listener)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.queue.length = 0
    this.listeners = []
    this.dropApprovals()
    this.turn?.proc.kill('SIGTERM')
    this.turn?.cleanup()
    for (const listener of this.closeListeners.splice(0)) listener()
  }

  private next(): void {
    const message = this.closed ? undefined : this.queue.shift()
    this.setState(message === undefined ? 'idle' : 'working')
    if (message !== undefined) this.runTurn({ ...message, model: this.selectedModel, effort: this.selectedEffort })
  }

  private runTurn(turn: ChatTurn): void {
    const { driver, cwd, launch, unsetEnv } = this.options
    const resumeId = this.resumeId
    this.interrupted = false

    let cleanup = (): void => {}
    let proc: ChildProcess
    try {
      const launched = launch(turn, resumeId)
      cleanup = launched.cleanup ?? cleanup
      const env: NodeJS.ProcessEnv = { ...process.env, ...launched.env }
      for (const name of unsetEnv ?? []) delete env[name]
      const [command = '', ...args] = launched.argv
      // On Windows an npm shim (dsh.cmd, opencode.cmd) is not a file node can spawn by its bare name.
      const resolved = resolveLaunch(command, args, env)
      proc = spawn(resolved.command, resolved.args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err) {
      cleanup()
      this.fail(`Could not start the agent: ${(err as Error).message}`)
      this.next()
      return
    }
    this.turn = { proc, cleanup }

    let stderr = ''
    let failure: string | undefined
    let replied = false
    let settled = false
    const runningTools = new Set<string>()
    const runningSubagents = new Set<string>()
    const parse = driver.createParser(randomUUID())

    proc.stderr?.on('data', (chunk) => {
      stderr = (stderr + String(chunk)).slice(-2000)
    })
    if (proc.stdout) {
      createInterface({ input: proc.stdout }).on('line', (line) => {
        if (settled) return
        for (const event of parse(line)) {
          if (event.type === 'failure') {
            failure = event.message
            continue
          }
          if (event.type === 'using-model') {
            // The answer to a pick made since this turn started would be the old model.
            if (turn.model !== this.selectedModel || event.model === this.usingModel) continue
            this.usingModel = event.model
            this.emit({ type: 'model', ...this.model })
            continue
          }
          if (event.type === 'session') {
            if (event.resumeId === this.resumeId) continue
            this.resumeId = event.resumeId
          } else if (event.type !== 'thinking-delta') {
            replied = true
          }
          if (event.type === 'tool-start') runningTools.add(event.id)
          if (event.type === 'tool-end') runningTools.delete(event.id)
          if (event.type === 'subagent-start') runningSubagents.add(event.id)
          if (event.type === 'subagent-end') runningSubagents.delete(event.id)
          this.emit(event)
        }
      })
    }

    const settle = (code: number | null, spawnError?: Error): void => {
      if (settled) return
      settled = true
      this.turn = undefined
      this.dropApprovals()
      cleanup()
      for (const id of runningTools) this.emit({ type: 'tool-end', id, output: '', error: 'Stopped' })
      for (const id of runningSubagents) this.emit({ type: 'subagent-end', id })

      const failed = code !== 0 || (failure !== undefined && !replied)
      if (!this.interrupted && !this.closed) {
        if (spawnError !== undefined) {
          this.fail(`Could not start the agent: ${spawnError.message}`)
        } else if (failed && !replied && resumeId !== undefined && driver.staleResume?.test(`${failure ?? ''}\n${stderr}`)) {
          this.resumeId = undefined
          this.runTurn(turn)
          return
        } else if (failed) {
          this.fail(failure ?? (stderr.trim() || `The agent exited with code ${code ?? 'unknown'}`))
        } else if (!replied) {
          this.fail('The agent finished without a reply')
        }
      }
      this.next()
    }
    proc.on('error', (err) => settle(null, err))
    proc.on('close', (code) => settle(code))
    proc.on('exit', (code) => setTimeout(() => settle(code), EXIT_GRACE_MS).unref())
  }

  private setState(state: ChatState): void {
    if (this.state === state) return
    this.state = state
    this.emit({ type: 'state', state })
  }

  private fail(message: string): void {
    this.emit({ type: 'error', id: `error-${randomUUID()}`, message })
  }

  private emit(event: ChatEvent): void {
    for (const listener of [...this.listeners]) listener(event)
  }
}
