/** LLM stream transformation for finalized schema-guided tool-call repair. */

import type { GenerateOptions, StreamChunk, ToolCallBlock, ToolSchema } from '@monotykamary/dsh-llm'
import { repairToolCall } from './repair.ts'
import type { ResolvedConfig, ToolCallRepairResult } from './types.ts'

const MAX_BLOCKED_CALLS = 1024

function callKey(sessionId: string, callId: string): string {
  return `${sessionId.length}:${sessionId}:${callId}`
}

/** Bounded handoff from stream inspection to the pre-execution guard. */
export class BlockedCallStore {
  private readonly reasons = new Map<string, string>()

  /** Retain one fail-closed decision until ToolRuntime consumes or settles it. */
  add(sessionId: string, callId: string, reason: string): void {
    const key = callKey(sessionId, callId)
    this.reasons.delete(key)
    this.reasons.set(key, reason)
    while (this.reasons.size > MAX_BLOCKED_CALLS) {
      const oldest = this.reasons.keys().next().value!
      this.reasons.delete(oldest)
    }
  }

  /** Consume one decision before a tool body can run. */
  take(sessionId: string, callId: string): string | undefined {
    const key = callKey(sessionId, callId)
    const reason = this.reasons.get(key)
    this.reasons.delete(key)
    return reason
  }

  /** Remove one decision after any earlier argument or policy failure. */
  delete(sessionId: string, callId: string): void {
    this.reasons.delete(callKey(sessionId, callId))
  }

  /** Release all pending decisions when the plugin unloads. */
  clear(): void {
    this.reasons.clear()
  }

  /** Number retained for invariant tests and diagnostics. */
  get size(): number {
    return this.reasons.size
  }
}

function matchesRoute(options: GenerateOptions, patterns: readonly string[]): boolean {
  const route = `${options.provider}/${options.model}`.toLowerCase()
  return patterns.some(pattern => route.includes(pattern.toLowerCase()))
}

function schemaMap(tools: readonly ToolSchema[] | undefined): Map<string, ToolSchema> {
  const schemas = new Map<string, ToolSchema>()
  const duplicates = new Set<string>()
  for (const tool of tools ?? []) {
    if (schemas.has(tool.name)) duplicates.add(tool.name)
    else schemas.set(tool.name, tool)
  }
  for (const duplicate of duplicates) schemas.delete(duplicate)
  return schemas
}

/** One bounded audit fact; model arguments are deliberately absent. */
export interface RepairAudit {
  readonly tool: string
  readonly callId: string
  readonly status: ToolCallRepairResult['status']
  readonly rules: readonly string[]
  readonly diagnostic?: string | undefined
}

/**
 * Transform finalized tool-call blocks before the agent loop logs or executes them.
 * @param options - immutable request carrying the exact tool schema snapshot and route.
 * @param source - downstream adapter stream.
 * @param config - resolved repair policy.
 * @param blocked - fail-closed handoff for residual configured grammar markers.
 * @param audit - bounded metadata observer that never receives arguments.
 */
export async function* repairToolCallStream(
  options: GenerateOptions,
  source: AsyncIterable<StreamChunk>,
  config: ResolvedConfig,
  blocked: BlockedCallStore,
  audit: (event: RepairAudit) => void = () => {},
): AsyncIterable<StreamChunk> {
  const schemas = schemaMap(options.tools)
  const grammarLeak = matchesRoute(options, config.grammarLeakModels)
  const pendingBlocks: { callId: string; reason: string }[] = []
  let changed = false

  for await (const chunk of source) {
    if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
      const block: ToolCallBlock = chunk.block
      const outcome = repairToolCall({
        name: block.name,
        arguments: block.arguments,
        schema: schemas.get(block.name),
        grammarLeak,
        config,
      })
      if (outcome.status === 'repaired') {
        changed = true
        audit({ tool: block.name, callId: String(block.id), status: outcome.status, rules: outcome.rules })
        yield { ...chunk, block: { ...block, arguments: outcome.arguments } }
        continue
      }
      if (outcome.status !== 'valid' && outcome.status !== 'unknown-tool') {
        audit({
          tool: block.name,
          callId: String(block.id),
          status: outcome.status,
          rules: outcome.rules,
          diagnostic: outcome.diagnostic,
        })
      }
      if (outcome.blockExecution && options.sessionId !== undefined) {
        pendingBlocks.push({
          callId: String(block.id),
          reason: `dsh-tool-repair rejected provider grammar leakage in tool "${block.name}"; regenerate the complete call`,
        })
      }
      yield chunk
      continue
    }
    if (chunk.type === 'finish') {
      if (options.sessionId !== undefined
        && chunk.reason.kind !== 'error'
        && chunk.reason.kind !== 'aborted'
        && chunk.reason.kind !== 'max-tokens') {
        for (const pending of pendingBlocks) blocked.add(String(options.sessionId), pending.callId, pending.reason)
      }
      yield changed ? { type: 'finish', reason: chunk.reason } : chunk
      continue
    }
    yield chunk
  }
}
