import { describe, expect, it } from 'bun:test'

import type { Components, Operation, Parameter, RequestBody, Schema } from '../openapi/index.js'
import {
  bodyInfo,
  collectSchemaRefs,
  inlineScalarRefs,
  isBodiless,
  isIgnoredParameter,
  isOptionalBody,
  jsonMediaType,
  jsonSchema,
  makeParamsSchema,
  moduleComponentRefs,
  placesOf,
  refSchemaName,
  responseInfo,
  responseSchema,
  sccSchemas,
  schemaRefKinds,
  stringifiedRefKinds,
  stringifyRefs,
  topoSortSchemas,
} from './schema.js'

describe('isIgnoredParameter', () => {
  it('ignores the Accept, Content-Type and Authorization headers, whatever their case', () => {
    expect(isIgnoredParameter({ in: 'header', name: 'Accept' })).toBe(true)
    expect(isIgnoredParameter({ in: 'header', name: 'content-type' })).toBe(true)
    expect(isIgnoredParameter({ in: 'header', name: 'AUTHORIZATION' })).toBe(true)
  })

  it('keeps any other header, and the same names outside the headers', () => {
    expect(isIgnoredParameter({ in: 'header', name: 'X-Region' })).toBe(false)
    expect(isIgnoredParameter({ in: 'query', name: 'accept' })).toBe(false)
    expect(isIgnoredParameter({ in: 'cookie', name: 'Authorization' })).toBe(false)
  })
})

describe('jsonSchema', () => {
  it('returns the application/json schema from a content map', () => {
    expect(jsonSchema({ 'application/json': { schema: { type: 'string' } } })).toStrictEqual({
      type: 'string',
    })
  })

  it('ignores non-json media types', () => {
    expect(
      jsonSchema({
        'application/xml': { schema: { type: 'integer' } },
        'application/json': { schema: { type: 'string' } },
      }),
    ).toStrictEqual({ type: 'string' })
  })

  it('compares a media type without its parameters and its case, the plain one first', () => {
    const text = { schema: { type: 'string' } } as const
    const number = { schema: { type: 'number' } } as const
    expect(jsonSchema({ 'application/JSON; charset=utf-8': text })).toBe(text.schema)
    expect(jsonSchema({ 'application/json; v=2': text, 'application/json': number })).toBe(
      number.schema,
    )
  })

  it('reads two versions of a media type as either of them', () => {
    const [one, two] = [{ schema: { type: 'string' } }, { schema: { type: 'number' } }] as const
    const versions = { 'application/json; v=1': one, 'application/json; v=2': two }
    expect(jsonSchema(versions)).toStrictEqual({ anyOf: [one.schema, two.schema] })
    expect(jsonSchema({ ...versions, 'application/json; v=2': one })).toBe(one.schema)
  })

  it('returns undefined when application/json is absent', () => {
    expect(jsonSchema({ 'application/xml': { schema: { type: 'integer' } } })).toBeUndefined()
  })

  it('returns undefined when application/json has no schema', () => {
    expect(jsonSchema({ 'application/json': {} })).toBeUndefined()
  })

  it('returns undefined for undefined content', () => {
    expect(jsonSchema(undefined)).toBeUndefined()
  })

  it('returns undefined for empty content map', () => {
    expect(jsonSchema({})).toBeUndefined()
  })

  it('accepts entries that look like Reference (no schema field)', () => {
    expect(jsonSchema({ 'application/json': { $ref: '#/components/x' } })).toBeUndefined()
  })
})

describe('jsonMediaType', () => {
  it('prefers application/json over a +json subtype', () => {
    expect(jsonMediaType({ 'application/problem+json': {}, 'application/json': {} })).toBe(
      'application/json',
    )
  })

  it('ranks application/json with parameters ahead of a +json subtype', () => {
    expect(
      jsonMediaType({
        'application/problem+json': {},
        'application/json; charset=utf-8': {},
      }),
    ).toBe('application/json; charset=utf-8')
  })

  it('falls back to a structured +json subtype', () => {
    expect(jsonMediaType({ 'text/plain': {}, 'application/vnd.example+json': {} })).toBe(
      'application/vnd.example+json',
    )
  })

  it('returns undefined when no media type is JSON', () => {
    expect(jsonMediaType({ 'application/xml': {} })).toBeUndefined()
    expect(jsonMediaType(undefined)).toBeUndefined()
  })
})

describe('responseSchema', () => {
  const text = { type: 'string' } as const
  const list = { type: 'array', items: text } as const

  it.each<[string, Parameters<typeof responseSchema>[0], Schema | undefined]>([
    ['no content', undefined, undefined],
    ['an empty content', {}, undefined],
    [
      'the best JSON',
      { 'application/problem+json': { schema: text }, 'application/json': { schema: list } },
      list,
    ],
    [
      'a JSON type that has a schema',
      { 'application/json': {}, 'application/problem+json': { schema: list } },
      list,
    ],
    ['a vendor +json type', { 'application/vnd.example+json': { schema: list } }, list],
    // They name no other type, so the schema is that of the value.
    ['any type', { '*/*': { schema: list } }, list],
    ['any application type', { 'application/*': { schema: list } }, list],
    ['any type beside a named one', { '*/*': { schema: list }, 'image/png': {} }, {}],
    ['a text', { 'text/plain; charset=utf-8': { schema: text } }, text],
    [
      'texts that say the same',
      { 'text/csv': { schema: text }, 'text/html': { schema: text } },
      text,
    ],
    // Of what is left a handler may have anything.
    ['JSON without a schema', { 'application/json': {} }, {}],
    ['a text without a schema', { 'text/plain': {} }, {}],
    ['a text of another type', { 'text/xml': { schema: list } }, {}],
    ['a text beside a file', { 'text/csv': { schema: text }, 'application/pdf': {} }, {}],
    ['events', { 'text/event-stream': { schema: text } }, {}],
    ['a file', { 'image/png': { schema: { type: 'string', format: 'binary' } } }, {}],
    ['a file of any type', { '*/*': { schema: { type: 'string', format: 'binary' } } }, {}],
    [
      'a file as text',
      { 'text/plain': { schema: { type: 'string', format: 'byte' as never } } },
      {},
    ],
    ['a $ref', { 'text/plain': { $ref: '#/components/mediaTypes/Text' } }, {}],
  ])('of %s', (_, content, schema) => {
    expect(responseSchema(content)).toStrictEqual(schema)
  })

  it('of a file that is a component or a branch', () => {
    const file = { type: 'string', format: 'binary' } as const
    const components = { schemas: { File: file, Either: { oneOf: [text, file] } } }
    for (const name of ['File', 'Either']) {
      const content = { '*/*': { schema: { $ref: `#/components/schemas/${name}` } } } as const
      expect(responseSchema(content, { components })).toStrictEqual({})
    }
  })

  it('of an answer that never has a body', () => {
    const content = { 'text/plain': { schema: text } }
    expect(responseSchema(content, { isBodiless: true })).toStrictEqual({})
    expect(responseSchema(undefined, { isBodiless: true })).toBeUndefined()
    expect(isBodiless('head', '200')).toBe(true)
    expect(['100', '204', '205', '304'].every((status) => isBodiless('get', status))).toBe(true)
    expect(isBodiless('get', '200')).toBe(false)
  })
})

