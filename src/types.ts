/** Type-only contracts for schema-guided DSH tool-call repair. */

import type { ToolSchema } from '@monotykamary/dsh-llm'

/** Explicit tool → canonical field → accepted alias configuration. */
export type ToolFieldAliases = Record<string, Record<string, string[]>>

/** Cordis configuration accepted by dsh-tool-repair. */
export interface Config {
  /** Case-insensitive provider/model substrings whose outputs may contain GLM grammar markers. */
  grammarLeakModels?: string[]
  /** Whether balanced malformed JSON may pass through `jsonrepair` before schema validation. */
  repairJsonSyntax?: boolean
  /** Whether an invalid null optional property is treated as omission. */
  dropOptionalNulls?: boolean
  /** Whether a JSON string may become the array/object required by its property schema. */
  parseStringifiedCollections?: boolean
  /** Explicit, tool-specific field aliases; no fuzzy matching is performed. */
  aliases?: ToolFieldAliases
  /** Emit rule names and tool identity through the Cordis logger; arguments are never logged. */
  debug?: boolean
}

/** Fully resolved repair behavior used for one stream. */
export interface ResolvedConfig {
  readonly grammarLeakModels: readonly string[]
  readonly repairJsonSyntax: boolean
  readonly dropOptionalNulls: boolean
  readonly parseStringifiedCollections: boolean
  readonly aliases: ToolFieldAliases
  readonly debug: boolean
}

/** Deterministic repair rules exposed for diagnostics and tests. */
export type RepairRule =
  | 'decodeGlmArguments'
  | 'stripGrammarTokens'
  | 'repairJsonSyntax'
  | 'renameAliasedField'
  | 'dropOptionalNull'
  | 'parseStringifiedCollection'

/** Result of validating and optionally repairing one finalized tool call. */
export interface ToolCallRepairResult {
  readonly status: 'valid' | 'repaired' | 'unrepairable' | 'unknown-tool' | 'oversized'
  readonly arguments: string
  readonly rules: readonly RepairRule[]
  readonly diagnostic?: string
  /** A configured grammar marker survived safe boundary repair and must not reach a tool body. */
  readonly blockExecution: boolean
}

/** Input to the pure finalized-call repair function. */
export interface ToolCallRepairInput {
  readonly name: string
  readonly arguments: string
  readonly schema: ToolSchema | undefined
  readonly grammarLeak: boolean
  readonly config: ResolvedConfig
}
