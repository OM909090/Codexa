/**
 * Wire-body preflight: the gate that fixes the kiro/CodeWhisperer
 * "400 REQUEST_BODY_INVALID" (which failed every workspace + tripped a 120s
 * account lock). Two concerns:
 *   1. sanitizeWireToolSchema / sanitizeBodyToolSchemas — rewrite each tool
 *      schema to a conservative subset (drop $ref/$defs/anyOf/oneOf/allOf/not/
 *      nullable/title; flatten unions; force an object root), the shape OpenAI,
 *      Anthropic AND CodeWhisperer all accept.
 *   2. validateWireBody — reject a genuinely malformed body LOCALLY (clear
 *      reason, no network) while never rejecting a currently-valid one.
 */
import { describe, it, expect } from 'vitest'
import {
  sanitizeWireToolSchema,
  sanitizeBodyToolSchemas,
  sanitizeBodyMessages,
  validateWireBody
} from '../main/provider/gateway'
import { toOpenAIMessages } from '../main/provider/openai'
import { normalizeConvo } from '../main/provider/conversation'
import type { ChatMessage } from '@shared/types'

describe('sanitizeWireToolSchema', () => {
  it('keeps a simple builtin-style schema intact', () => {
    const schema = {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'file path' },
        limit: { type: 'number' }
      },
      required: ['path']
    }
    const out = sanitizeWireToolSchema(schema)
    expect(out.type).toBe('object')
    expect(out.properties).toEqual({
      path: { type: 'string', description: 'file path' },
      limit: { type: 'number' }
    })
    expect(out.required).toEqual(['path'])
  })

  it('strips $ref/$defs, not, and nullable (the constructs strict backends reject)', () => {
    const schema = {
      type: 'object',
      $defs: { Foo: { type: 'string' } },
      properties: {
        x: { $ref: '#/$defs/Foo' },
        y: { type: 'string', nullable: true },
        z: { not: { type: 'number' }, type: 'string' }
      }
    }
    const out = sanitizeWireToolSchema(schema)
    expect(out.$defs).toBeUndefined()
    const props = out.properties as Record<string, Record<string, unknown>>
    expect(props.x!.$ref).toBeUndefined()
    expect(props.y!.nullable).toBeUndefined()
    expect(props.y!.type).toBe('string')
    expect(props.z!.not).toBeUndefined()
    expect(props.z!.type).toBe('string')
  })

  it('flattens an anyOf to its object branch', () => {
    const schema = {
      anyOf: [
        { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
        { type: 'string' }
      ]
    }
    const out = sanitizeWireToolSchema(schema)
    expect(out.type).toBe('object')
    expect((out.properties as Record<string, unknown>).a).toEqual({ type: 'string' })
    expect(out.anyOf).toBeUndefined()
  })

  it('merges an allOf into one object node', () => {
    const schema = {
      type: 'object',
      allOf: [
        { properties: { a: { type: 'string' } } },
        { properties: { b: { type: 'number' } }, required: ['b'] }
      ]
    }
    const out = sanitizeWireToolSchema(schema)
    const props = out.properties as Record<string, unknown>
    expect(props.a).toEqual({ type: 'string' })
    expect(props.b).toEqual({ type: 'number' })
    expect(out.required).toEqual(['b'])
    expect(out.allOf).toBeUndefined()
  })

  it('merges anyOf/oneOf object branches into the SUPERSET of their fields (no branch hidden)', () => {
    // Mirrors the cua-driver `target` param: a discriminated union whose branches
    // expose DIFFERENT fields. Picking only the first branch (the old behavior)
    // hid the rest and the model guessed them. The model must instead see EVERY
    // legal field, the discriminant widened to an enum, and only the field
    // required by ALL branches kept required.
    const schema = {
      type: 'object',
      properties: {
        target: {
          oneOf: [
            {
              type: 'object',
              properties: { kind: { const: 'window', type: 'string' }, pid: { type: 'integer' }, window_id: { type: 'integer' } },
              required: ['kind', 'pid', 'window_id']
            },
            {
              type: 'object',
              properties: { kind: { const: 'desktop', type: 'string' }, display_id: { type: 'string' } },
              required: ['kind', 'display_id']
            }
          ]
        }
      }
    }
    const out = sanitizeWireToolSchema(schema)
    const target = (out.properties as Record<string, Record<string, unknown>>).target!
    expect(target.oneOf).toBeUndefined()
    const tp = target.properties as Record<string, Record<string, unknown>>
    // Superset: BOTH branches' fields are present so none is hidden from the model.
    expect(Object.keys(tp).sort()).toEqual(['display_id', 'kind', 'pid', 'window_id'])
    // The per-branch discriminant `const` is widened to an enum of every value.
    expect((tp.kind!.enum as unknown[]).slice().sort()).toEqual(['desktop', 'window'])
    expect(tp.kind!.const).toBeUndefined()
    // required = intersection: only `kind` (required by BOTH branches) survives,
    // so a branch-specific field never becomes globally mandatory.
    expect(target.required).toEqual(['kind'])
  })

  it('resolves a NESTED union and drops the null (optional) branch', () => {
    // The exact cua-driver `target` shape: anyOf:[ {oneOf:[window,desktop]}, {null} ].
    // The nested oneOf must be merged (both variants visible) and the bare-null
    // branch — which only marks the value optional — must not shadow the object
    // shape (the bug that left target empty for type_text/press_key/scroll).
    const schema = {
      type: 'object',
      properties: {
        target: {
          anyOf: [
            {
              oneOf: [
                { type: 'object', properties: { kind: { const: 'window', type: 'string' }, pid: { type: 'integer' }, window_id: { type: 'integer' } }, required: ['kind', 'pid', 'window_id'] },
                { type: 'object', properties: { kind: { const: 'desktop', type: 'string' }, display_id: { type: 'string' } }, required: ['kind', 'display_id'] }
              ]
            },
            { type: 'null' }
          ]
        }
      }
    }
    const out = sanitizeWireToolSchema(schema)
    const target = (out.properties as Record<string, Record<string, unknown>>).target!
    expect(target.anyOf).toBeUndefined()
    expect(target.oneOf).toBeUndefined()
    const tp = target.properties as Record<string, Record<string, unknown>>
    expect(Object.keys(tp).sort()).toEqual(['display_id', 'kind', 'pid', 'window_id'])
    expect((tp.kind!.enum as unknown[]).slice().sort()).toEqual(['desktop', 'window'])
    expect(target.required).toEqual(['kind'])
  })

  it('always returns an object root with a properties map, even for junk input', () => {
    expect(sanitizeWireToolSchema(undefined)).toEqual({ type: 'object', properties: {} })
    expect(sanitizeWireToolSchema('nonsense')).toEqual({ type: 'object', properties: {} })
    expect(sanitizeWireToolSchema({ type: 'string' })).toEqual({ type: 'object', properties: {} })
  })

  it('prunes required entries that do not reference a declared property', () => {
    const out = sanitizeWireToolSchema({
      type: 'object',
      properties: { a: { type: 'string' } },
      required: ['a', 'ghost']
    })
    expect(out.required).toEqual(['a'])
  })

  it('does not blow the stack on a deeply nested schema (bounded depth)', () => {
    let node: Record<string, unknown> = { type: 'string' }
    for (let i = 0; i < 25; i++) node = { type: 'object', properties: { child: node } }
    const out = sanitizeWireToolSchema(node)
    expect(out.type).toBe('object')
    expect(out.properties).toBeTypeOf('object')
  })
})