describe('refSchemaName', () => {
  it('extracts bare name from #/components/schemas/Name', () => {
    expect(refSchemaName({ $ref: '#/components/schemas/Pet' })).toBe('Pet')
  })

  it('preserves names with dots / hyphens / underscores', () => {
    expect(refSchemaName({ $ref: '#/components/schemas/pet.entity' })).toBe('pet.entity')
    expect(refSchemaName({ $ref: '#/components/schemas/pet-entity' })).toBe('pet-entity')
    expect(refSchemaName({ $ref: '#/components/schemas/pet_entity' })).toBe('pet_entity')
  })

  it('returns null for refs outside #/components/schemas/', () => {
    expect(refSchemaName({ $ref: '#/components/parameters/X' })).toBeNull()
    expect(refSchemaName({ $ref: '#/components/responses/X' })).toBeNull()
  })

  it('returns null when $ref is missing', () => {
    expect(refSchemaName({ type: 'string' })).toBeNull()
  })

  it('returns null when schema is undefined', () => {
    expect(refSchemaName(undefined)).toBeNull()
  })

  it('returns null for an empty trailing segment', () => {
    expect(refSchemaName({ $ref: '#/components/schemas/' })).toBeNull()
  })
})

describe('bodyInfo', () => {
  const op = (requestBody: Operation['requestBody']): Operation => ({
    responses: {},
    requestBody,
  })

  it('returns {} when the operation has no request body', () => {
    expect(bodyInfo(op(undefined))).toStrictEqual({})
  })

  it('returns {} when the request body is itself a Reference', () => {
    expect(bodyInfo(op({ $ref: '#/components/requestBodies/Create' }))).toStrictEqual({})
  })

  it('returns { ref } when the json schema is a $ref to a component schema', () => {
    expect(
      bodyInfo(
        op({
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/Pet' } },
          },
        } satisfies RequestBody),
      ),
    ).toStrictEqual({ ref: 'Pet' })
  })

  it('returns { inline } for a nullable $ref, so the body also accepts null', () => {
    const schema = { $ref: '#/components/schemas/Pet', nullable: true } as const
    expect(
      bodyInfo(op({ content: { 'application/json': { schema } } } satisfies RequestBody)),
    ).toStrictEqual({ inline: schema })
  })

  it('returns { inline } when the json schema is an inline shape', () => {
    expect(
      bodyInfo(
        op({
          content: {
            'application/json': {
              schema: { type: 'object', properties: { id: { type: 'integer' } } },
            },
          },
        } satisfies RequestBody),
      ),
    ).toStrictEqual({ inline: { type: 'object', properties: { id: { type: 'integer' } } } })
  })

  it('returns { inline } for a $ref that may be left out, but not for one made of its defaults', () => {
    const body = (name: string) =>
      op({
        required: false,
        content: { 'application/json': { schema: { $ref: `#/components/schemas/${name}` } } },
      } satisfies RequestBody)
    const schemas = {
      Pet: { type: 'object', properties: { id: { type: 'integer' } } },
      Page: { type: 'object', properties: { size: { type: 'integer', default: 10 } } },
    } as const
    expect(bodyInfo(body('Pet'), { schemas })).toStrictEqual({
      inline: { $ref: '#/components/schemas/Pet' },
    })
    expect(bodyInfo(body('Page'), { schemas })).toStrictEqual({ ref: 'Page' })
  })

  it('returns {} when the body has no application/json content', () => {
    expect(
      bodyInfo(
        op({
          content: { 'application/xml': { schema: { type: 'string' } } },
        } satisfies RequestBody),
      ),
    ).toStrictEqual({})
  })

  it('hoists body-level x-* vendor extensions onto inline schema', () => {
    expect(
      bodyInfo(
        op({
          'x-required-message': 'body must be present',
          content: {
            'application/json': {
              schema: { type: 'object', properties: { id: { type: 'integer' } } },
            },
          },
        } satisfies RequestBody),
      ),
    ).toStrictEqual({
      inline: {
        'x-required-message': 'body must be present',
        type: 'object',
        properties: { id: { type: 'integer' } },
      },
    })
  })

  it('hoists media-level x-* vendor extensions onto inline schema', () => {
    expect(
      bodyInfo(
        op({
          content: {
            'application/json': {
              'x-minProperties-message': 'need at least one key',
              schema: { type: 'object' },
            },
          } as unknown as RequestBody['content'],
        } satisfies RequestBody),
      ),
    ).toStrictEqual({
      inline: {
        'x-minProperties-message': 'need at least one key',
        type: 'object',
      },
    })
  })

  it('schema-level x-* overrides body / media level when both set', () => {
    expect(
      bodyInfo(
        op({
          'x-required-message': 'from body',
          content: {
            'application/json': {
              'x-required-message': 'from media',
              schema: { type: 'object', 'x-required-message': 'from schema' },
            },
          } as unknown as RequestBody['content'],
        } satisfies RequestBody),
      ),
    ).toStrictEqual({
      inline: { type: 'object', 'x-required-message': 'from schema' },
    })
  })

  it('ignores body-level x-* when the body resolves to a ref', () => {
    expect(
      bodyInfo(
        op({
          'x-required-message': 'ignored',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } },
        } satisfies RequestBody),
      ),
    ).toStrictEqual({ ref: 'Pet' })
  })

  it('returns multipart/form-data ctx for inline body schema (without mutating it)', () => {
    // Elysia requires `t.Form({...})` instead of `t.Object({...})` for
    // multipart bodies (FormData→Object coerce). The downstream emitter
    // dispatches on `context.mediaType` returned alongside the schema —
    // the schema itself is left untouched so it remains a faithful
    // OpenAPI value.
    expect(
      bodyInfo(
        op({
          content: {
            'multipart/form-data': {
              schema: {
                type: 'object',
                required: ['file'],
                properties: { file: { type: 'string', format: 'binary' } },
              },
            },
          },
        } satisfies RequestBody),
      ),
    ).toStrictEqual({
      inline: {
        type: 'object',
        required: ['file'],
        properties: { file: { type: 'string', format: 'binary' } },
      },
      context: { mediaType: 'multipart/form-data' },
    })
  })

  // A component is written for typed values. A form body that is one takes a copy of the
  // component's schema, inlined and read from text; a JSON body keeps the reference.
  it('takes a copy of the component schema a form body references, when the components are given', () => {
    const components = {
      schemas: {
        Item: {
          type: 'object' as const,
          required: ['name'],
          properties: { name: { type: 'string' as const }, stocked: { type: 'boolean' as const } },
        },
      },
    }
    expect(
      bodyInfo(
        op({
          content: {
            'application/x-www-form-urlencoded': { schema: { $ref: '#/components/schemas/Item' } },
          },
        } satisfies RequestBody),
        components,
      ),
    ).toStrictEqual({
      inline: components.schemas.Item,
      context: { mediaType: 'application/x-www-form-urlencoded' },
    })
    expect(
      bodyInfo(
        op({
          content: { 'application/json': { schema: { $ref: '#/components/schemas/Item' } } },
        } satisfies RequestBody),
        components,
      ),
    ).toStrictEqual({ ref: 'Item' })
  })

  it('keeps the reference of a form body whose component is not among the components given', () => {
    expect(
      bodyInfo(
        op({
          content: {
            'multipart/form-data': { schema: { $ref: '#/components/schemas/Upload' } },
          },
        } satisfies RequestBody),
        { schemas: {} },
      ),
    ).toStrictEqual({ ref: 'Upload' })
  })

  it('returns application/x-www-form-urlencoded ctx for an inline form body schema', () => {
    // A urlencoded body reaches Elysia as an object of strings, like a query: the emitter reads
    // the media type off `context` and picks the factories that read text.
    expect(
      bodyInfo(
        op({
          content: {
            'application/x-www-form-urlencoded': {
              schema: { type: 'object', properties: { age: { type: 'integer' } } },
            },
          },
        } satisfies RequestBody),
      ),
    ).toStrictEqual({
      inline: { type: 'object', properties: { age: { type: 'integer' } } },
      context: { mediaType: 'application/x-www-form-urlencoded' },
    })
  })

  it('prefers multipart/form-data over application/x-www-form-urlencoded', () => {
    expect(
      bodyInfo(
        op({
          content: {
            'application/x-www-form-urlencoded': {
              schema: { type: 'object', properties: { age: { type: 'integer' } } },
            },
            'multipart/form-data': {
              schema: { type: 'object', properties: { file: { type: 'string' } } },
            },
          },
        } satisfies RequestBody),
      ),
    ).toStrictEqual({
      inline: { type: 'object', properties: { file: { type: 'string' } } },
      context: { mediaType: 'multipart/form-data' },
    })
  })

  it('returns application/octet-stream ctx for inline raw-bytes body schema', () => {
    expect(
      bodyInfo(
        op({
          content: {
            'application/octet-stream': {
              schema: { type: 'string', format: 'binary' },
            },
          },
        } satisfies RequestBody),
      ),
    ).toStrictEqual({
      inline: { type: 'string', format: 'binary' },
      context: { mediaType: 'application/octet-stream' },
    })
  })

  it('JSON body inline schema has NO ctx (default object emitter path)', () => {
    // `application/json` does not need a hint: `t.Object` / `t.String`
    // is already the correct default. JSON returns no ctx so the model
    // emission stays plain.
    expect(
      bodyInfo(
        op({
          content: {
            'application/json': {
              schema: { type: 'object', properties: { id: { type: 'integer' } } },
            },
          },
        } satisfies RequestBody),
      ),
    ).toStrictEqual({
      inline: { type: 'object', properties: { id: { type: 'integer' } } },
    })
  })

  it('prefers application/json over multipart when both are present', () => {
    // JSON has priority over multipart in `bodyInfo`'s media-type selector,
    // matching the OpenAPI client convention of routing JSON first when
    // the server offers both.
    expect(
      bodyInfo(
        op({
          content: {
            'application/json': {
              schema: { type: 'object', properties: { id: { type: 'integer' } } },
            },
            'multipart/form-data': {
              schema: { type: 'object', properties: { file: { type: 'string' } } },
            },
          },
        } satisfies RequestBody),
      ),
    ).toStrictEqual({
      inline: { type: 'object', properties: { id: { type: 'integer' } } },
    })
  })

  it('falls back to multipart/form-data when application/json is absent', () => {
    expect(
      bodyInfo(
        op({
          content: {
            'multipart/form-data': {
              schema: { type: 'object', properties: { file: { type: 'string' } } },
            },
          },
        } satisfies RequestBody),
      ),
    ).toStrictEqual({
      inline: {
        type: 'object',
        properties: { file: { type: 'string' } },
      },
      context: { mediaType: 'multipart/form-data' },
    })
  })
})

