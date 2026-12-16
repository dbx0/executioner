/** One event of a chat conversation, as stored by the engine and sent to the renderer. */
export type ChatEvent =
  | { type: 'history'; messages: ChatMessage[] }
  | { type: 'state'; state: ChatState }
  /** The agent's own conversation id, used to resume it on the next turn or after a restart. */
  | { type: 'session'; resumeId: string }
  | { type: 'user-message'; id: string; text: string; attachments?: ChatAttachment[] }
  /** Text to append to message `id`, which is created by its first event. */
  | { type: 'message-delta'; id: string; text: string }
  /** The agent's reasoning, as much of it as its CLI shows, to append to message `id`. */
  | { type: 'thinking-delta'; id: string; text: string }
  | ({ type: 'model' } & ChatModelState)
  | { type: 'tool-start'; id: string; messageId: string; tool: string; input: string }
  | { type: 'tool-end'; id: string; output: string; error?: string }
  | { type: 'error'; id: string; message: string }
  /** A sub-agent the agent delegated to. `parentId` is the sub-agent that started it, when the lead did not. */
  | { type: 'subagent-start'; id: string; description: string; parentId?: string }
  | { type: 'subagent-end'; id: string }
  /** The agent wants to run something and waits for the operator's answer. */
  | { type: 'approval-request'; approval: ChatApproval }
  | { type: 'approval-end'; id: string }

export interface ChatApproval {
  id: string
  tool: string
  /** The tool's arguments as JSON. */
  input: string
  /** The name of the backend it would run on. Absent when the call does not settle that. */
  where?: string
}

/** 'always' allows this request and every later one in the same chat. */
export type ChatDecision = 'allow' | 'always' | 'deny'

/** What a driver reads out of one agent's output; the session adds the rest. */
export type ChatAgentEvent =
  | Extract<ChatEvent, { type: 'session' | 'message-delta' | 'thinking-delta' | 'tool-start' | 'tool-end' | 'subagent-start' | 'subagent-end' }>
  | { type: 'failure'; message: string }
  | { type: 'using-model'; model: string }

export interface ChatModelState {
  /** The operator's pick, null for the agent's default. */
  selected: string | null
  /** How hard to think, in the agent's own terms; null for its default. */
  effort: string | null
  /** The model the agent last said it runs on. */
  using: string | null
}

export type ChatState = 'idle' | 'working'

export type ChatInput =
  | { type: 'message'; text: string; attachments?: { id: string; name: string }[] }
  | { type: 'model'; model: string | null; effort: string | null }
  | { type: 'interrupt' }
  | { type: 'approval'; id: string; decision: ChatDecision }

/** A file sent with a message, stored in the engagement under `id`. */
export interface ChatAttachment {
  id: string
  name: string
  image: boolean
}

export interface ChatMessage {
  id: string
  /** 'system' messages are errors shown in the conversation. */
  role: 'user' | 'assistant' | 'system'
  text: string
  /** The reasoning behind the message, when the agent's CLI shows it. */
  thinking?: string
  attachments?: ChatAttachment[]
  tools: ChatToolCall[]
  createdAt: number
}

export interface ChatToolCall {
  id: string
  tool: string
  input: string
  output: string
  error?: string
  status: 'running' | 'done' | 'error'
}

/** Maps one line of an agent's JSONL output to zero or more events. */
export type ChatLineParser = (line: string) => ChatAgentEvent[]

export interface ChatDriver {
  /** A parser for one turn. `turnId` makes ids unique for agents that restart theirs each run. */
  createParser(turnId: string): ChatLineParser
  /** Matches the error the CLI prints when the conversation to resume is gone. */
  staleResume?: RegExp
}
