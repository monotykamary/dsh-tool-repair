import { describe, expect, it } from 'vitest'
import type { ToolSchema } from '@monotykamary/dsh-llm'
import { repairToolCall } from '../src/repair.ts'
import type { ResolvedConfig } from '../src/types.ts'

const config: ResolvedConfig = {
  grammarLeakModels: ['glm'],
  repairJsonSyntax: true,
  dropOptionalNulls: true,
  parseStringifiedCollections: true,
  aliases: {},
  debug: false,
}

function schema(properties: Record<string, unknown>, required: string[] = []): ToolSchema {
  return {
    name: 'demo',
    description: 'Demo tool.',
    parameters: { type: 'object', additionalProperties: false, properties, required },
  }
}


function customSchema(parameters: Record<string, unknown>, name = 'demo'): ToolSchema {
  return { name, description: 'Demo tool.', parameters } as ToolSchema
}

function repair(
  raw: string,
  parameters: ToolSchema,
  overrides: Partial<ResolvedConfig> = {},
  grammarLeak = false,
) {
  return repairToolCall({
    name: parameters.name,
    arguments: raw,
    schema: parameters,
    grammarLeak,
    config: { ...config, ...overrides },
  })
}

describe('repairToolCall', () => {
  it('passes valid arguments through byte-for-byte', () => {
    const raw = '{ "command" : "pwd" }'
    expect(repair(raw, schema({ command: { type: 'string' } }, ['command']))).toEqual({
      status: 'valid', arguments: raw, rules: [], blockExecution: false,
    })
  })

  it('repairs configured GLM boundary tokens in keys and values', () => {
    const result = repair(
      '{"<arg_key>command":"<arg_value>pwd</arg_value>"}',
      schema({ command: { type: 'string' } }, ['command']),
      {},
      true,
    )
    expect(result).toMatchObject({
      status: 'repaired',
      rules: ['stripGrammarTokens'],
      blockExecution: false,
    })
    expect(JSON.parse(result.arguments)).toEqual({ command: 'pwd' })
  })

  it('decodes only complete GLM key/value pairs', () => {
    const result = repair(
      '<tool_call>demo<arg_key>command</arg_key><arg_value>"pwd"</arg_value></tool_call>',
      schema({ command: { type: 'string' } }, ['command']),
      {},
      true,
    )
    expect(result.status).toBe('repaired')
    expect(result.rules).toContain('decodeGlmArguments')
    expect(JSON.parse(result.arguments)).toEqual({ command: 'pwd' })
  })

  it('fails closed on key collisions and mid-string grammar markers', () => {
    const commandSchema = schema({ command: { type: 'string' } }, ['command'])
    expect(repair(
      '{"command":"one","<arg_key>command":"two"}',
      commandSchema,
      {},
      true,
    )).toMatchObject({ status: 'unrepairable', blockExecution: true })

    const codeSchema = schema({ code: { type: 'string' } }, ['code'])
    expect(repair(
      '{"code":"return await tools.bash({ description:<arg_value>Inspect })"}',
      codeSchema,
      {},
      true,
    )).toMatchObject({
      status: 'unrepairable',
      blockExecution: true,
      diagnostic: 'provider grammar marker remains inside tool arguments',
    })
  })

  it('repairs balanced JSON syntax but refuses truncated input', () => {
    const commandSchema = schema({ command: { type: 'string' } }, ['command'])
    const trailing = repair('{"command":"pwd",}', commandSchema)
    expect(trailing.status).toBe('repaired')
    expect(trailing.rules).toEqual(['repairJsonSyntax'])
    expect(JSON.parse(trailing.arguments)).toEqual({ command: 'pwd' })

    expect(repair('{"command":"rm -rf /', commandSchema)).toMatchObject({
      status: 'unrepairable',
      diagnostic: 'tool arguments are incomplete or irreparable JSON',
    })
  })

  it('strips exact JSON fences before repairing balanced syntax', () => {
    const result = repair('```json\n{"command":"pwd",}\n```', schema({ command: { type: 'string' } }, ['command']))
    expect(result.status).toBe('repaired')
    expect(JSON.parse(result.arguments)).toEqual({ command: 'pwd' })
  })

  it('drops optional nulls and parses stringified collections only when the schema accepts them', () => {
    const collectionSchema = schema({
      command: { type: 'string' },
      offset: { type: 'integer' },
      files: { type: 'array', items: { type: 'string' } },
    }, ['command', 'files'])
    const result = repair(
      '{"command":"pwd","offset":null,"files":"[\\"a\\",\\"b\\"]"}',
      collectionSchema,
    )
    expect(result.rules).toEqual(['dropOptionalNull', 'parseStringifiedCollection'])
    expect(JSON.parse(result.arguments)).toEqual({ command: 'pwd', files: ['a', 'b'] })
  })

  it('uses only explicit aliases that target a real schema property', () => {
    const readSchema = { ...schema({ path: { type: 'string' } }, ['path']), name: 'read' }
    const result = repair('{"file_path":"README.md"}', readSchema, {
      aliases: { read: { path: ['file_path'] } },
    })
    expect(result.rules).toContain('renameAliasedField')
    expect(JSON.parse(result.arguments)).toEqual({ path: 'README.md' })
  })

  it('never fabricates a missing required field or drops an unknown field', () => {
    const result = repair(
      '{"code":"return 1","mystery":true}',
      schema({ code: { type: 'string' }, description: { type: 'string' } }, ['code', 'description']),
    )
    expect(result.status).toBe('unrepairable')
    expect(result.arguments).toBe('{"code":"return 1","mystery":true}')
    expect(result.rules).toEqual([])
  })

  it('reports unknown and oversized calls without attempting repair', () => {
    expect(repairToolCall({
      name: 'missing', arguments: '{}', schema: undefined, grammarLeak: false, config,
    })).toMatchObject({ status: 'unknown-tool', blockExecution: false })
    const large = JSON.stringify({ value: 'x'.repeat(1024 * 1024) })
    expect(repair(large, schema({ value: { type: 'string' } }, ['value']))).toMatchObject({
      status: 'oversized', blockExecution: false,
    })
  })

  it('rejects every incomplete or irreparable JSON termination state', () => {
    const commandSchema = schema({ command: { type: 'string' } }, ['command'])
    for (const raw of [
      'plain text',
      '{"command":]',
      '{"command":"open}',
      '{"command":"escape\\\\',
      '{"command":"pwd"',
      '{:}',
    ]) {
      expect(repair(raw, commandSchema).status).toBe('unrepairable')
    }
    expect(repair('{"command":"pwd",}', commandSchema, { repairJsonSyntax: false }).status)
      .toBe('unrepairable')
  })

  it('repairs single-quoted escaped strings only after structural completion', () => {
    const result = repair("{'command':'it" + '\\' + "'s'}", schema({ command: { type: 'string' } }, ['command']))
    expect(result.status).toBe('repaired')
    expect(JSON.parse(result.arguments)).toEqual({ command: "it's" })
  })

  it('decodes bare GLM values and rejects empty, duplicate, incomplete, or foreign pairs', () => {
    const commandSchema = schema({ command: { type: 'string' } }, ['command'])
    const bare = repair(
      '<arg_key>command</arg_key><arg_value> pwd </arg_value>',
      commandSchema,
      {},
      true,
    )
    expect(JSON.parse(bare.arguments)).toEqual({ command: 'pwd' })
    for (const raw of [
      '<arg_key> </arg_key><arg_value>pwd</arg_value>',
      '<arg_key>command</arg_key><arg_value>pwd</arg_value><arg_key>command</arg_key><arg_value>again</arg_value>',
      '<arg_key>command</arg_key><arg_value>pwd</arg_value>foreign',
      '<arg_key>command</arg_key><arg_value>pwd',
    ]) {
      expect(repair(raw, commandSchema, {}, true).status).toBe('unrepairable')
    }
  })

  it('normalizes close-only values, arrays, primitives, and nested collisions conservatively', () => {
    const closeOnly = repair(
      '{"command":"pwd</arg_value>"}',
      schema({ command: { type: 'string' } }, ['command']),
      {},
      true,
    )
    expect(JSON.parse(closeOnly.arguments)).toEqual({ command: 'pwd' })

    const arrayResult = repair(
      '["plain","<arg_value>fixed</arg_value>"]',
      customSchema({ type: 'array', items: { type: 'string' } }),
      {},
      true,
    )
    expect(JSON.parse(arrayResult.arguments)).toEqual(['plain', 'fixed'])

    expect(repair('null', customSchema({ type: 'null' }), {}, true)).toMatchObject({ status: 'valid' })
    expect(repair(
      '[{"key":"one","<arg_key>key":"two"}]',
      customSchema({ type: 'array', items: { type: 'object' } }),
      {},
      true,
    )).toMatchObject({ status: 'unrepairable', blockExecution: true })
    expect(repair(
      '{"outer":{"key":"one","<arg_key>key":"two"}}',
      schema({ outer: { type: 'object' } }),
      {},
      true,
    )).toMatchObject({ status: 'unrepairable', blockExecution: true })
  })

  it('blocks residual grammar markers in array values and object keys', () => {
    expect(repair(
      '["plain","mid <arg_key> marker"]',
      customSchema({ type: 'array', items: { type: 'string' } }),
      {},
      true,
    )).toMatchObject({ status: 'unrepairable', blockExecution: true })
    expect(repair(
      '{"mid<arg_value>key":"value"}',
      customSchema({ type: 'object', additionalProperties: true }),
      {},
      true,
    )).toMatchObject({ status: 'unrepairable', blockExecution: true })
  })

  it('handles absent schema metadata and ignores inapplicable alias rows', () => {
    const noProperties = customSchema({ type: 'object', additionalProperties: true })
    expect(repair('{"free":true,}', noProperties).status).toBe('repaired')

    const aliases = { demo: { missing: ['other'], path: ['path', 'a', 'b'] } }
    const pathSchema = customSchema({
      type: 'object', additionalProperties: true,
      properties: { path: { type: 'string' } }, required: ['path'],
    })
    expect(repair('{"path":"kept","a":"one","b":"two",}', pathSchema, { aliases }).status).toBe('repaired')
    expect(repair('{"a":"one","b":"two",}', pathSchema, { aliases }).status).toBe('unrepairable')

    const odd = customSchema({
      type: 'object', additionalProperties: true,
      properties: { path: { type: 'string' }, ignored: true }, required: ['path', 42],
    })
    expect(repair('{"path":"kept",}', odd).status).toBe('unrepairable')
  })

  it('repairs schema-selected oneOf collections only when the candidate is unique', () => {
    const selected = customSchema({
      oneOf: [
        {
          type: 'object', additionalProperties: false,
          properties: { files: { type: 'array', items: { type: 'string' } } }, required: ['files'],
        },
        {
          type: 'object', additionalProperties: false,
          properties: { count: { type: 'integer' } }, required: ['count'],
        },
      ],
    })
    const repaired = repair('{"files":"[\\"a\\"]",}', selected)
    expect(repaired.rules).toEqual(['repairJsonSyntax', 'parseStringifiedCollection'])
    expect(JSON.parse(repaired.arguments)).toEqual({ files: ['a'] })

    const duplicate = customSchema({
      oneOf: [
        { type: 'array', items: { type: 'string' } },
        { type: 'array', items: { type: 'string' } },
      ],
    })
    expect(repair('["a",]', duplicate).status).toBe('unrepairable')
    expect(repair('{"value":true,}', customSchema({
      oneOf: [null, { type: 'object', additionalProperties: true }],
    })).status).toBe('unrepairable')

    const distinct = customSchema({
      oneOf: [
        { type: 'object', properties: { value: { type: 'string' } }, additionalProperties: false },
        { type: 'object', properties: { value: { type: 'null' } }, additionalProperties: false },
      ],
    })
    expect(repair('{"value":null,}', distinct).status).toBe('repaired')
  })

  it('parses direct and oneOf collection strings only when accepted', () => {
    const result = repair(
      '{"object":"{\\"ok\\":true}","union":"[1,2]","bad":"[1]","invalid":"["}',
      schema({
        object: { type: 'object' },
        union: { oneOf: [{ type: 'array' }, { type: 'array', minItems: 1 }] },
        bad: { type: 'array', items: { type: 'string' } },
        invalid: { type: 'array' },
      }),
    )
    expect(result.status).toBe('unrepairable')
    expect(result.rules).toContain('parseStringifiedCollection')

    expect(repair(
      '{"value":"[]",}',
      schema({ value: { oneOf: [{ type: 'array' }, { type: 'object' }] } }),
    ).status).toBe('unrepairable')
    expect(repair(
      '{"value":"[]",}',
      schema({ value: { type: 'array' } }),
      { parseStringifiedCollections: false },
    ).status).toBe('unrepairable')
    expect(repair(
      '{"value":"text",}',
      schema({ value: { oneOf: [{ type: 'string' }] } }),
    ).status).toBe('repaired')
  })

  it('keeps required or schema-valid nulls and deduplicates repeated rules', () => {
    const result = repair(
      '{"first":null,"second":null,}',
      schema({ first: { type: 'string' }, second: { type: 'string' } }),
    )
    expect(result.rules).toEqual(['repairJsonSyntax', 'dropOptionalNull'])
    expect(JSON.parse(result.arguments)).toEqual({})

    expect(repair(
      '{"value":null,}',
      schema({ value: { type: 'string' } }, ['value']),
    ).status).toBe('unrepairable')
    expect(repair(
      '{"value":null,}',
      schema({ value: { oneOf: [{ type: 'string' }, { type: 'null' }] } }),
    ).status).toBe('repaired')
    expect(repair(
      '{"value":null,}',
      schema({ value: { type: 'string' } }),
      { dropOptionalNulls: false },
    ).status).toBe('unrepairable')
  })

  it('bounds schema traversal by depth and node count', () => {
    let parameters: Record<string, unknown> = { type: 'string' }
    let value: unknown = 'leaf'
    for (let index = 0; index < 35; index += 1) {
      parameters = {
        type: 'object', additionalProperties: false,
        properties: { next: parameters }, required: ['next'],
      }
      value = { next: value }
    }
    const deep = `${JSON.stringify(value).slice(0, -1)},}`
    expect(repair(deep, customSchema(parameters)).status).toBe('repaired')

    const many = Array.from({ length: 4100 }, () => 'value')
    const wide = `${JSON.stringify(many).slice(0, -1)},]`
    expect(repair(wide, customSchema({ type: 'array', items: { type: 'string' } })).status).toBe('repaired')
    expect(repair('["value",]', customSchema({ type: 'array' })).status).toBe('repaired')
  })

  it('contains validation failures from Error and non-Error throws', () => {
    const throwing = (thrown: unknown): ToolSchema => customSchema({
      get type(): never { throw thrown },
    })
    expect(repair('{}', throwing(new Error('broken schema'))).diagnostic)
      .toBe('schema validation failed: broken schema')
    expect(repair('{}', throwing('broken schema')).diagnostic)
      .toBe('schema validation failed: broken schema')
  })
})