describe('makeParamsSchema', () => {
  it('returns undefined when no parameter matches the location', () => {
    expect(makeParamsSchema([], 'query')).toBeUndefined()
  })

  it('returns undefined when only refs are passed', () => {
    expect(makeParamsSchema([{ $ref: '#/components/parameters/X' }], 'query')).toBeUndefined()
  })

  it('builds a composite object from parameters of one location (query → parameterLocation ctx)', () => {
    const param: Parameter = {
      name: 'page',
      in: 'query',
      schema: { type: 'integer' },
    }
    expect(makeParamsSchema([param], 'query')).toStrictEqual({
      schema: {
        type: 'object',
        properties: { page: { type: 'integer' } },
      },
      context: { parameterLocation: 'query' },
    })
  })

  it('adds required[] entries when parameters are marked required', () => {
    const param: Parameter = {
      name: 'page',
      in: 'query',
      required: true,
      schema: { type: 'integer' },
    }
    expect(makeParamsSchema([param], 'query')).toStrictEqual({
      schema: {
        type: 'object',
        properties: { page: { type: 'integer' } },
        required: ['page'],
      },
      context: { parameterLocation: 'query' },
    })
  })

  it('hoists inner-schema x-* extensions onto the parent t.Object', () => {
    const param: Parameter = {
      name: 'flag',
      in: 'query',
      required: true,
      schema: { type: 'string', 'x-required-message': 'flag is required' },
    }
    expect(makeParamsSchema([param], 'query')).toStrictEqual({
      schema: {
        type: 'object',
        properties: { flag: { type: 'string', 'x-required-message': 'flag is required' } },
        required: ['flag'],
        'x-required-message': 'flag is required',
      },
      context: { parameterLocation: 'query' },
    })
  })

  it('hoists parameter-level x-* extensions onto the parent t.Object', () => {
    const param: Parameter = {
      name: 'flag',
      in: 'query',
      required: true,
      schema: { type: 'string' },
      'x-required-message': 'flag is required',
    }
    expect(makeParamsSchema([param], 'query')).toStrictEqual({
      schema: {
        type: 'object',
        properties: { flag: { type: 'string' } },
        required: ['flag'],
        'x-required-message': 'flag is required',
      },
      context: { parameterLocation: 'query' },
    })
  })

  it('first-non-undefined-wins across multiple parameters with same key', () => {
    const a: Parameter = {
      name: 'a',
      in: 'query',
      required: true,
      schema: { type: 'string', 'x-required-message': 'first' },
    }
    const b: Parameter = {
      name: 'b',
      in: 'query',
      required: true,
      schema: { type: 'string', 'x-required-message': 'second' },
    }
    expect(makeParamsSchema([a, b], 'query')).toStrictEqual({
      schema: {
        type: 'object',
        properties: {
          a: { type: 'string', 'x-required-message': 'first' },
          b: { type: 'string', 'x-required-message': 'second' },
        },
        required: ['a', 'b'],
        'x-required-message': 'first',
      },
      context: { parameterLocation: 'query' },
    })
  })

  it('parameter-level x-* takes precedence over inner-schema x-*', () => {
    const param: Parameter = {
      name: 'flag',
      in: 'query',
      schema: { type: 'string', 'x-required-message': 'inner' },
      'x-required-message': 'outer',
    }
    expect(makeParamsSchema([param], 'query')).toStrictEqual({
      schema: {
        type: 'object',
        properties: { flag: { type: 'string', 'x-required-message': 'inner' } },
        'x-required-message': 'outer',
      },
      context: { parameterLocation: 'query' },
    })
  })

  it('filters out parameters from other locations', () => {
    const inQuery: Parameter = { name: 'a', in: 'query', schema: { type: 'string' } }
    const inHeader: Parameter = { name: 'b', in: 'header', schema: { type: 'string' } }
    expect(makeParamsSchema([inQuery, inHeader], 'query')).toStrictEqual({
      schema: {
        type: 'object',
        properties: { a: { type: 'string' } },
      },
      context: { parameterLocation: 'query' },
    })
  })

  it('keeps object-typed in:query parameter schema untouched and exposes parameterLocation ctx', () => {
    // The schema returned is the faithful OpenAPI shape. Downstream the
    // typebox emitter consumes `ctx.parameterLocation === 'query'` and
    // promotes every `type:object` property to t.ObjectString — without
    // mutating the schema with an internal vendor extension.
    const param: Parameter = {
      name: 'filter',
      in: 'query',
      schema: {
        type: 'object',
        properties: { kind: { type: 'string' } },
      },
    }
    expect(makeParamsSchema([param], 'query')).toStrictEqual({
      schema: {
        type: 'object',
        properties: {
          filter: {
            type: 'object',
            properties: { kind: { type: 'string' } },
          },
        },
      },
      context: { parameterLocation: 'query' },
    })
  })

  it('names the location of a path and a header container, so their values are read as text', () => {
    const inPath: Parameter = {
      name: 'filter',
      in: 'path',
      schema: { type: 'object', properties: { kind: { type: 'string' } } },
    }
    expect(makeParamsSchema([inPath], 'path')).toStrictEqual({
      schema: {
        type: 'object',
        properties: {
          filter: { type: 'object', properties: { kind: { type: 'string' } } },
        },
      },
      context: { parameterLocation: 'path' },
    })
    const inHeader: Parameter = { name: 'a', in: 'header', schema: { type: 'string' } }
    expect(makeParamsSchema([inHeader], 'header')).toStrictEqual({
      schema: {
        type: 'object',
        properties: { a: { type: 'string' } },
      },
      context: { parameterLocation: 'header' },
    })
  })

  it('marks the cookie container with elysiaKind: cookie ctx', () => {
    // The synthesized `*Cookie` schema becomes `t.Cookie({...})` so Eden
    // Treaty types it as a typed cookie. No `secrets` option is set.
    const param: Parameter = {
      name: 'session',
      in: 'cookie',
      schema: { type: 'string' },
    }
    expect(makeParamsSchema([param], 'cookie')).toStrictEqual({
      schema: {
        type: 'object',
        properties: { session: { type: 'string' } },
      },
      context: { parameterLocation: 'cookie', elysiaKind: 'cookie' },
    })
  })

  // A parameter may declare its schema under `content` instead of `schema`: one document of that
  // media type. The document's schema is the parameter's, and a JSON one is named so the emitter
  // reads it as a single JSON value.
  it('takes the schema of a parameter declared with content, and names a JSON one', () => {
    const filter: Parameter = {
      name: 'filter',
      in: 'query',
      content: {
        'application/json': {
          schema: { type: 'object', properties: { tag: { type: 'string' } } },
        },
      },
    }
    const ids: Parameter = {
      name: 'ids',
      in: 'query',
      content: { 'application/json': { schema: { type: 'array', items: { type: 'integer' } } } },
    }
    const plain: Parameter = {
      name: 'note',
      in: 'query',
      content: { 'text/plain': { schema: { type: 'string' } } },
    }
    const page: Parameter = { name: 'page', in: 'query', schema: { type: 'integer' } }
    expect(makeParamsSchema([filter, ids, plain, page], 'query')).toStrictEqual({
      schema: {
        type: 'object',
        properties: {
          filter: { type: 'object', properties: { tag: { type: 'string' } } },
          ids: { type: 'array', items: { type: 'integer' } },
          note: { type: 'string' },
          page: { type: 'integer' },
        },
      },
      context: { parameterLocation: 'query', jsonProperties: ['filter', 'ids'] },
    })
  })

  it('names the arrays a query delimits with pipes or spaces', () => {
    const pipes: Parameter = {
      name: 'pipes',
      in: 'query',
      style: 'pipeDelimited',
      schema: { type: 'array', items: { type: 'integer' } },
    }
    const spaces: Parameter = {
      name: 'spaces',
      in: 'query',
      style: 'spaceDelimited',
      schema: { type: 'array', items: { type: 'integer' } },
    }
    // A style on a scalar has nothing to split.
    const scalar: Parameter = {
      name: 'one',
      in: 'query',
      style: 'pipeDelimited',
      schema: { type: 'integer' },
    }
    expect(makeParamsSchema([pipes, spaces, scalar], 'query')?.context).toStrictEqual({
      parameterLocation: 'query',
      delimitedProperties: { pipes: '|', spaces: ' ' },
    })
  })

  it('copies a scalar component a parameter references, so it is read from text', () => {
    const level: Parameter = {
      name: 'level',
      in: 'query',
      schema: { $ref: '#/components/schemas/Level' },
    }
    const filter: Parameter = {
      name: 'filter',
      in: 'query',
      schema: { $ref: '#/components/schemas/Filter' },
    }
    expect(
      makeParamsSchema([level, filter], 'query', {
        schemas: {
          Level: { type: 'integer', enum: [1, 2] },
          Filter: { type: 'object', properties: { tag: { type: 'string' } } },
        },
      })?.schema.properties,
    ).toStrictEqual({
      level: { type: 'integer', enum: [1, 2] },
      filter: { $ref: '#/components/schemas/Filter' },
    })
  })

  it('leaves out a parameter that declares neither schema nor content', () => {
    const bare: Parameter = { name: 'x', in: 'query' }
    expect(makeParamsSchema([bare], 'query')).toBeUndefined()
  })

  it('keys a header by its lower-case name, which is how Elysia hands it over', () => {
    // The container's ctx names the location; this test is about the keys.

    // A header name is case-insensitive on the wire; a schema keyed `X-Request-Id` would never
    // see the `x-request-id` Elysia reads, and a required one would always be missing.
    const id: Parameter = {
      name: 'X-Request-Id',
      in: 'header',
      required: true,
      schema: { type: 'string', format: 'uuid' },
    }
    const limit: Parameter = { name: 'X-Rate-Limit', in: 'header', schema: { type: 'integer' } }
    expect(makeParamsSchema([id, limit], 'header')).toStrictEqual({
      schema: {
        type: 'object',
        properties: {
          'x-request-id': { type: 'string', format: 'uuid' },
          'x-rate-limit': { type: 'integer' },
        },
        required: ['x-request-id'],
      },
      context: { parameterLocation: 'header' },
    })
  })

  it('leaves the case of a query, path or cookie name alone', () => {
    const param: Parameter = { name: 'Int_Opt', in: 'query', schema: { type: 'string' } }
    expect(makeParamsSchema([param], 'query')?.schema.properties).toStrictEqual({
      Int_Opt: { type: 'string' },
    })
  })
})

