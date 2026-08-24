/** Validate-then-repair logic for finalized DSH tool-call arguments. */

import { jsonrepair } from 'jsonrepair'
import { validateJsonSchemaValue } from '@monotykamary/dsh-tools'
import type { JsonSchemaNode } from '@monotykamary/dsh-tools'
import type {
  RepairRule,
  ResolvedConfig,
  ToolCallRepairInput,
  ToolCallRepairResult,
  ToolFieldAliases,
} from './types.ts'

const MAX_ARGUMENT_BYTES = 1024 * 1024
const MAX_SCHEMA_WALK_DEPTH = 32
const MAX_SCHEMA_WALK_NODES = 4096
const GRAMMAR_MARKERS = ['<arg_key>', '</arg_key>', '<arg_value>', '</arg_value>'] as const

interface ParsedArguments {
  readonly value: unknown
  readonly rules: RepairRule[]
}

interface GrammarNormalization {
  readonly value: unknown
  readonly changed: boolean
  readonly collision: boolean
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function addRule(rules: RepairRule[], rule: RepairRule): void {
  if (!rules.includes(rule)) rules.push(rule)
}

function stripFence(raw: string): { text: string; changed: boolean } {
  const match = /^\s*```(?:json)?\s*\n([\s\S]*?)\n```\s*$/iu.exec(raw)
  return match === null ? { text: raw, changed: false } : { text: match[1]!, changed: true }
}

function structurallyCompleteJson(source: string): boolean {
  const stack: string[] = []
  let quote: '"' | "'" | undefined
  let escaped = false
  let sawContainer = false
  for (const character of source) {
    if (quote !== undefined) {
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === quote) quote = undefined
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      continue
    }
    if (character === '{' || character === '[') {
      stack.push(character)
      sawContainer = true
      continue
    }
    if (character === '}' || character === ']') {
      const expected = character === '}' ? '{' : '['
      if (stack.pop() !== expected) return false
    }
  }
  return sawContainer && quote === undefined && !escaped && stack.length === 0
}

function parseGlmValue(source: string): unknown {
  const trimmed = source.trim()
  try {
    return JSON.parse(trimmed) as unknown
  } catch {
    return trimmed
  }
}

function decodeGlmArguments(source: string, toolName: string): Record<string, unknown> | undefined {
  const pair = /<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/giu
  const matches = [...source.matchAll(pair)]
  if (matches.length === 0) return undefined
  const output: Record<string, unknown> = Object.create(null)
  for (const match of matches) {
    const key = match[1]!.trim()
    if (key === '' || Object.hasOwn(output, key)) return undefined
    output[key] = parseGlmValue(match[2]!)
  }
  const remainder = source
    .replace(pair, '')
    .replace(/<\/?tool_call>/giu, '')
    .trim()
  return remainder === '' || remainder === toolName ? output : undefined
}

function parseArguments(
  source: string,
  toolName: string,
  grammarLeak: boolean,
  config: ResolvedConfig,
): ParsedArguments | undefined {
  try {
    return { value: JSON.parse(source) as unknown, rules: [] }
  } catch {
    if (grammarLeak) {
      const decoded = decodeGlmArguments(source, toolName)
      if (decoded !== undefined) return { value: decoded, rules: ['decodeGlmArguments'] }
    }
    if (!config.repairJsonSyntax) return undefined
    const fenced = stripFence(source)
    if (!structurallyCompleteJson(fenced.text)) return undefined
    try {
      return {
        value: JSON.parse(jsonrepair(fenced.text)) as unknown,
        rules: ['repairJsonSyntax'],
      }
    } catch {
      return undefined
    }
  }
}

function stripBoundary(value: string, open: string, close: string): string | undefined {
  let output = value
  let changed = false
  if (output.startsWith(open)) {
    output = output.slice(open.length)
    changed = true
  }
  if (output.endsWith(close)) {
    output = output.slice(0, -close.length)
    changed = true
  }
  return changed ? output.trim() : undefined
}

