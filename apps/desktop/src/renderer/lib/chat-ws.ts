import type { EngineConnection } from './connection.js'

export function chatUrl(connection: EngineConnection, sessionId: string): string {
  return `ws://127.0.0.1:${connection.port}/chat/${sessionId}?token=${connection.token}`
}
