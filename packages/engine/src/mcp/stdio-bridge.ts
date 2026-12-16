import { pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'
import { MCP_TOKEN_ENV, MCP_URL_ENV } from './bridge-env.js'

/**
 * Serves the project MCP over stdio, for an agent CLI whose config cannot name
 * an environment variable in a header (antigravity). The config then only names
 * this script, and the address and scoped token reach it through the
 * environment it inherits, so neither is ever written to the engagement.
 */
export function runBridge(
  input: NodeJS.ReadableStream,
  write: (line: string) => void,
  endpoint: { url: string; token: string },
): Promise<void> {
  const calls = new Map<unknown, AbortController>()

  const forward = async (line: string): Promise<void> => {
    let message: { id?: unknown; method?: string; params?: { requestId?: unknown } }
    try {
      message = JSON.parse(line) as typeof message
    } catch {
      return
    }
    // Dropping the request is how the engine learns a call was cancelled.
    if (message.method === 'notifications/cancelled') calls.get(message.params?.requestId)?.abort()
    if (message.id === undefined) return
    const abort = new AbortController()
    calls.set(message.id, abort)
    try {
      const res = await fetch(endpoint.url, {
        method: 'POST',
        headers: { authorization: `Bearer ${endpoint.token}`, 'content-type': 'application/json' },
        body: line,
        signal: abort.signal,
      })
      if (!res.ok) throw new Error(`the engine answered ${res.status}`)
      write(JSON.stringify(await res.json()))
    } catch (e) {
      if (!abort.signal.aborted) {
        write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: (e as Error).message } }))
      }
    } finally {
      calls.delete(message.id)
    }
  }

  return new Promise((resolve) => {
    createInterface({ input })
      .on('line', (line) => void forward(line))
      .on('close', () => {
        for (const call of calls.values()) call.abort()
        resolve()
      })
  })
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const url = process.env[MCP_URL_ENV]
  const token = process.env[MCP_TOKEN_ENV]
  if (url === undefined || token === undefined) {
    process.stderr.write('The project tools are only available to agents started by Executioner.\n')
    process.exit(1)
  }
  void runBridge(process.stdin, (line) => process.stdout.write(`${line}\n`), { url, token }).then(() => process.exit(0))
}