function normalizeGrammar(value: unknown): GrammarNormalization {
  if (typeof value === 'string') {
    const stripped = stripBoundary(value, '<arg_value>', '</arg_value>')
    return { value: stripped ?? value, changed: stripped !== undefined, collision: false }
  }
  if (Array.isArray(value)) {
    let changed = false
    const output: unknown[] = []
    for (const item of value) {
      const normalized = normalizeGrammar(item)
      if (normalized.collision) return normalized
      changed ||= normalized.changed
      output.push(normalized.value)
    }
    return { value: output, changed, collision: false }
  }
  if (!isRecord(value)) return { value, changed: false, collision: false }
  let changed = false
  const output: Record<string, unknown> = Object.create(null)
  for (const [key, item] of Object.entries(value)) {
    const strippedKey = stripBoundary(key, '<arg_key>', '</arg_key>')
    const normalizedKey = strippedKey ?? key
    if (Object.hasOwn(output, normalizedKey)) return { value, changed: false, collision: true }
    const normalized = normalizeGrammar(item)
    if (normalized.collision) return normalized
    output[normalizedKey] = normalized.value
    changed ||= strippedKey !== undefined || normalized.changed
  }
  return { value: output, changed, collision: false }
}

function containsGrammarMarker(value: unknown): boolean {
  if (typeof value === 'string') return GRAMMAR_MARKERS.some(marker => value.includes(marker))
  if (Array.isArray(value)) return value.some(containsGrammarMarker)
  if (!isRecord(value)) return false
  return Object.entries(value).some(([key, item]) =>
    GRAMMAR_MARKERS.some(marker => key.includes(marker)) || containsGrammarMarker(item))
}

function propertiesOf(schema: Record<string, unknown>): Record<string, Record<string, unknown>> {
  const properties = schema.properties
  if (!isRecord(properties)) return {}
  return Object.fromEntries(Object.entries(properties).filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1])))
}

function requiredOf(schema: Record<string, unknown>): Set<string> {
  return new Set(Array.isArray(schema.required)
    ? schema.required.filter((value): value is string => typeof value === 'string')
    : [])
}

function validate(schema: Record<string, unknown>, value: unknown): string[] {
  return validateJsonSchemaValue(schema as JsonSchemaNode, value, 'arguments')
}

function expectedCollection(schema: Record<string, unknown>): 'array' | 'object' | undefined {
  if (schema.type === 'array' || schema.type === 'object') return schema.type
  if (!Array.isArray(schema.oneOf)) return undefined
  const types = new Set<'array' | 'object'>()
  for (const branch of schema.oneOf) {
    if (isRecord(branch) && (branch.type === 'array' || branch.type === 'object')) types.add(branch.type)
  }
  return types.size === 1 ? types.values().next().value : undefined
}

function repairAliases(
  toolName: string,
  value: Record<string, unknown>,
  schema: Record<string, unknown>,
  aliases: ToolFieldAliases,
  rules: RepairRule[],
): void {
  const configured = aliases[toolName]
  if (configured === undefined) return
  const properties = propertiesOf(schema)
  for (const [canonical, names] of Object.entries(configured)) {
    if (!Object.hasOwn(properties, canonical) || Object.hasOwn(value, canonical)) continue
    const present = names.filter(name => name !== canonical && Object.hasOwn(value, name))
    if (present.length !== 1) continue
    const alias = present[0]!
    value[canonical] = value[alias]
    delete value[alias]
    addRule(rules, 'renameAliasedField')
  }
}