describe('sanitizeBodyToolSchemas', () => {
  it('rewrites OpenAI function.parameters while preserving type + name + description', () => {
    const body = {
      model: 'm',
      messages: [],
      tools: [
        {
          type: 'function',
          function: {
            name: 'do_thing',
            description: 'does a thing',
            parameters: { anyOf: [{ type: 'object', properties: { a: { type: 'string' } } }] }
          }
        }
      ]
    }
    const out = sanitizeBodyToolSchemas(body, 'openai')
    const tool = (out.tools as Record<string, unknown>[])[0]!
    expect(tool.type).toBe('function')
    const fn = tool.function as Record<string, unknown>
    expect(fn.name).toBe('do_thing')
    expect(fn.description).toBe('does a thing')
    expect((fn.parameters as Record<string, unknown>).type).toBe('object')
    expect((fn.parameters as Record<string, unknown>).anyOf).toBeUndefined()
  })

  it('rewrites Anthropic input_schema while preserving cache_control (prompt cache breakpoint)', () => {
    const body = {
      model: 'm',
      max_tokens: 4096,
      messages: [],
      tools: [
        {
          name: 'do_thing',
          description: 'does a thing',
          input_schema: { type: 'object', properties: { a: { type: 'string', nullable: true } } },
          cache_control: { type: 'ephemeral' }
        }
      ]
    }
    const out = sanitizeBodyToolSchemas(body, 'anthropic')
    const tool = (out.tools as Record<string, unknown>[])[0]!
    expect(tool.cache_control).toEqual({ type: 'ephemeral' })
    expect(tool.name).toBe('do_thing')
    const schema = tool.input_schema as Record<string, unknown>
    expect((schema.properties as Record<string, Record<string, unknown>>).a!.nullable).toBeUndefined()
  })

  it('leaves a tool-less body untouched', () => {
    const body = { model: 'm', messages: [{ role: 'user', content: 'hi' }] }
    expect(sanitizeBodyToolSchemas(body, 'openai')).toBe(body)
  })
})

