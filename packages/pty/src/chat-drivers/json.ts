export type Json = Record<string, unknown>

export function asObject(value: unknown): Json | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : undefined
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/** The object on one JSONL line, or undefined for anything else a CLI prints to stdout. */
export function parseJsonLine(line: string): Json | undefined {
  try {
    return asObject(JSON.parse(line))
  } catch {
    return undefined
  }
}

/** Names a delegated task after the sub-agent doing it, which is how the team view tells its members apart. */
export function subagentLabel(name: unknown, description: unknown): string {
  return [name, description].filter((part) => typeof part === 'string' && part !== '').join(': ') || 'sub-agent'
}

/** Tool output as text: a string as is, MCP-style text blocks joined, anything else as JSON. */
export function contentText(content: unknown): string {
  if (content === undefined || content === null) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((block) => asString(asObject(block)?.text) ?? JSON.stringify(block)).join('\n')
  }
  return JSON.stringify(content)
}
