import { describe, expect, it, vi } from 'vitest'
import { Context } from '@monotykamary/cordis'
import LlmRuntime, { CallId, LlmAdapter } from '@monotykamary/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@monotykamary/dsh-llm'
import SystemPrompt from '@monotykamary/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@monotykamary/dsh-tools'
import { Config, apply, inject, name } from '../src/index.ts'

class ScriptedAdapter extends LlmAdapter {
  constructor(private readonly chunks: readonly StreamChunk[]) { super() }
  async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> { yield* this.chunks }
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}


type GuardListener = (execution: {
  readonly callId: string
  readonly agent?: { readonly session: { readonly id: string } }
}) => string | undefined

type ToolResultListener = (execution: {
  readonly callId: string
  readonly agent?: { readonly session: { readonly id: string } }
}) => void

type StreamListener = (
  options: GenerateOptions,
  next: () => AsyncIterable<StreamChunk>,
) => AsyncIterable<StreamChunk>

function fakeContext() {
  let guard: GuardListener | undefined
  let result: ToolResultListener | undefined
  let stream: StreamListener | undefined
  let cleanup: (() => void) | undefined
  const info = vi.fn()
  const ctx = {
    tools: { guard: (listener: GuardListener) => { guard = listener } },
    effect: (factory: () => () => void) => { cleanup = factory() },
    on: (event: string, listener: unknown) => {
      if (event === 'tools/result') result = listener as ToolResultListener
      if (event === 'llm/stream') stream = listener as StreamListener
    },
    logger: { info },
  } as unknown as Context
  return {
    ctx,
    info,
    guard: () => guard!,
    result: () => result!,
    stream: () => stream!,
    cleanup: () => cleanup!(),
  }
}

async function harness(chunks: readonly StreamChunk[]) {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime, {})
  ctx.llm.registerAdapter(['route'], new ScriptedAdapter(chunks))
  const row = ctx.plugin({ name, inject: [...inject], Config, apply }, {
    grammarLeakModels: ['glm'],
  })
  await row.await()
  return { ctx, row }
}

describe('dsh-tool-repair plugin', () => {
  it('repairs through the real LlmRuntime waterfall and unwinds with its fiber', async () => {
    const chunks: StreamChunk[] = [
      { type: 'block-end', index: 0, block: {
        type: 'tool-call', id: CallId('repair-me'), name: 'demo',
        arguments: '{"<arg_key>value":"ok"}',
      } },
      { type: 'finish', reason: { kind: 'tool-calls' }, replayState: { response: 'native' } },
    ]
    const { ctx, row } = await harness(chunks)
    ctx.tools.register(defineTool({
      name: 'demo', description: 'Demo.', parameters: { value: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: args => Promise.resolve(args.value),
    }))
    const options: GenerateOptions = {
      provider: 'route', model: 'glm-4.7', messages: [], tools: ctx.tools.schemas(),
      sessionId: 'repair-session' as never,
    }
    const repaired = await collect(ctx.llm.stream(options))
    expect(repaired[0]).toMatchObject({ block: { arguments: '{"value":"ok"}' } })
    expect(repaired[1]).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } })

    await row.dispose()
    const original = await collect(ctx.llm.stream(options))
    expect(original[0]).toBe(chunks[0])
    expect(original[1]).toBe(chunks[1])
  })

  it('denies residual configured grammar leakage before the tool body', async () => {
    const callId = CallId('blocked-call')
    const raw = '{"code":"return <arg_value>broken"}'
    const chunks: StreamChunk[] = [
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'demo', arguments: raw } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ]
    const { ctx } = await harness(chunks)
    let runs = 0
    ctx.tools.register(defineTool({
      name: 'demo', description: 'Demo.', parameters: { code: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: () => { runs += 1; return Promise.resolve('ran') },
    }))
    const sessionId = 'blocked-session' as never
    await collect(ctx.llm.stream({
      provider: 'route', model: 'glm-4.7', messages: [], tools: ctx.tools.schemas(), sessionId,
    }))
    const agent = { id: sessionId, session: { id: sessionId } } as never
    const result = await ctx.tools.execute({
      signal: new AbortController().signal,
      callId,
      name: 'demo',
      arguments: JSON.parse(raw),
      agent,
    })
    expect(result.isError).toBe(true)
    expect(result.content).toEqual([expect.objectContaining({
      type: 'text', text: expect.stringContaining('dsh-tool-repair rejected provider grammar leakage'),
    })])
    expect(runs).toBe(0)
  })

  it('resolves omitted config fields and handles agentless lifecycle events', () => {
    const fake = fakeContext()
    apply(fake.ctx, {})
    expect(fake.guard()({ callId: 'agentless' })).toBeUndefined()
    fake.result()({ callId: 'agentless' })
    fake.cleanup()
  })

  it('logs bounded debug metadata for repaired and rejected calls', async () => {
    const fake = fakeContext()
    apply(fake.ctx, {
      grammarLeakModels: ['glm'],
      repairJsonSyntax: false,
      dropOptionalNulls: false,
      parseStringifiedCollections: false,
      aliases: {},
      debug: true,
    })
    const tool = {
      name: 'demo', description: 'Demo.',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: { value: { type: 'string' } }, required: ['value'],
      },
    }
    const options: GenerateOptions = {
      provider: 'route', model: 'glm', messages: [], tools: [tool],
      sessionId: 'debug-session' as never,
    }
    const repaired: StreamChunk[] = [
      { type: 'block-end', index: 0, block: {
        type: 'tool-call', id: CallId('repaired'), name: 'demo',
        arguments: '{"<arg_key>value":"ok"}',
      } },
    ]
    await collect(fake.stream()(options, () => new ScriptedAdapter(repaired).stream(options)))

    const rejected: StreamChunk[] = [
      { type: 'block-end', index: 0, block: {
        type: 'tool-call', id: CallId('rejected'), name: 'demo',
        arguments: '{"value":"secret <arg_value> marker"}',
      } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ]
    await collect(fake.stream()(options, () => new ScriptedAdapter(rejected).stream(options)))

    expect(fake.info).toHaveBeenCalledWith(expect.stringContaining('status=repaired rules=stripGrammarTokens'))
    expect(fake.info).toHaveBeenCalledWith(expect.stringContaining('status=unrepairable rules=none diagnostic='))
    const logs = fake.info.mock.calls.flat().join(' ')
    expect(logs).not.toContain('<arg_key>value')
    expect(logs).not.toContain('secret')
    expect(fake.guard()({
      callId: 'rejected', agent: { session: { id: 'debug-session' } },
    })).toContain('rejected provider grammar leakage')
    fake.result()({
      callId: 'rejected', agent: { session: { id: 'debug-session' } },
    })
    fake.cleanup()
  })
})