describe('placesOf', () => {
  const [one, other]: readonly Schema[] = [{ type: 'integer' }, { type: 'string' }]
  const first = [one ?? {}, other ?? {}]
  const none: Schema = { enum: [] }

  // The tools that write a tuple often say no more than what its elements are.
  it.each<Schema>([
    { prefixItems: first },
    { items: first },
    { prefixItems: first, minItems: 2 },
    { prefixItems: first, minItems: 2, maxItems: 2 },
    { prefixItems: first, minItems: 2, items: none },
    { prefixItems: first, minItems: 2, unevaluatedItems: false },
  ])('reads %j as a tuple', (schema) => {
    expect(placesOf(schema)).toMatchObject({ first, least: 2, isTuple: true })
  })

  it.each<[Schema, object]>([
    [
      { prefixItems: first, items: one },
      { rest: one, least: 0, most: undefined },
    ],
    [
      { prefixItems: first, items: {} },
      { rest: {}, least: 0, most: undefined },
    ],
    [
      { prefixItems: first, items: none },
      { rest: undefined, least: 0, most: 2 },
    ],
    [
      { prefixItems: first, minItems: 1 },
      { rest: {}, least: 1, most: undefined },
    ],
    [
      { prefixItems: first, maxItems: 1 },
      { rest: undefined, least: 0, most: 1 },
    ],
    [
      { prefixItems: first, minItems: 1, unevaluatedItems: false },
      { rest: undefined, least: 1, most: 2 },
    ],
    [
      { items: first, minItems: 1, additionalItems: false } as Schema,
      { rest: undefined, least: 1, most: 2 },
    ],
    [
      { prefixItems: first, minItems: 1, unevaluatedItems: one },
      { rest: one, least: 1, most: undefined },
    ],
    [
      { prefixItems: first, minItems: 2, maxItems: 5 },
      { rest: {}, least: 2, most: 5 },
    ],
    [
      { prefixItems: first, minItems: 2, maxItems: 2, uniqueItems: true },
      { rest: undefined, least: 2, most: 2 },
    ],
  ])('reads %j by the places of its elements', (schema, places) => {
    expect(placesOf(schema)).toStrictEqual({ first, ...places, isTuple: false } as never)
  })

  it('is undefined for a list whose elements have one schema', () => {
    expect(placesOf({ type: 'array' })).toBeUndefined()
    expect(placesOf({ type: 'array', items: one })).toBeUndefined()
    expect(placesOf({ type: 'array', prefixItems: [], items: one })).toBeUndefined()
  })
})

