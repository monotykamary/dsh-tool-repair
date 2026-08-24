/**
 * Schema-guided repair for finalized DeepSeek Harness tool calls.
 *
 * The plugin wraps `llm/stream`, validates against the exact tool schemas sent
 * in that request, and emits only candidates that pass DSH's authoritative
 * JSON Schema validator. A companion ToolRuntime guard rejects configured
 * grammar leakage that remains ambiguous after boundary repair.
 * @module dsh-tool-repair
 */

import type { Context } from '@monotykamary/cordis'
import z from '@monotykamary/schemastery'
import type { StreamChunk } from '@monotykamary/dsh-llm'
import type {} from '@monotykamary/dsh-llm'
import type {} from '@monotykamary/dsh-tools'
import { BlockedCallStore, repairToolCallStream } from './stream.ts'
import type { Config as ToolRepairConfig, ResolvedConfig } from './types.ts'

/** Cordis plugin name and bundle row id. */
export const name = 'dsh-tool-repair'

/** Services whose stream and pre-execution operations this plugin extends. */
export const inject = ['llm', 'tools']

/** Public plugin configuration. */
export interface Config extends ToolRepairConfig {}

/** Runtime configuration schema; unknown keys are rejected by Cordis. */
export const Config: z<Config> = z.object({
  grammarLeakModels: z.array(z.string().min(1)).default([]),
  repairJsonSyntax: z.boolean().default(true),
  dropOptionalNulls: z.boolean().default(true),
  parseStringifiedCollections: z.boolean().default(true),
  aliases: z.dict(z.dict(z.array(z.string().min(1)))).default({}),
  debug: z.boolean().default(false),
})

function resolveConfig(config: Config): ResolvedConfig {
  return {
    grammarLeakModels: [...config.grammarLeakModels ?? []],
    repairJsonSyntax: config.repairJsonSyntax ?? true,
    dropOptionalNulls: config.dropOptionalNulls ?? true,
    parseStringifiedCollections: config.parseStringifiedCollections ?? true,
    aliases: config.aliases ?? {},
    debug: config.debug ?? false,
  }
}

/**
 * Install finalized-call repair and the residual-marker execution guard.
 * @param ctx - Cordis context carrying DSH LLM and ToolRuntime services.
 * @param config - validated route and repair policy.
 */
export function apply(ctx: Context, config: Config): void {
  const resolved = resolveConfig(config)
  const blocked = new BlockedCallStore()
  ctx.effect(() => () => { blocked.clear() })

  ctx.tools.guard((execution) => {
    if (execution.agent === undefined) return undefined
    return blocked.take(String(execution.agent.session.id), String(execution.callId))
  })
  ctx.on('tools/result', (execution) => {
    if (execution.agent !== undefined) {
      blocked.delete(String(execution.agent.session.id), String(execution.callId))
    }
  })
  ctx.on('llm/stream', (options, next): AsyncIterable<StreamChunk> => repairToolCallStream(
    options,
    next(),
    resolved,
    blocked,
    (event) => {
      if (!resolved.debug) return
      const rules = event.rules.length === 0 ? 'none' : event.rules.join(',')
      const diagnostic = event.diagnostic === undefined ? '' : ` diagnostic=${JSON.stringify(event.diagnostic)}`
      ctx.logger.info(`dsh-tool-repair: tool=${event.tool} call=${event.callId} status=${event.status} rules=${rules}${diagnostic}`)
    },
  ))
}

export { repairToolCall } from './repair.ts'
export { BlockedCallStore, repairToolCallStream } from './stream.ts'
export type {
  RepairRule,
  ResolvedConfig,
  ToolCallRepairInput,
  ToolCallRepairResult,
  ToolFieldAliases,
} from './types.ts'