function repairBySchema(
  value: unknown,
  schema: Record<string, unknown>,
  config: ResolvedConfig,
  rules: RepairRule[],
  state: { nodes: number },
  depth: number,
): unknown {
  state.nodes += 1
  if (depth > MAX_SCHEMA_WALK_DEPTH || state.nodes > MAX_SCHEMA_WALK_NODES) return value

  if (Array.isArray(schema.oneOf)) {
    const candidates: { value: unknown; rules: RepairRule[] }[] = []
    for (const branch of schema.oneOf) {
      if (!isRecord(branch)) continue
      const branchRules: RepairRule[] = []
      const candidate = repairBySchema(structuredClone(value), branch, config, branchRules, state, depth + 1)
      if (validate(branch, candidate).length === 0) candidates.push({ value: candidate, rules: branchRules })
    }
    const unique = new Map(candidates.map(candidate => [JSON.stringify(candidate.value), candidate]))
    if (unique.size === 1) {
      const selected = [...unique.values()][0]!
      for (const rule of selected.rules) addRule(rules, rule)
      return selected.value
    }
  }

  if (Array.isArray(value)) {
    if (!isRecord(schema.items)) return value
    for (let index = 0; index < value.length; index += 1) {
      value[index] = repairBySchema(value[index], schema.items, config, rules, state, depth + 1)
    }
    return value
  }
  if (!isRecord(value)) return value

  const properties = propertiesOf(schema)
  const required = requiredOf(schema)
  for (const [key, propertySchema] of Object.entries(properties)) {
    if (!Object.hasOwn(value, key)) continue
    const item = value[key]
    if (config.dropOptionalNulls && item === null && !required.has(key) && validate(propertySchema, null).length > 0) {
      delete value[key]
      addRule(rules, 'dropOptionalNull')
      continue
    }
    if (config.parseStringifiedCollections && typeof item === 'string' && expectedCollection(propertySchema) !== undefined) {
      try {
        const parsed = JSON.parse(item) as unknown
        if (validate(propertySchema, parsed).length === 0) {
          value[key] = parsed
          addRule(rules, 'parseStringifiedCollection')
          continue
        }
      } catch {
        // Invalid embedded JSON stays unchanged and fails authoritative validation below.
      }
    }
    value[key] = repairBySchema(item, propertySchema, config, rules, state, depth + 1)
  }
  return value
}

function unrepairable(
  input: ToolCallRepairInput,
  diagnostic: string,
  blockExecution = false,
  rules: readonly RepairRule[] = [],
): ToolCallRepairResult {
  return {
    status: 'unrepairable',
    arguments: input.arguments,
    rules,
    diagnostic,
    blockExecution,
  }
}

/**
 * Validate and conservatively repair one finalized tool call against the exact request schema.
 * @param input - finalized call, request schema, route classification, and resolved plugin config.
 * @returns unchanged valid input, one revalidated candidate, or a fail-closed result.
 */
export function repairToolCall(input: ToolCallRepairInput): ToolCallRepairResult {
  if (input.schema === undefined) {
    return { status: 'unknown-tool', arguments: input.arguments, rules: [], blockExecution: false }
  }
  if (utf8Bytes(input.arguments) > MAX_ARGUMENT_BYTES) {
    return {
      status: 'oversized',
      arguments: input.arguments,
      rules: [],
      diagnostic: `tool arguments exceed ${String(MAX_ARGUMENT_BYTES)} bytes`,
      blockExecution: false,
    }
  }

  const parsed = parseArguments(input.arguments, input.name, input.grammarLeak, input.config)
  if (parsed === undefined) return unrepairable(input, 'tool arguments are incomplete or irreparable JSON')
  const schema = input.schema.parameters
  let candidate = structuredClone(parsed.value)
  const rules = [...parsed.rules]

  if (input.grammarLeak) {
    const normalized = normalizeGrammar(candidate)
    if (normalized.collision) return unrepairable(input, 'grammar-token key repair would overwrite another field', true, rules)
    candidate = normalized.value
    if (normalized.changed) addRule(rules, 'stripGrammarTokens')
    if (containsGrammarMarker(candidate)) {
      return unrepairable(input, 'provider grammar marker remains inside tool arguments', true, rules)
    }
  }

  try {
    const originalValid = parsed.rules.length === 0 && validate(schema, parsed.value).length === 0
    if (originalValid && rules.length === 0) {
      return { status: 'valid', arguments: input.arguments, rules: [], blockExecution: false }
    }
    if (isRecord(candidate)) repairAliases(input.name, candidate, schema, input.config.aliases, rules)
    candidate = repairBySchema(candidate, schema, input.config, rules, { nodes: 0 }, 0)
    const violations = validate(schema, candidate)
    if (violations.length > 0) return unrepairable(input, violations.join('; '), false, rules)
    return {
      status: 'repaired',
      arguments: JSON.stringify(candidate),
      rules,
      blockExecution: false,
    }
  } catch (error: unknown) {
    return unrepairable(input, `schema validation failed: ${error instanceof Error ? error.message : String(error)}`, false, rules)
  }
}