describe('isOptionalBody', () => {
  const sent = (schema: Schema, required?: boolean, mediaType = 'application/json') => ({
    ...(required === undefined ? {} : { required }),
    content: { [mediaType]: { schema } },
  })
  const title = { type: 'string' } as const
  const size = { type: 'integer', default: 10 } as const
  const item: Schema = { type: 'object', required: ['title'], properties: { title } }

  it('is for a body whose flag is false, not for one without the flag', () => {
    expect(isOptionalBody(undefined)).toBe(false)
    expect(isOptionalBody({ $ref: '#/components/requestBodies/Create' })).toBe(false)
    expect(isOptionalBody(sent(item, true))).toBe(false)
    expect(isOptionalBody(sent(item))).toBe(false)
    expect(isOptionalBody(sent(item, false))).toBe(true)
    expect(isOptionalBody(sent(title, false, 'text/plain'))).toBe(true)
  })

  it('is not for an object that Elysia makes of its defaults', () => {
    const schemas: { readonly [name: string]: Schema } = {
      Page: { type: 'object', required: ['size'], properties: { size, title } },
      Size: size,
      Title: title,
    }
    const of = (schema: Schema, mediaType?: string) =>
      isOptionalBody(sent(schema, false, mediaType), { schemas })
    const page = (property: Schema): Schema => ({ type: 'object', properties: { size: property } })
    const Size: Schema = { $ref: '#/components/schemas/Size' }
    expect(of({ $ref: '#/components/schemas/Page' })).toBe(false)
    const none: Schema = { type: 'string', nullable: true, default: null }
    const either: Schema = { anyOf: [title, { type: 'null' }], default: null }
    for (const property of [
      size,
      Size,
      { allOf: [Size] },
      { anyOf: [title, Size] },
      none,
      either,
    ]) {
      expect(of(page(property))).toBe(false)
    }
    expect(of({ allOf: [{ $ref: '#/components/schemas/Page' }], description: 'x' })).toBe(false)
    // Elysia refuses a body with a default that does not fit.
    const latest: Schema = { type: 'string', enum: ['true', 'false'], default: true }
    const Sizes: Schema = { $ref: '#/components/schemas/Title', default: 1 }
    for (const property of [
      latest,
      Sizes,
      { type: 'boolean', default: 'true' },
      { ...title, default: null },
    ]) {
      expect(of({ type: 'object', properties: { size, property: property as Schema } })).toBe(true)
    }
    expect(of(page(title))).toBe(true)
    expect(of({ ...page(size), required: ['size', 'title'] })).toBe(true)
    // Elysia fills in none where it has a choice.
    expect(of({ ...page(size), nullable: true })).toBe(true)
    expect(of({ $ref: '#/components/schemas/Page', nullable: true })).toBe(true)
    expect(of({ ...page(size), type: ['object', 'array'] })).toBe(true)
    expect(of({ anyOf: [page(size), title] })).toBe(true)
    expect(of(page(size), 'multipart/form-data')).toBe(true)
  })
})

describe('responseInfo', () => {
  it('returns { void } when the response has no content', () => {
    expect(responseInfo({ description: 'no body' })).toStrictEqual({ void: true })
  })

  it('returns { inline } for content that is not checked, which is not void', () => {
    const content = { 'application/xml': { schema: { type: 'string' } } } as const
    expect(responseInfo({ description: 'xml', content })).toStrictEqual({ inline: {} })
  })

  it('returns { inline } for a vendor +json response', () => {
    expect(
      responseInfo({
        description: 'vendor',
        content: { 'application/vnd.example+json': { schema: { type: 'string' } } },
      }),
    ).toStrictEqual({ inline: { type: 'string' } })
  })

  it('returns { ref } for a $ref schema', () => {
    expect(
      responseInfo({
        description: 'r',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } },
      }),
    ).toStrictEqual({ ref: 'Pet' })
  })

  it('returns { inline } for a nullable $ref, so the response also accepts null', () => {
    const schema = { $ref: '#/components/schemas/Pet', nullable: true } as const
    expect(
      responseInfo({ description: 'r', content: { 'application/json': { schema } } }),
    ).toStrictEqual({ inline: schema })
  })

  it('returns { inline } for an inline schema', () => {
    expect(
      responseInfo({
        description: 'r',
        content: { 'application/json': { schema: { type: 'integer' } } },
      }),
    ).toStrictEqual({ inline: { type: 'integer' } })
  })
})

