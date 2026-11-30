import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'

export type ToolCall<T = unknown> =
  | { isError: false; result: T; error: null }
  | { isError: true; result: null; error: { code: string; message: string; details?: unknown } }

export interface McpHandle {
  client: Client
  call<T = unknown>(name: string, args?: Record<string, unknown>): Promise<ToolCall<T>>
  /** Like call but throws on tool errors. */
  ok<T = unknown>(name: string, args?: Record<string, unknown>): Promise<T>
  close(): Promise<void>
}

export async function connectWithTransport(transport: Transport): Promise<McpHandle> {
  const client = new Client({ name: 'alice-tests', version: '0.0.0' })
  await client.connect(transport)
  const call = async <T = unknown>(name: string, args: Record<string, unknown> = {}): Promise<ToolCall<T>> => {
    const res = await client.callTool({ name, arguments: args })
    const first: unknown = Array.isArray(res.content) ? res.content[0] : undefined
    const payload: unknown = res.structuredContent ?? (first && typeof first === 'object' && 'type' in first && first.type === 'text' && 'text' in first && typeof first.text === 'string' ? JSON.parse(first.text) : undefined)
    if (res.isError) {
      if (!payload || typeof payload !== 'object' || !('error' in payload)) throw new Error('MCP error payload is missing')
      const error = payload.error
      if (!error || typeof error !== 'object' || !('code' in error) || typeof error.code !== 'string' || !('message' in error) || typeof error.message !== 'string') throw new Error('Invalid MCP error payload')
      return { isError: true, result: null, error: { code: error.code, message: error.message, ...('details' in error ? { details: error.details } : {}) } }
    }
    return { isError: false, result: payload as T, error: null }
  }
  return {
    client,
    call,
    async ok<T = unknown>(name: string, args?: Record<string, unknown>) {
      const res = await call<T>(name, args)
      if (res.isError) throw new Error(`${name} failed: ${JSON.stringify(res.error)}`)
      return res.result
    },
    close: () => client.close(),
  }
}

export function connectMcp(baseUrl: string, token: string): Promise<McpHandle> {
  const transport = new StreamableHTTPClientTransport(new URL('/mcp/v1', baseUrl), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  })
  return connectWithTransport(transport)
}
