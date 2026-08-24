import { describe, expect, it, vi } from 'vitest'
import { CallId } from '@monotykamary/dsh-llm'
import type { GenerateOptions, StreamChunk, ToolSchema } from '@monotykamary/dsh-llm'
import { BlockedCallStore, repairToolCallStream } from '../src/stream.ts'
import type { ResolvedConfig } from '../src/types.ts'

const tool: ToolSchema = {
  name: 'bash',
  description: 'Run a command.',
  parameters: {
    type: 'object', additionalProperties: false,
    properties: { command: { type: 'string' } }, required: ['command'],
  },
}
const config: ResolvedConfig = {
  grammarLeakModels: ['glm'], repairJsonSyntax: true, dropOptionalNulls: true,
  parseStringifiedCollections: true, aliases: {}, debug: false,
}

async function* script(chunks: readonly StreamChunk[]): AsyncIterable<StreamChunk> {
  yield* chunks
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

function request(model = 'glm-4.7'): GenerateOptions {
  return { provider: 'zai', model, messages: [], tools: [tool], sessionId: 'session-1' as never }
}

describe('repairToolCallStream', () => {
  it('replaces the authoritative block end and drops replay metadata after repair', async () => {
    const chunks: StreamChunk[] = [
      { type: 'block-end', index: 0, block: {
        type: 'tool-call', id: CallId('call-1'), name: 'bash',
        arguments: '{"<arg_key>command":"<arg_value>pwd</arg_value>"}',
      } },
      { type: 'finish', reason: { kind: 'tool-calls' }, replayState: { response: { id: 'native' }, blocks: [{}] } },
    ]
    const audit = vi.fn()
    const output = await collect(repairToolCallStream(request(), script(chunks), config, new BlockedCallStore(), audit))
    expect(output[0]).toMatchObject({ block: { arguments: '{"command":"pwd"}' } })
    expect(output[1]).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } })
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ status: 'repaired', rules: ['stripGrammarTokens'] }))
  })

  it('preserves valid chunks and replay metadata by identity', async () => {
    const chunks: StreamChunk[] = [
      { type: 'block-end', index: 0, block: {
        type: 'tool-call', id: CallId('call-2'), name: 'bash', arguments: '{ "command" : "pwd" }',
      } },
      { type: 'finish', reason: { kind: 'tool-calls' }, replayState: { response: { id: 'native' } } },
    ]
    const output = await collect(repairToolCallStream(request('clean-model'), script(chunks), config, new BlockedCallStore()))
    expect(output[0]).toBe(chunks[0])
    expect(output[1]).toBe(chunks[1])
  })

  it('arms the guard only after a dispatchable finish', async () => {
    const poisoned: StreamChunk = { type: 'block-end', index: 0, block: {
      type: 'tool-call', id: CallId('poisoned'), name: 'bash',
      arguments: '{"command":"echo <arg_value>broken"}',
    } }
    const blocked = new BlockedCallStore()
    await collect(repairToolCallStream(request(), script([
      poisoned,
      { type: 'finish', reason: { kind: 'max-tokens' } },
    ]), config, blocked))
    expect(blocked.size).toBe(0)

    await collect(repairToolCallStream(request(), script([
      poisoned,
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ]), config, blocked))
    expect(blocked.take('session-1', 'poisoned')).toContain('rejected provider grammar leakage')
    expect(blocked.size).toBe(0)
  })

  it('bounds, consumes, deletes, and clears blocked-call decisions', () => {
    const blocked = new BlockedCallStore()
    for (let index = 0; index < 1025; index += 1) blocked.add('s', `c${index}`, 'reason')
    expect(blocked.size).toBe(1024)
    expect(blocked.take('s', 'c0')).toBeUndefined()
    expect(blocked.take('s', 'c1')).toBe('reason')
    blocked.add('s', 'delete-me', 'reason')
    blocked.delete('s', 'delete-me')
    expect(blocked.take('s', 'delete-me')).toBeUndefined()
    blocked.clear()
    expect(blocked.size).toBe(0)
  })

  it('passes non-tool chunks and unknown or duplicate tool schemas through unchanged', async () => {
    const text: StreamChunk = { type: 'text-delta', index: 0, text: 'hello' }
    const block: StreamChunk = {
      type: 'block-end', index: 0, block: { type: 'text', text: 'done' },
    }
    const unknown: StreamChunk = { type: 'block-end', index: 1, block: {
      type: 'tool-call', id: CallId('unknown'), name: 'bash', arguments: '{}',
    } }
    for (const options of [
      { ...request(), tools: undefined },
      { ...request(), tools: [tool, tool] },
    ]) {
      const chunks = [text, block, unknown]
      const output = await collect(repairToolCallStream(options, script(chunks), config, new BlockedCallStore()))
      expect(output).toEqual(chunks)
      expect(output[0]).toBe(text)
      expect(output[1]).toBe(block)
      expect(output[2]).toBe(unknown)
    }
  })

  it('does not arm blocked calls without a session or after non-dispatchable finishes', async () => {
    const poisoned: StreamChunk = { type: 'block-end', index: 0, block: {
      type: 'tool-call', id: CallId('poisoned-finish'), name: 'bash',
      arguments: '{"command":"echo <arg_value>broken"}',
    } }
    const failure = { message: 'stopped', code: 'test' }
    for (const reason of [
      { kind: 'error', failure },
      { kind: 'aborted', failure },
    ] as const) {
      const blocked = new BlockedCallStore()
      await collect(repairToolCallStream(request(), script([
        poisoned, { type: 'finish', reason },
      ]), config, blocked))
      expect(blocked.size).toBe(0)
    }

    const blocked = new BlockedCallStore()
    const options = { ...request(), sessionId: undefined }
    await collect(repairToolCallStream(options, script([
      poisoned, { type: 'finish', reason: { kind: 'tool-calls' } },
    ]), config, blocked))
    expect(blocked.size).toBe(0)
  })

  it('uses the default audit observer and reports bounded failure metadata', async () => {
    const repairable: StreamChunk = { type: 'block-end', index: 0, block: {
      type: 'tool-call', id: CallId('repair-default-audit'), name: 'bash',
      arguments: '{"<arg_key>command":"pwd"}',
    } }
    await expect(collect(repairToolCallStream(
      request(), script([repairable]), config, new BlockedCallStore(),
    ))).resolves.toHaveLength(1)

    const audit = vi.fn()
    const invalid: StreamChunk = { type: 'block-end', index: 0, block: {
      type: 'tool-call', id: CallId('invalid'), name: 'bash', arguments: '{',
    } }
    await collect(repairToolCallStream(request(), script([invalid]), config, new BlockedCallStore(), audit))
    expect(audit).toHaveBeenCalledWith({
      tool: 'bash',
      callId: 'invalid',
      status: 'unrepairable',
      rules: [],
      diagnostic: 'tool arguments are incomplete or irreparable JSON',
    })
  })
})