describe('collectSchemaRefs', () => {
  it('returns empty set for primitives', () => {
    expect([...collectSchemaRefs({ type: 'string' })]).toStrictEqual([])
  })

  it('extracts top-level $ref', () => {
    expect([...collectSchemaRefs({ $ref: '#/components/schemas/Pet' })]).toStrictEqual(['Pet'])
  })

  it('walks into properties', () => {
    expect([
      ...collectSchemaRefs({
        type: 'object',
        properties: { owner: { $ref: '#/components/schemas/User' } },
      }),
    ]).toStrictEqual(['User'])
  })

  it('walks into array items', () => {
    expect([
      ...collectSchemaRefs({
        type: 'array',
        items: { $ref: '#/components/schemas/Pet' },
      }),
    ]).toStrictEqual(['Pet'])
  })

  it('walks into oneOf/anyOf/allOf', () => {
    expect(
      [
        ...collectSchemaRefs({
          oneOf: [{ $ref: '#/components/schemas/A' }, { $ref: '#/components/schemas/B' }],
        }),
      ].toSorted(),
    ).toStrictEqual(['A', 'B'])
  })

  it('ignores non-component refs', () => {
    expect([...collectSchemaRefs({ $ref: '#/components/parameters/X' })]).toStrictEqual([])
  })

  it('walks into allOf sub-schemas', () => {
    expect(
      [
        ...collectSchemaRefs({
          allOf: [{ $ref: '#/components/schemas/A' }, { $ref: '#/components/schemas/B' }],
        }),
      ].toSorted(),
    ).toStrictEqual(['A', 'B'])
  })

  it('walks into anyOf sub-schemas', () => {
    expect(
      [
        ...collectSchemaRefs({
          anyOf: [{ $ref: '#/components/schemas/A' }, { $ref: '#/components/schemas/B' }],
        }),
      ].toSorted(),
    ).toStrictEqual(['A', 'B'])
  })

  it('walks into not sub-schema', () => {
    expect([
      ...collectSchemaRefs({ not: { $ref: '#/components/schemas/Forbidden' } }),
    ]).toStrictEqual(['Forbidden'])
  })

  it('walks into prefixItems sub-schemas', () => {
    expect(
      [
        ...collectSchemaRefs({
          type: 'array',
          prefixItems: [{ $ref: '#/components/schemas/A' }, { $ref: '#/components/schemas/B' }],
        }),
      ].toSorted(),
    ).toStrictEqual(['A', 'B'])
  })

  it('walks into items when items is an array (tuple form)', () => {
    expect(
      [
        ...collectSchemaRefs({
          type: 'array',
          items: [{ $ref: '#/components/schemas/A' }, { $ref: '#/components/schemas/B' }],
        }),
      ].toSorted(),
    ).toStrictEqual(['A', 'B'])
  })

  it('walks into additionalProperties when it is an object schema', () => {
    expect([
      ...collectSchemaRefs({
        type: 'object',
        additionalProperties: { $ref: '#/components/schemas/Extra' },
      }),
    ]).toStrictEqual(['Extra'])
  })

  it('walks patternProperties / propertyNames / dependentSchemas / contains (JSON Schema 2020-12)', () => {
    expect(
      [
        ...collectSchemaRefs({
          type: 'object',
          patternProperties: {
            '^x-': { $ref: '#/components/schemas/A' },
          },
          propertyNames: { $ref: '#/components/schemas/B' },
          dependentSchemas: {
            k: { $ref: '#/components/schemas/C' },
          },
          contains: { $ref: '#/components/schemas/D' },
        }),
      ].toSorted(),
    ).toStrictEqual(['A', 'B', 'C', 'D'])
  })
})

describe('topoSortSchemas', () => {
  it('orders dependencies before dependents', () => {
    const result = topoSortSchemas([
      {
        name: 'Pets',
        schema: { type: 'array', items: { $ref: '#/components/schemas/Pet' } },
      },
      { name: 'Pet', schema: { type: 'object', properties: { id: { type: 'integer' } } } },
    ])
    expect(result.map((r) => r.name)).toStrictEqual(['Pet', 'Pets'])
  })

  it('handles independent schemas in input order', () => {
    const result = topoSortSchemas([
      { name: 'A', schema: { type: 'string' } },
      { name: 'B', schema: { type: 'number' } },
    ])
    expect(result.map((r) => r.name)).toStrictEqual(['A', 'B'])
  })

  it('breaks self-referential cycles without infinite recursion', () => {
    const result = topoSortSchemas([
      {
        name: 'Node',
        schema: {
          type: 'object',
          properties: { next: { $ref: '#/components/schemas/Node' } },
        },
      },
    ])
    expect(result.map((r) => r.name)).toStrictEqual(['Node'])
  })
})

describe('stringifyRefs — primitives', () => {
  it('returns "null" for null', () => {
    expect(stringifyRefs(null)).toBe('null')
  })

  it('returns "undefined" for undefined', () => {
    expect(stringifyRefs(undefined)).toBe('undefined')
  })

  it('quotes strings via JSON.stringify', () => {
    expect(stringifyRefs('hello')).toBe('"hello"')
  })

  it('escapes special characters in strings', () => {
    expect(stringifyRefs('a"b\\c')).toBe('"a\\"b\\\\c"')
  })

  it('emits numbers verbatim', () => {
    expect(stringifyRefs(42)).toBe('42')
    expect(stringifyRefs(3.14)).toBe('3.14')
    expect(stringifyRefs(0)).toBe('0')
    expect(stringifyRefs(-1)).toBe('-1')
  })

  it('emits booleans verbatim', () => {
    expect(stringifyRefs(true)).toBe('true')
    expect(stringifyRefs(false)).toBe('false')
  })
})

describe('stringifyRefs — arrays', () => {
  it('renders empty arrays as []', () => {
    expect(stringifyRefs([])).toBe('[]')
  })

  it('renders primitive arrays without spaces', () => {
    expect(stringifyRefs([1, 'two', true, null])).toBe('[1,"two",true,null]')
  })

  it('rewrites $ref objects nested in arrays to bare identifiers', () => {
    expect(stringifyRefs([{ $ref: '#/components/schemas/Pet' }, { type: 'string' }])).toBe(
      '[PetSchema,{"type":"string"}]',
    )
  })
})

describe('stringifyRefs — plain objects', () => {
  it('renders empty objects as {}', () => {
    expect(stringifyRefs({})).toBe('{}')
  })

  it('quotes keys and recurses into values', () => {
    expect(stringifyRefs({ a: 1, b: 'x' })).toBe('{"a":1,"b":"x"}')
  })

  it('leaves out keys whose value is undefined, as JSON.stringify does', () => {
    expect(stringifyRefs({ type: 'http', description: undefined, nested: { a: undefined } })).toBe(
      '{"type":"http","nested":{}}',
    )
  })

  it('preserves objects whose only property happens to be named $ref but is not a string', () => {
    expect(stringifyRefs({ $ref: 42 })).toBe('{"$ref":42}')
  })

  it('preserves $ref values that do not match the components pattern', () => {
    expect(stringifyRefs({ $ref: '#/definitions/Pet' })).toBe('{"$ref":"#/definitions/Pet"}')
  })

  it('preserves $ref values for unknown component kinds', () => {
    expect(stringifyRefs({ $ref: '#/components/unknown/Pet' })).toBe(
      '{"$ref":"#/components/unknown/Pet"}',
    )
  })
})