describe('validateWireBody', () => {
  const okOpenAI = {
    model: 'kiro/claude-opus-4.8-thinking-agentic',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: {} } } }]
  }
  const okAnthropic = {
    model: 'claude',
    max_tokens: 8192,
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 'read_file', input_schema: { type: 'object', properties: {} } }]
  }

  it('accepts a well-formed OpenAI body', () => {
    expect(validateWireBody(okOpenAI, 'openai').ok).toBe(true)
  })

  it('accepts a well-formed Anthropic body', () => {
    expect(validateWireBody(okAnthropic, 'anthropic').ok).toBe(true)
  })

  it('rejects an empty conversation', () => {
    const r = validateWireBody({ model: 'm', messages: [] }, 'openai')
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/empty/i)
  })

  it('rejects a missing/empty model', () => {
    expect(validateWireBody({ model: '', messages: [{ role: 'user', content: 'x' }] }, 'openai').ok).toBe(false)
  })

  it('rejects an Anthropic body with no max_tokens', () => {
    const r = validateWireBody({ model: 'm', messages: [{ role: 'user', content: 'x' }] }, 'anthropic')
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/max_tokens/)
  })

  it('rejects a tool with an illegal name', () => {
    const r = validateWireBody(
      { ...okOpenAI, tools: [{ type: 'function', function: { name: 'bad name!', parameters: { type: 'object', properties: {} } } }] },
      'openai'
    )
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/name/i)
  })

  it('rejects an OpenAI tool missing type:function', () => {
    const r = validateWireBody(
      { ...okOpenAI, tools: [{ function: { name: 'x', parameters: { type: 'object', properties: {} } } }] },
      'openai'
    )
    expect(r.ok).toBe(false)
  })

  it('rejects a tool whose schema is not an object schema', () => {
    const r = validateWireBody(
      { ...okOpenAI, tools: [{ type: 'function', function: { name: 'x', parameters: 'nope' } }] },
      'openai'
    )
    expect(r.ok).toBe(false)
  })

  it('sanitize → validate: a nasty union MCP schema becomes acceptable', () => {
    const body = {
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        {
          type: 'function',
          function: {
            name: 'mcp__github__create_issue',
            parameters: { $ref: '#/$defs/X', anyOf: [{ type: 'object', properties: { title: { type: 'string' } } }] }
          }
        }
      ]
    }
    // Before sanitize the root isn't an object schema → invalid.
    expect(validateWireBody(body, 'openai').ok).toBe(false)
    // After sanitize it is → valid.
    expect(validateWireBody(sanitizeBodyToolSchemas(body, 'openai'), 'openai').ok).toBe(true)
  })

  it('rejects a non-positive or non-finite max_tokens in either format', () => {
    const base = { model: 'm', messages: [{ role: 'user', content: 'x' }] }
    expect(validateWireBody({ ...base, max_tokens: 0 }, 'openai').ok).toBe(false)
    expect(validateWireBody({ ...base, max_tokens: -5 }, 'openai').ok).toBe(false)
    expect(validateWireBody({ ...base, max_tokens: Number.NaN }, 'openai').ok).toBe(false)
  })

  it('rejects a non-boolean stream flag', () => {
    const r = validateWireBody(
      { model: 'm', messages: [{ role: 'user', content: 'x' }], stream: 'true' },
      'openai'
    )
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/stream/)
  })

  it('accepts a multi-turn tool conversation (assistant tool_calls + tool result)', () => {
    const body = {
      model: 'm',
      messages: [
        { role: 'user', content: 'run it' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 't1', type: 'function', function: { name: 'read_file', arguments: '{}' } }]
        },
        { role: 'tool', tool_call_id: 't1', content: 'ok' },
        { role: 'assistant', content: 'done' }
      ]
    }
    expect(validateWireBody(body, 'openai').ok).toBe(true)
  })

  it('rejects OpenAI tool messages with null/object content or missing tool_call_id', () => {
    const nullTool = {
      model: 'opencode/subq-savant-1.4-free',
      messages: [
        { role: 'user', content: 'check' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ls', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: null }
      ]
    }
    expect(validateWireBody(nullTool, 'openai').ok).toBe(false)

    const objTool = {
      ...nullTool,
      messages: [
        nullTool.messages[0],
        nullTool.messages[1],
        { role: 'tool', tool_call_id: 'c1', content: { ok: true } }
      ]
    }
    expect(validateWireBody(objTool, 'openai').ok).toBe(false)

    const missingId = {
      ...nullTool,
      messages: [
        nullTool.messages[0],
        nullTool.messages[1],
        { role: 'tool', tool_call_id: '', content: 'ok' }
      ]
    }
    expect(validateWireBody(missingId, 'openai').ok).toBe(false)
  })
})

