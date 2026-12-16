import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runBridge } from './stdio-bridge.js'

let http: Server
let url: string
let dropped: number
const auth: unknown[] = []

beforeEach(async () => {
  dropped = 0
  auth.length = 0
  http = createServer((req, res) => {
    auth.push(req.headers.authorization)
    let body = ''
    req.on('data', (d: Buffer) => (body += d.toString()))
    req.on('end', () => {
      const { id, method } = JSON.parse(body) as { id: number; method: string }
      if (method === 'slow') res.on('close', () => dropped++)
      else if (method === 'refused') res.writeHead(401).end()
      else res.end(JSON.stringify({ jsonrpc: '2.0', id, result: method }))
    })
  })
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`
})
afterEach(() => {
  http.closeAllConnections()
  http.close()
})

it('passes calls on with the token and answers each by its id', async () => {
  const input = new PassThrough()
  const out: { id: number; result?: string; error?: object }[] = []
  const done = runBridge(input, (line) => out.push(JSON.parse(line) as (typeof out)[number]), { url, token: 'tok' })
  input.write('{"id":1,"method":"tools/list"}\nnoise\n{"method":"notifications/initialized"}\n{"id":2,"method":"refused"}\n')
  await vi.waitFor(() => expect(out).toHaveLength(2))
  expect(out.find((m) => m.id === 1)?.result).toBe('tools/list')
  expect(out.find((m) => m.id === 2)?.error).toMatchObject({ message: 'the engine answered 401' })
  expect(auth).toEqual(['Bearer tok', 'Bearer tok'])
  input.end()
  await done
})

it('drops a call that is cancelled, and every call when the agent goes', async () => {
  const input = new PassThrough()
  const out: string[] = []
  const done = runBridge(input, (line) => out.push(line), { url, token: 'tok' })
  input.write('{"id":1,"method":"slow"}\n{"id":2,"method":"slow"}\n')
  await vi.waitFor(() => expect(auth).toHaveLength(2))
  input.write('{"method":"notifications/cancelled","params":{"requestId":1}}\n')
  await vi.waitFor(() => expect(dropped).toBe(1))
  input.end()
  await done
  await vi.waitFor(() => expect(dropped).toBe(2))
  expect(out).toEqual([])
})