describe('stringifyRefs — $ref rewriting per kind', () => {
  it('rewrites schemas refs to <Name>Schema', () => {
    expect(stringifyRefs({ $ref: '#/components/schemas/Pet' })).toBe('PetSchema')
  })

  it('rewrites parameters refs to <Name>ParamsSchema', () => {
    expect(stringifyRefs({ $ref: '#/components/parameters/PetId' })).toBe('PetIdParamsSchema')
  })

  it('rewrites headers refs to <Name>HeaderSchema', () => {
    expect(stringifyRefs({ $ref: '#/components/headers/RateLimit' })).toBe('RateLimitHeaderSchema')
  })

  it('rewrites securitySchemes refs to <Name>SecurityScheme', () => {
    expect(stringifyRefs({ $ref: '#/components/securitySchemes/bearerAuth' })).toBe(
      'BearerAuthSecurityScheme',
    )
  })

  it('rewrites requestBodies refs to <Name>RequestBodySchema', () => {
    expect(stringifyRefs({ $ref: '#/components/requestBodies/PetBody' })).toBe(
      'PetBodyRequestBodySchema',
    )
  })

  it('rewrites responses refs to <Name>ResponseSchema', () => {
    expect(stringifyRefs({ $ref: '#/components/responses/PetList' })).toBe('PetListResponseSchema')
  })

  it('rewrites examples refs to <Name>Example', () => {
    expect(stringifyRefs({ $ref: '#/components/examples/PetSample' })).toBe('PetSampleExample')
  })

  it('rewrites links refs to <Name>Link', () => {
    expect(stringifyRefs({ $ref: '#/components/links/GetPetById' })).toBe('GetPetByIdLink')
  })

  it('rewrites callbacks refs to <Name>Callback', () => {
    expect(stringifyRefs({ $ref: '#/components/callbacks/onPetUpdate' })).toBe(
      'OnPetUpdateCallback',
    )
  })

  it('rewrites pathItems refs to <Name>PathItem', () => {
    expect(stringifyRefs({ $ref: '#/components/pathItems/SharedPet' })).toBe('SharedPetPathItem')
  })

  it('rewrites mediaTypes refs to <Name>MediaTypeSchema', () => {
    expect(stringifyRefs({ $ref: '#/components/mediaTypes/PetJson' })).toBe(
      'PetJsonMediaTypeSchema',
    )
  })
})

describe('stringifyRefs — name handling', () => {
  it('PascalCases lower_snake names', () => {
    expect(stringifyRefs({ $ref: '#/components/schemas/pet_owner' })).toBe('PetOwnerSchema')
  })

  it('PascalCases kebab-cased names', () => {
    expect(stringifyRefs({ $ref: '#/components/schemas/pet-owner' })).toBe('PetOwnerSchema')
  })

  it('preserves PascalCase names', () => {
    expect(stringifyRefs({ $ref: '#/components/schemas/PetOwner' })).toBe('PetOwnerSchema')
  })
})

describe('stringifyRefs — nesting', () => {
  it('rewrites $ref nested inside object properties', () => {
    expect(
      stringifyRefs({
        operationId: 'getPet',
        responses: {
          '200': {
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/Pet' } },
            },
          },
        },
      }),
    ).toBe(
      '{"operationId":"getPet","responses":{"200":{"content":{"application/json":{"schema":PetSchema}}}}}',
    )
  })

  it('rewrites multiple $refs across mixed kinds in the same value', () => {
    expect(
      stringifyRefs({
        body: { $ref: '#/components/requestBodies/PetBody' },
        responses: {
          '200': { $ref: '#/components/responses/PetList' },
          '404': { $ref: '#/components/responses/NotFound' },
        },
        parameters: [{ $ref: '#/components/parameters/PetId' }],
      }),
    ).toBe(
      '{"body":PetBodyRequestBodySchema,"responses":{"200":PetListResponseSchema,"404":NotFoundResponseSchema},"parameters":[PetIdParamsSchema]}',
    )
  })

  it('collapses to a bare identifier even when sibling fields exist alongside $ref', () => {
    expect(stringifyRefs({ $ref: '#/components/schemas/Pet', summary: 'override' })).toBe(
      'PetSchema',
    )
  })
})

describe('stringifyRefs — output is valid JS expression syntax', () => {
  it('does not insert whitespace between members (compact form)', () => {
    expect(stringifyRefs({ a: 1, b: [2, 3], c: { d: 'x' } })).toBe(
      '{"a":1,"b":[2,3],"c":{"d":"x"}}',
    )
  })
})

describe('sccSchemas', () => {
  it('groups mutually recursive 2-node cycle into a single SCC of size 2', () => {
    const groups = sccSchemas([
      {
        name: 'A',
        schema: { type: 'object', properties: { b: { $ref: '#/components/schemas/B' } } },
      },
      {
        name: 'B',
        schema: { type: 'object', properties: { a: { $ref: '#/components/schemas/A' } } },
      },
    ])
    expect(groups.length).toBe(1)
    expect(groups[0]?.length).toBe(2)
    const names = new Set(groups[0]?.map((m) => m.name))
    expect(names).toStrictEqual(new Set(['A', 'B']))
  })

  it('returns independent SCCs in reverse topological order (dependency before dependent)', () => {
    const groups = sccSchemas([
      { name: 'A', schema: { type: 'object', properties: { id: { type: 'string' } } } },
      {
        name: 'B',
        schema: { type: 'object', properties: { a: { $ref: '#/components/schemas/A' } } },
      },
    ])
    expect(groups.map((g) => g.map((m) => m.name))).toStrictEqual([['A'], ['B']])
  })

  it('handles a 3-node cycle (A→B→C→A) as a single SCC of size 3', () => {
    const groups = sccSchemas([
      {
        name: 'A',
        schema: { type: 'object', properties: { b: { $ref: '#/components/schemas/B' } } },
      },
      {
        name: 'B',
        schema: { type: 'object', properties: { c: { $ref: '#/components/schemas/C' } } },
      },
      {
        name: 'C',
        schema: { type: 'object', properties: { a: { $ref: '#/components/schemas/A' } } },
      },
    ])
    expect(groups.length).toBe(1)
    expect(new Set(groups[0]?.map((m) => m.name))).toStrictEqual(new Set(['A', 'B', 'C']))
  })

  it('filters out $refs to schemas not in the input set', () => {
    const groups = sccSchemas([
      {
        name: 'A',
        schema: { type: 'object', properties: { ext: { $ref: '#/components/schemas/External' } } },
      },
    ])
    expect(groups).toStrictEqual([
      [
        {
          name: 'A',
          schema: {
            type: 'object',
            properties: { ext: { $ref: '#/components/schemas/External' } },
          },
        },
      ],
    ])
  })
})