describe('sanitizeBodyMessages & OpenAI wire serialization', () => {
  it('coerces null, empty, and non-string OpenAI tool outputs to valid strings', () => {
    const body = {
      model: 'opencode/subq-savant-1.4-free',
      messages: [
        { role: 'user', content: 'run tools' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 't1', type: 'function', function: { name: 'a', arguments: '{}' } },
            { id: 't2', type: 'function', function: { name: 'b', arguments: '{}' } },
            { id: 't3', type: 'function', function: { name: 'c', arguments: '{}' } }
          ]
        },
        { role: 'tool', tool_call_id: 't1', content: null },
        { role: 'tool', tool_call_id: 't2', content: { status: 200 } },
        { role: 'tool', tool_call_id: 't3', content: '   ' }
      ]
    }
    const clean = sanitizeBodyMessages(body, 'openai')
    const msgs = clean.messages as Array<Record<string, unknown>>
    expect(msgs[1]!.content).toBe('')
    expect(msgs[2]!.content).toBe('(no output)')
    expect(msgs[3]!.content).toBe('{"status":200}')
    expect(msgs[4]!.content).toBe('(no output)')
    expect(validateWireBody(clean, 'openai').ok).toBe(true)
  })

  it('toOpenAIMessages always emits string content for tool calls, tool results, and stripped images', () => {
    const callMsg: ChatMessage = {
      role: 'assistant',
      content: '',
      toolUses: [{ id: 'tc1', name: 'read_file', input: { path: 'a.ts' } }]
    }
    const callWire = toOpenAIMessages(callMsg, false) as Array<Record<string, unknown>>
    expect(callWire[0]!.content).toBe('')

    const badResultMsg = {
      role: 'user',
      content: '',
      toolResults: [
        { toolUseId: 'tc1', content: undefined as unknown as string },
        { toolUseId: 'tc2', content: { nested: 1 } as unknown as string }
      ]
    } satisfies ChatMessage
    const resWire = toOpenAIMessages(badResultMsg, false) as Array<Record<string, unknown>>
    expect(resWire[0]).toEqual({ role: 'tool', tool_call_id: 'tc1', content: '(no output)' })
    expect(resWire[1]).toEqual({ role: 'tool', tool_call_id: 'tc2', content: '{"nested":1}' })

    const imgOnly: ChatMessage = { role: 'user', content: '', images: ['data:image/png;base64,AAAA'] }
    const strippedWire = toOpenAIMessages(imgOnly, true) as Array<Record<string, unknown>>
    expect(strippedWire[0]).toEqual({ role: 'user', content: '(image omitted)' })
  })

  it('normalizeConvo drops turns left empty after pruning old images and re-merges neighbors', () => {
    const img = 'data:image/png;base64,iVBORw0KGgo='
    const convo: ChatMessage[] = [
      { role: 'user', content: '', images: [img] }, // 4th oldest image -> pruned & becomes empty
      { role: 'assistant', content: 'saw 1' },
      { role: 'user', content: 'msg 2', images: [img] },
      { role: 'assistant', content: 'saw 2' },
      { role: 'user', content: 'msg 3', images: [img] },
      { role: 'assistant', content: 'saw 3' },
      { role: 'user', content: 'msg 4', images: [img] }
    ]
    const norm = normalizeConvo(convo)
    // No message should be left completely empty after image pruning.
    for (const m of norm) {
      expect(Boolean(m.content?.trim()) || (m.images?.length ?? 0) > 0).toBe(true)
    }
    expect(norm[0]!.content).toBe('saw 1')
  })
})