describe('moduleComponentRefs', () => {
  it('collects direct route.bodyRef into the closure', () => {
    const closure = moduleComponentRefs([{ bodyRef: 'Pet', responses: [] }], [], new Set(['Pet']), {
      Pet: { type: 'object', properties: { id: { type: 'integer' } } },
    })
    expect(closure).toStrictEqual(new Set(['Pet']))
  })

  it("collects response.kind='ref' name into the closure", () => {
    const closure = moduleComponentRefs(
      [{ responses: [{ schema: { kind: 'ref', name: 'Error' } }] }],
      [],
      new Set(['Error']),
      { Error: { type: 'object', properties: { msg: { type: 'string' } } } },
    )
    expect(closure).toStrictEqual(new Set(['Error']))
  })

  it('collects $refs found inside inline schemas', () => {
    const closure = moduleComponentRefs(
      [],
      [
        {
          name: 'CreatePetBody',
          schema: {
            type: 'object',
            properties: { x: { $ref: '#/components/schemas/X' } },
          },
        },
      ],
      new Set(['X']),
      { X: { type: 'object' } },
    )
    expect(closure).toStrictEqual(new Set(['X']))
  })

  it('expands transitively (Pet -> Tag -> Category)', () => {
    const closure = moduleComponentRefs(
      [{ bodyRef: 'Pet', responses: [] }],
      [],
      new Set(['Pet', 'Tag', 'Category']),
      {
        Pet: {
          type: 'object',
          properties: { tag: { $ref: '#/components/schemas/Tag' } },
        },
        Tag: {
          type: 'object',
          properties: { category: { $ref: '#/components/schemas/Category' } },
        },
        Category: {
          type: 'object',
          properties: { name: { type: 'string' } },
        },
      },
    )
    expect(closure).toStrictEqual(new Set(['Pet', 'Tag', 'Category']))
  })

  it('filters out refs not present in componentNames', () => {
    const closure = moduleComponentRefs(
      [],
      [
        {
          name: 'Inline',
          schema: {
            type: 'object',
            properties: {
              x: { $ref: '#/components/schemas/X' },
              ext: { $ref: '#/components/schemas/External' },
            },
          },
        },
      ],
      new Set(['X']),
      { X: { type: 'object' } },
    )
    expect(closure).toStrictEqual(new Set(['X']))
  })

  it("ignores response.kind='void' entries", () => {
    const closure = moduleComponentRefs(
      [
        {
          responses: [{ schema: { kind: 'void' } }, { schema: { kind: 'ref', name: 'Pet' } }],
        },
      ],
      [],
      new Set(['Pet']),
      { Pet: { type: 'object' } },
    )
    expect(closure).toStrictEqual(new Set(['Pet']))
  })

  it('skips bodyRef whose component schema is missing (no crash, name not in closure)', () => {
    // `bodyRef: 'Missing'` is filtered at the direct-add step because
    // `componentNames` does not contain it — so the closure is empty.
    // This test also confirms the transitive loop tolerates an empty
    // queue without crashing.
    const closure = moduleComponentRefs(
      [{ bodyRef: 'Missing', responses: [] }],
      [],
      new Set<string>(),
      {},
    )
    expect(closure).toStrictEqual(new Set<string>())
  })

  it('tolerates bodyRef present in componentNames but missing from componentSchemas (continue branch)', () => {
    // Hits the `if (!def) continue` branch in the transitive expansion:
    // the name is added directly (because it's in componentNames) but
    // there is no schema definition to walk for further dependencies.
    const closure = moduleComponentRefs(
      [{ bodyRef: 'Missing', responses: [] }],
      [],
      new Set(['Missing']),
      {},
    )
    expect(closure).toStrictEqual(new Set(['Missing']))
  })
})

// A component is written for a typed value. Where a value arrives as text, a reference to a
// component that is not an object is replaced by a copy of it, so the copy is read from text.
describe('inlineScalarRefs', () => {
  const components = {
    schemas: {
      Flag: { type: 'boolean' as const },
      Level: { type: 'integer' as const, enum: [1, 2] },
      Alias: { $ref: '#/components/schemas/Flag' as const },
      Ids: { type: 'array' as const, items: { $ref: '#/components/schemas/Level' as const } },
      Item: { type: 'object' as const, properties: { name: { type: 'string' as const } } },
    },
  } satisfies Components

  it('replaces a reference to a scalar component by the component', () => {
    expect(inlineScalarRefs({ $ref: '#/components/schemas/Flag' }, components)).toStrictEqual({
      type: 'boolean',
    })
  })

  it('keeps what the referencing site adds beside the reference', () => {
    expect(
      inlineScalarRefs({ $ref: '#/components/schemas/Flag', description: 'on' }, components),
    ).toStrictEqual({ type: 'boolean', description: 'on' })
  })

  it('follows a chain of references, an array and a combinator', () => {
    expect(inlineScalarRefs({ $ref: '#/components/schemas/Alias' }, components)).toStrictEqual({
      type: 'boolean',
    })
    expect(inlineScalarRefs({ $ref: '#/components/schemas/Ids' }, components)).toStrictEqual({
      type: 'array',
      items: { type: 'integer', enum: [1, 2] },
    })
    expect(
      inlineScalarRefs({ oneOf: [{ $ref: '#/components/schemas/Flag' }] }, components),
    ).toStrictEqual({ oneOf: [{ type: 'boolean' }] })
  })

  it('keeps a reference to an object component, and one to a component that does not exist', () => {
    expect(inlineScalarRefs({ $ref: '#/components/schemas/Item' }, components)).toStrictEqual({
      $ref: '#/components/schemas/Item',
    })
    expect(inlineScalarRefs({ $ref: '#/components/schemas/Nope' }, components)).toStrictEqual({
      $ref: '#/components/schemas/Nope',
    })
  })

  it('copies the scalar components the properties of a form body reference', () => {
    expect(
      bodyInfo(
        {
          responses: {},
          requestBody: {
            content: {
              'application/x-www-form-urlencoded': {
                schema: {
                  type: 'object',
                  properties: {
                    flag: { $ref: '#/components/schemas/Flag' },
                    item: { $ref: '#/components/schemas/Item' },
                  },
                },
              },
            },
          },
        },
        components,
      ),
    ).toStrictEqual({
      inline: {
        type: 'object',
        properties: { flag: { type: 'boolean' }, item: { $ref: '#/components/schemas/Item' } },
      },
      context: { mediaType: 'application/x-www-form-urlencoded' },
    })
  })
})

describe('schemaRefKinds', () => {
  it('keys the identifier of each schema a $ref names to the schemas', () => {
    const schema = {
      type: 'object',
      properties: {
        error: { $ref: '#/components/schemas/ErrorResponse' },
        tags: { type: 'array', items: { $ref: '#/components/schemas/Tag' } },
      },
    } as const
    expect(schemaRefKinds([schema, undefined])).toStrictEqual(
      new Map([
        ['ErrorResponseSchema', 'schemas'],
        ['TagSchema', 'schemas'],
      ]),
    )
  })

  it('leaves out a $ref-shaped value in example data, which typebox does not render', () => {
    const schema = {
      type: 'object',
      properties: { error: { $ref: '#/components/schemas/ErrorResponse' } },
      example: { error: { $ref: '#/components/responses/Error' } },
    } as const
    expect(schemaRefKinds([schema])).toStrictEqual(new Map([['ErrorResponseSchema', 'schemas']]))
  })

  it('leaves out a schema whose $ref is not valid percent-encoding instead of throwing', () => {
    expect(schemaRefKinds([{ $ref: '#/components/schemas/Rate%Limit' }])).toStrictEqual(new Map())
  })
})

describe('stringifiedRefKinds', () => {
  it('keys the identifier stringifyRefs renders each $ref as to the kind it names', () => {
    const pathItem = {
      get: {
        responses: {
          '200': {
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } },
            },
          },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
    }
    expect(stringifiedRefKinds(pathItem)).toStrictEqual(
      new Map([
        ['ErrorResponseSchema', 'schemas'],
        ['NotFoundResponseSchema', 'responses'],
      ]),
    )
  })

  it('leaves out a $ref that is not valid percent-encoding instead of throwing', () => {
    expect(stringifiedRefKinds({ $ref: '#/components/headers/Rate%Limit' })).toStrictEqual(
      new Map(),
    )
  })
})
