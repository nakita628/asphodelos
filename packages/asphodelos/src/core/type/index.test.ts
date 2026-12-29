import { describe, expect, it, spyOn } from 'bun:test'

import { Effect } from 'effect'

import { fmt } from '../../format/index.js'
import type { OpenAPI, RequestBody, Schema } from '../../openapi/index.js'
import { makeAppType, schemaToTs } from './index.js'

const VALIDATION_ENVELOPE = `{ type: "validation"; on: string; summary?: string; message?: string; found?: unknown; property?: string; expected?: string }`

const to = (name: string) => ({ $ref: `#/components/schemas/${name}` as const })

describe('schemaToTs', () => {
  it('emits string for type: string', () => {
    expect(schemaToTs({ type: 'string' })).toBe('string')
  })

  it('collapses integer to TS number', () => {
    expect(schemaToTs({ type: 'integer' })).toBe('number')
  })

  it('emits number for type: number', () => {
    expect(schemaToTs({ type: 'number' })).toBe('number')
  })

  it('emits boolean for type: boolean', () => {
    expect(schemaToTs({ type: 'boolean' })).toBe('boolean')
  })

  it('emits null for type: null', () => {
    expect(schemaToTs({ type: 'null' })).toBe('null')
  })

  it('returns never for a schema that no value fits', () => {
    expect(schemaToTs({ enum: [] })).toBe('never')
    expect(schemaToTs({ type: 'array', items: { enum: [] } })).toBe('never[]')
  })

  it('returns unknown for an undefined schema', () => {
    expect(schemaToTs(undefined)).toBe('unknown')
  })

  it('wraps OpenAPI 3.0 nullable: true with (T | null)', () => {
    expect(schemaToTs({ type: 'string', nullable: true })).toBe('(string | null)')
  })

  it('wraps OpenAPI 3.1 type: ["X","null"] with (T | null)', () => {
    expect(schemaToTs({ type: ['integer', 'null'] })).toBe('(number | null)')
  })

  it('emits a string-literal union for enum members', () => {
    expect(schemaToTs({ type: 'string', enum: ['a', 'b', 'c'] })).toBe('"a" | "b" | "c"')
  })

  it('emits a single literal type for const', () => {
    expect(schemaToTs({ const: 'fixed' })).toBe('"fixed"')
  })

  it('emits required vs optional object properties', () => {
    expect(
      schemaToTs({
        type: 'object',
        properties: { a: { type: 'string' }, b: { type: 'number' } },
        required: ['a'],
      }),
    ).toBe('{ "a": string; "b"?: number }')
  })

  it('emits Record<string, T> for additionalProperties: <Schema> with no fixed properties', () => {
    expect(schemaToTs({ type: 'object', additionalProperties: { type: 'string' } })).toBe(
      'Record<string, string>',
    )
  })

  it('intersects fixed properties with Record when additionalProperties: <Schema> coexists', () => {
    expect(
      schemaToTs({
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
        additionalProperties: { type: 'number' },
      }),
    ).toBe('{ "id": string } & Record<string, number>')
  })

  it('emits Record<string, unknown> for additionalProperties: true', () => {
    expect(schemaToTs({ type: 'object', additionalProperties: true })).toBe(
      'Record<string, unknown>',
    )
  })

  it('emits {} for an empty object schema', () => {
    expect(schemaToTs({ type: 'object' })).toBe('{}')
  })

  it('emits T[] for type: array with items', () => {
    expect(schemaToTs({ type: 'array', items: { type: 'string' } })).toBe('string[]')
  })

  it('reads an array without a type by its items', () => {
    expect(schemaToTs({ items: { type: 'string' } })).toBe('string[]')
    expect(schemaToTs({ items: true } as unknown as Schema)).toBe('unknown[]')
    expect(schemaToTs({ items: [{ type: 'string' }, { type: 'integer' }] })).toBe(
      '[string, number]',
    )
  })

  it('reads an array whose items are left empty in YAML as one of anything', () => {
    const parsed: unknown = JSON.parse('{ "type": "array", "items": null }')
    expect(schemaToTs(parsed as Schema)).toBe('unknown[]')
  })

  // `[]` binds tighter than `|` and `&`, so without parentheses the type is an A or a list of B.
  it.each<[string, Schema, string]>([
    ['literals', { enum: ['a', 'b'] }, '("a" | "b")[]'],
    ['a oneOf', { oneOf: [to('A'), to('B')] }, '(A | B)[]'],
    ['several types', { type: ['string', 'integer'] }, '(string | number)[]'],
    ['an allOf', { allOf: [to('A'), to('B')] }, '(A & B)[]'],
    [
      'an object that is a map too',
      { properties: { a: { type: 'string' } }, additionalProperties: true },
      '({ "a"?: string } & Record<string, unknown>)[]',
    ],
    ['a value that may be null', { type: ['string', 'null'] }, '(string | null)[]'],
    ['a oneOf with one member', { oneOf: [to('A')] }, 'A[]'],
    ['objects', { properties: { a: { enum: [1, 2] } } }, '{ "a"?: 1 | 2 }[]'],
  ])('puts parentheses around what a list holds where it needs them: %s', (_, items, expected) => {
    expect(schemaToTs({ type: 'array', items })).toBe(expected)
    expect(schemaToTs({ items })).toBe(expected)
  })

  it('emits File for a binary string, as the model reads it', () => {
    expect(schemaToTs({ type: 'array', items: { type: 'string', format: 'binary' } })).toBe(
      'File[]',
    )
  })

  it('types a list by all that its elements can be where there may be more or fewer', () => {
    const prefixItems: readonly Schema[] = [{ type: 'string' }, { type: 'number' }]
    const boolean: Schema = { type: 'boolean' }
    expect(schemaToTs({ type: 'array', prefixItems, items: boolean })).toBe(
      '(string | number | boolean)[]',
    )
    expect(schemaToTs({ type: 'array', prefixItems, maxItems: 2 })).toBe('(string | number)[]')
  })

  it('emits a tuple type when prefixItems is present', () => {
    expect(
      schemaToTs({
        type: 'array',
        prefixItems: [{ type: 'string' }, { type: 'number' }],
      } as unknown as Parameters<typeof schemaToTs>[0]),
    ).toBe('[string, number]')
  })

  it('emits a union for oneOf', () => {
    expect(schemaToTs({ oneOf: [{ type: 'string' }, { type: 'number' }] })).toBe('string | number')
  })

  it('emits an intersection for allOf', () => {
    expect(
      schemaToTs({
        allOf: [
          { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
          { type: 'object', properties: { b: { type: 'number' } }, required: ['b'] },
        ],
      }),
    ).toBe('{ "a": string } & { "b": number }')
  })

  // `&` binds tighter than `|`, so without parentheses an A would do without the C.
  it.each<[string, Schema, string]>([
    ['a oneOf', { oneOf: [to('A'), to('B')] }, '(A | B) & C'],
    ['an enum', { enum: ['a', 'b'] }, '("a" | "b") & C'],
    ['several types', { type: ['string', 'integer'] }, '(string | number) & C'],
    [
      'a oneOf that may be null',
      { nullable: true, oneOf: [to('A'), to('B')] },
      '(A | B | null) & C',
    ],
    ['a oneOf with one member', { oneOf: [to('A')] }, 'A & C'],
  ])('puts %s in parentheses beside another member of an allOf', (_, member, expected) => {
    expect(schemaToTs({ allOf: [member, to('C')] })).toBe(expected)
  })

  it('emits a primitive union for type: ["string", "number"]', () => {
    expect(schemaToTs({ type: ['string', 'number'] })).toBe('string | number')
  })

  it('combines mixed-type array with null into ((T | U) | null)', () => {
    expect(schemaToTs({ type: ['string', 'number', 'null'] })).toBe('(string | number | null)')
  })

  it('emits the bare component name for $ref', () => {
    expect(schemaToTs({ $ref: '#/components/schemas/Other' })).toBe('Other')
  })

  it('keeps nullable beside a $ref as (T | null)', () => {
    expect(schemaToTs({ $ref: '#/components/schemas/Other', nullable: true })).toBe(
      '(Other | null)',
    )
  })

  it('gives a pointer into a component the unknown type its model has', () => {
    expect(schemaToTs({ $ref: '#/components/schemas/Quote/properties/number' })).toBe('unknown')
  })

  it('sanitizes hyphenated component names through pascalCase', () => {
    expect(schemaToTs({ $ref: '#/components/schemas/My-Schema' })).toBe('MySchema')
  })
})

describe('makeAppType — component aliases', () => {
  it('sanitizes component names with hyphens in alias declarations', () => {
    const openAPI: OpenAPI = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/r': {
          get: {
            responses: {
              '200': {
                description: 'OK',
                content: {
                  'application/json': { schema: { $ref: '#/components/schemas/User' } },
                },
              },
            },
          },
        },
      },
      components: {
        schemas: {
          'My-Schema': { type: 'string' },
          User: { $ref: '#/components/schemas/My-Schema' },
        },
      },
    }
    const { refAliases } = makeAppType(openAPI)
    expect(refAliases).toStrictEqual(['type User = MySchema', 'type MySchema = string'])
  })

  // Reserved words, TypeScript's own types and operators, and what the file is written with.
  it.each(
    [
      'import interface await any bigint boolean never number object string symbol undefined unknown',
      'infer intrinsic keyof readonly unique App ArrayBuffer Blob Elysia File Record',
    ].flatMap((names) => names.split(' ')),
  )('sets a component named %s apart', async (name) => {
    const response = (schema: Schema) => ({
      '200': { description: 'OK', content: { 'application/json': { schema } } },
    })
    const { refAliases, appType } = makeAppType({
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: { '/r': { get: { responses: response({ $ref: `#/components/schemas/${name}` }) } } },
      components: {
        schemas: { [name]: { type: 'object', additionalProperties: { type: 'string' } } },
      },
    })
    expect(refAliases).toStrictEqual([`type ${name}$ = Record<string, string>`])
    expect(appType).toContain(`response: { 200: ${name}$;`)
    expect(await Effect.runPromise(fmt([...refAliases, appType].join('\n')))).toContain(`${name}$`)
  })

  it('declares a component that only the document of a parameter refers to', () => {
    const payload = {
      name: 'payload',
      in: 'query',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/Payload' } } },
    } as const
    const get = (parameters: readonly unknown[]) =>
      makeAppType({
        openapi: '3.1.0',
        info: { title: 'T', version: '0' },
        paths: { '/r': { get: { parameters, responses: { '204': { description: 'OK' } } } } },
        components: { parameters: { payload }, schemas: { Payload: { type: 'string' } } },
      } as unknown as OpenAPI).refAliases
    expect(get([payload])).toStrictEqual(['type Payload = string'])
    expect(get([{ $ref: '#/components/parameters/payload' }])).toStrictEqual([
      'type Payload = string',
    ])
  })

  it('drops orphan schemas that no route reaches', () => {
    const openAPI: OpenAPI = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {},
      components: {
        schemas: {
          Orphan: { type: 'string' },
          AlsoOrphan: { type: 'number' },
        },
      },
    }
    const { refAliases } = makeAppType(openAPI)
    expect(refAliases).toStrictEqual([])
  })

  it('keeps schemas that are reachable transitively through other refs', () => {
    const openAPI: OpenAPI = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/r': {
          get: {
            responses: {
              '200': {
                description: 'OK',
                content: {
                  'application/json': { schema: { $ref: '#/components/schemas/Pet' } },
                },
              },
            },
          },
        },
      },
      components: {
        schemas: {
          Pet: {
            type: 'object',
            properties: { category: { $ref: '#/components/schemas/Category' } },
          },
          Category: {
            type: 'object',
            properties: { name: { type: 'string' } },
          },
          Unused: { type: 'boolean' },
        },
      },
    }
    const { refAliases } = makeAppType(openAPI)
    expect(refAliases).toStrictEqual([
      'type Pet = { "category"?: Category }',
      'type Category = { "name"?: string }',
    ])
  })

  it('keeps schemas referenced from request body content', () => {
    const openAPI: OpenAPI = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/r': {
          post: {
            requestBody: {
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/Body' } },
              },
            },
            responses: { '201': { description: 'Created' } },
          },
        },
      },
      components: {
        schemas: { Body: { type: 'object', properties: { name: { type: 'string' } } } },
      },
    }
    const { refAliases } = makeAppType(openAPI)
    expect(refAliases).toStrictEqual(['type Body = { "name"?: string }'])
  })

  it('keeps schemas referenced through a $ref-based response (#/components/responses/...)', () => {
    const openAPI: OpenAPI = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/r': {
          get: {
            responses: {
              '200': { $ref: '#/components/responses/OrderList' },
            },
          },
        },
      },
      components: {
        responses: {
          OrderList: {
            description: 'List',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/Order' } },
            },
          },
        },
        schemas: { Order: { type: 'object', properties: { id: { type: 'string' } } } },
      },
    }
    const { refAliases } = makeAppType(openAPI)
    expect(refAliases).toStrictEqual(['type Order = { "id"?: string }'])
  })

  it('keeps schemas referenced through a $ref-based requestBody (#/components/requestBodies/...)', () => {
    const openAPI: OpenAPI = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/r': {
          post: {
            requestBody: { $ref: '#/components/requestBodies/CreatePet' },
            responses: { '201': { description: 'Created' } },
          },
        },
      },
      components: {
        requestBodies: {
          CreatePet: {
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/Pet' } },
            },
          },
        },
        schemas: { Pet: { type: 'object', properties: { name: { type: 'string' } } } },
      },
    }
    const { refAliases } = makeAppType(openAPI)
    expect(refAliases).toStrictEqual(['type Pet = { "name"?: string }'])
  })

  it('keeps schemas referenced from a $ref-based parameter', () => {
    const openAPI = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/r': {
          get: {
            parameters: [{ $ref: '#/components/parameters/PageParam' }],
            responses: { '200': { description: 'OK' } },
          },
        },
      },
      components: {
        parameters: {
          PageParam: { name: 'page', in: 'query', schema: { $ref: '#/components/schemas/PageId' } },
        },
        schemas: { PageId: { type: 'integer' } },
      },
    } as unknown as OpenAPI
    const { refAliases } = makeAppType(openAPI)
    expect(refAliases).toStrictEqual(['type PageId = number'])
  })
})

describe('makeAppType (full Elysia<...> shape)', () => {
  it('emits an empty routes object for a spec with no paths', () => {
    const openAPI: OpenAPI = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {},
    }
    const { appType, refAliases } = makeAppType(openAPI)
    expect(refAliases).toStrictEqual([])
    expect(appType).toBe(
      `export type App = Elysia<"", { decorator: {}; store: {}; derive: {}; resolve: {} }, { typebox: {}; error: {} }, { schema: {}; standaloneSchema: {}; macro: {}; macroFn: {}; parser: {}; response: {} }, {}, { derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }, { derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }>`,
    )
  })

  it('builds a one-route Elysia<...> for GET /items', () => {
    const openAPI: OpenAPI = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/items': {
          get: {
            operationId: 'listItems',
            responses: {
              '200': {
                description: 'OK',
                content: {
                  'application/json': { schema: { type: 'array', items: { type: 'string' } } },
                },
              },
            },
          },
        },
      },
    }
    const { appType } = makeAppType(openAPI)
    expect(appType).toBe(
      `export type App = Elysia<"", { decorator: {}; store: {}; derive: {}; resolve: {} }, { typebox: {}; error: {} }, { schema: {}; standaloneSchema: {}; macro: {}; macroFn: {}; parser: {}; response: {} }, { "items": { get: { body: unknown; params: {}; query: unknown; headers: unknown; response: { 200: string[]; 422: ${VALIDATION_ENVELOPE} } } } }, { derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }, { derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }>`,
    )
  })

  it('converts {id} path templating to :id and unwraps required path params', () => {
    const openAPI: OpenAPI = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/items/{id}': {
          get: {
            operationId: 'getItem',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            responses: {
              '200': {
                description: 'OK',
                content: { 'application/json': { schema: { type: 'string' } } },
              },
            },
          },
        },
      },
    }
    const { appType } = makeAppType(openAPI)
    expect(appType).toBe(
      `export type App = Elysia<"", { decorator: {}; store: {}; derive: {}; resolve: {} }, { typebox: {}; error: {} }, { schema: {}; standaloneSchema: {}; macro: {}; macroFn: {}; parser: {}; response: {} }, { "items": { ":id": { get: { body: unknown; params: { "id": string }; query: unknown; headers: unknown; response: { 200: string; 422: ${VALIDATION_ENVELOPE} } } } } }, { derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }, { derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }>`,
    )
  })

  it('marks non-required query parameters as optional', () => {
    const openAPI: OpenAPI = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/items': {
          get: {
            operationId: 'listItems',
            parameters: [{ name: 'page', in: 'query', schema: { type: 'integer' } }],
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    }
    const { appType } = makeAppType(openAPI)
    expect(appType).toBe(
      `export type App = Elysia<"", { decorator: {}; store: {}; derive: {}; resolve: {} }, { typebox: {}; error: {} }, { schema: {}; standaloneSchema: {}; macro: {}; macroFn: {}; parser: {}; response: {} }, { "items": { get: { body: unknown; params: {}; query: { "page"?: number }; headers: unknown; response: { 200: unknown; 422: ${VALIDATION_ENVELOPE} } } } }, { derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }, { derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }>`,
    )
  })

  it('types a parameter declared with content by the schema of its document', () => {
    const openAPI: OpenAPI = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/items': {
          get: {
            operationId: 'listItems',
            parameters: [
              {
                name: 'filter',
                in: 'query',
                content: {
                  'application/json': {
                    schema: { type: 'object', properties: { tag: { type: 'string' } } },
                  },
                },
              },
            ],
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    }
    const { appType } = makeAppType(openAPI)
    expect(appType).toBe(
      `export type App = Elysia<"", { decorator: {}; store: {}; derive: {}; resolve: {} }, { typebox: {}; error: {} }, { schema: {}; standaloneSchema: {}; macro: {}; macroFn: {}; parser: {}; response: {} }, { "items": { get: { body: unknown; params: {}; query: { "filter"?: { "tag"?: string } }; headers: unknown; response: { 200: unknown; 422: ${VALIDATION_ENVELOPE} } } } }, { derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }, { derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }>`,
    )
  })

  it('keys a header parameter by its lower-case name, as the generated model does', () => {
    const openAPI: OpenAPI = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/items': {
          get: {
            operationId: 'listItems',
            parameters: [
              { name: 'X-Request-Id', in: 'header', required: true, schema: { type: 'string' } },
              { name: 'X-Rate-Limit', in: 'header', schema: { type: 'integer' } },
            ],
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    }
    const { appType } = makeAppType(openAPI)
    expect(appType).toBe(
      `export type App = Elysia<"", { decorator: {}; store: {}; derive: {}; resolve: {} }, { typebox: {}; error: {} }, { schema: {}; standaloneSchema: {}; macro: {}; macroFn: {}; parser: {}; response: {} }, { "items": { get: { body: unknown; params: {}; query: unknown; headers: { "x-request-id": string; "x-rate-limit"?: number }; response: { 200: unknown; 422: ${VALIDATION_ENVELOPE} } } } }, { derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }, { derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }>`,
    )
  })

  it('leaves out the Accept, Content-Type and Authorization header definitions OpenAPI ignores', () => {
    const openAPI: OpenAPI = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/items': {
          get: {
            operationId: 'listItems',
            parameters: [
              { name: 'Accept', in: 'header', required: true, schema: { type: 'string' } },
              { name: 'content-type', in: 'header', required: true, schema: { type: 'string' } },
              { name: 'Authorization', in: 'header', required: true, schema: { type: 'string' } },
              { name: 'X-Request-Id', in: 'header', required: true, schema: { type: 'string' } },
            ],
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    }
    const { appType } = makeAppType(openAPI)
    expect(appType).toContain('headers: { "x-request-id": string }')
  })

  it('expands a 2XX response range into the statuses in it, as the route does', () => {
    const openAPI: OpenAPI = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/items': {
          post: {
            operationId: 'createItem',
            responses: {
              '201': {
                description: 'Created',
                content: { 'application/json': { schema: { type: 'integer' } } },
              },
              '2XX': {
                description: 'OK',
                content: { 'application/json': { schema: { type: 'string' } } },
              },
            },
          },
        },
      },
    }
    const { appType } = makeAppType(openAPI)
    expect(appType).toContain(
      'response: { 201: number; 200: string; 202: string; 203: string; 206: string; 207: string; 208: string; 422: ',
    )
    expect(appType).not.toContain('2XX')
  })

  it('keeps the validation error at 422 beside a 4XX range, and leaves out a range with no content', () => {
    const openAPI: OpenAPI = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/items': {
          get: {
            operationId: 'listItems',
            responses: {
              '2XX': { description: 'Done' },
              '4XX': {
                description: 'Problem',
                content: { 'application/json': { schema: { type: 'integer' } } },
              },
            },
          },
        },
      },
    }
    const { appType } = makeAppType(openAPI)
    expect(appType).toContain('response: { 400: number; ')
    expect(appType).toContain(`421: number; 423: number; `)
    expect(appType).toContain(`422: ${VALIDATION_ENVELOPE}`)
    expect(appType).not.toMatch(/\b200:|XX/u)
  })

  it('expands a range whose JSON schema has no shape, as the route does', () => {
    const openAPI: OpenAPI = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/items': {
          get: {
            operationId: 'listItems',
            responses: {
              '2XX': { description: 'Any', content: { 'application/json': { schema: {} } } },
            },
          },
        },
      },
    }
    expect(makeAppType(openAPI).appType).toContain('response: { 200: unknown; 201: unknown; ')
  })

  // Treaty calls a segment by its name, so two names for one are two functions in one place.
  it('names a path parameter as the app does where two paths name it differently', () => {
    const openAPI: OpenAPI = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/users/{id}': {
          get: {
            parameters: [{ $ref: '#/components/parameters/Id' }],
            responses: { '204': { description: 'OK' } },
          },
        },
        '/users/{userId}/posts': {
          get: {
            parameters: [
              { name: 'userId', in: 'path', required: true, schema: { type: 'string' } },
            ],
            responses: { '204': { description: 'OK' } },
          },
        },
      },
      components: {
        parameters: {
          Id: { name: 'id', in: 'path', required: true, schema: { type: 'integer' } },
        },
      },
    }
    const { routes } = makeAppType(openAPI)
    expect(routes).toHaveLength(2)
    expect(routes[0]).toStartWith(
      '{ "users": { ":userId": { get: { body: unknown; params: { "userId": number }; ',
    )
    expect(routes[1]).toStartWith(
      '{ "users": { ":userId": { "posts": { get: { body: unknown; params: { "userId": string }; ',
    )
  })

  it('prepends prefix segments to every route key', () => {
    const openAPI: OpenAPI = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/pet': {
          get: {
            operationId: 'getPet',
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    }
    const { appType } = makeAppType(openAPI, '/api/v3')
    expect(appType).toBe(
      `export type App = Elysia<"", { decorator: {}; store: {}; derive: {}; resolve: {} }, { typebox: {}; error: {} }, { schema: {}; standaloneSchema: {}; macro: {}; macroFn: {}; parser: {}; response: {} }, { "api": { "v3": { "pet": { get: { body: unknown; params: {}; query: unknown; headers: unknown; response: { 200: unknown; 422: ${VALIDATION_ENVELOPE} } } } } } }, { derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }, { derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }>`,
    )
  })

  it('treats prefix "/" as no prefix', () => {
    const openAPI: OpenAPI = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/pet': {
          get: { operationId: 'getPet', responses: { '200': { description: 'OK' } } },
        },
      },
    }
    const { appType } = makeAppType(openAPI, '/')
    expect(appType).toBe(
      `export type App = Elysia<"", { decorator: {}; store: {}; derive: {}; resolve: {} }, { typebox: {}; error: {} }, { schema: {}; standaloneSchema: {}; macro: {}; macroFn: {}; parser: {}; response: {} }, { "pet": { get: { body: unknown; params: {}; query: unknown; headers: unknown; response: { 200: unknown; 422: ${VALIDATION_ENVELOPE} } } } }, { derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }, { derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }>`,
    )
  })

  it('does not duplicate the 422 envelope when the spec declares its own 422', () => {
    const openAPI: OpenAPI = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/items': {
          get: {
            operationId: 'listItems',
            responses: {
              '200': { description: 'OK' },
              '422': {
                description: 'Custom',
                content: { 'application/json': { schema: { type: 'string' } } },
              },
            },
          },
        },
      },
    }
    const { appType } = makeAppType(openAPI)
    expect(appType).toBe(
      `export type App = Elysia<"", { decorator: {}; store: {}; derive: {}; resolve: {} }, { typebox: {}; error: {} }, { schema: {}; standaloneSchema: {}; macro: {}; macroFn: {}; parser: {}; response: {} }, { "items": { get: { body: unknown; params: {}; query: unknown; headers: unknown; response: { 200: unknown; 422: string } } } }, { derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }, { derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }>`,
    )
  })

  it('resolves $ref-based parameters through components.parameters', () => {
    const openAPI = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/items': {
          get: {
            operationId: 'listItems',
            parameters: [{ $ref: '#/components/parameters/PageParam' }],
            responses: { '200': { description: 'OK' } },
          },
        },
      },
      components: {
        parameters: {
          PageParam: { name: 'page', in: 'query', schema: { type: 'integer' } },
        },
      },
    } as unknown as OpenAPI
    const { appType } = makeAppType(openAPI)
    expect(appType).toBe(
      `export type App = Elysia<"", { decorator: {}; store: {}; derive: {}; resolve: {} }, { typebox: {}; error: {} }, { schema: {}; standaloneSchema: {}; macro: {}; macroFn: {}; parser: {}; response: {} }, { "items": { get: { body: unknown; params: {}; query: { "page"?: number }; headers: unknown; response: { 200: unknown; 422: ${VALIDATION_ENVELOPE} } } } }, { derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }, { derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }>`,
    )
  })

  it('prefers application/json over other content types', () => {
    const openAPI: OpenAPI = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/items': {
          post: {
            operationId: 'create',
            requestBody: {
              content: {
                'application/xml': { schema: { type: 'string' } },
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: { name: { type: 'string' } },
                    required: ['name'],
                  },
                },
              },
            },
            responses: { '201': { description: 'Created' } },
          },
        },
      },
    }
    const { appType } = makeAppType(openAPI)
    expect(appType).toBe(
      `export type App = Elysia<"", { decorator: {}; store: {}; derive: {}; resolve: {} }, { typebox: {}; error: {} }, { schema: {}; standaloneSchema: {}; macro: {}; macroFn: {}; parser: {}; response: {} }, { "items": { post: { body: { "name": string }; params: {}; query: unknown; headers: unknown; response: { 201: unknown; 422: ${VALIDATION_ENVELOPE} } } } }, { derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }, { derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }>`,
    )
  })

  it('falls back to multipart/form-data when application/json is absent', () => {
    const openAPI: OpenAPI = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/upload': {
          post: {
            operationId: 'upload',
            requestBody: {
              content: {
                'multipart/form-data': {
                  schema: {
                    type: 'object',
                    properties: { file: { type: 'string', format: 'binary' } },
                    required: ['file'],
                  },
                },
              },
            },
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    }
    const { appType } = makeAppType(openAPI)
    expect(appType).toBe(
      `export type App = Elysia<"", { decorator: {}; store: {}; derive: {}; resolve: {} }, { typebox: {}; error: {} }, { schema: {}; standaloneSchema: {}; macro: {}; macroFn: {}; parser: {}; response: {} }, { "upload": { post: { body: { "file": File }; params: {}; query: unknown; headers: unknown; response: { 200: unknown; 422: ${VALIDATION_ENVELOPE} } } } }, { derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }, { derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }>`,
    )
  })

  it('maps application/octet-stream + format: binary to Blob | File | ArrayBuffer', () => {
    const openAPI: OpenAPI = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/upload': {
          post: {
            operationId: 'upload',
            requestBody: {
              content: {
                'application/octet-stream': {
                  schema: { type: 'string', format: 'binary' },
                },
              },
            },
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    }
    const { appType } = makeAppType(openAPI)
    expect(appType).toBe(
      `export type App = Elysia<"", { decorator: {}; store: {}; derive: {}; resolve: {} }, { typebox: {}; error: {} }, { schema: {}; standaloneSchema: {}; macro: {}; macroFn: {}; parser: {}; response: {} }, { "upload": { post: { body: Blob | File | ArrayBuffer; params: {}; query: unknown; headers: unknown; response: { 200: unknown; 422: ${VALIDATION_ENVELOPE} } } } }, { derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }, { derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }>`,
    )
  })

  it('types the body by the media type that the app reads, whatever its parameters', () => {
    const { appType } = makeAppType({
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/notes': {
          post: {
            operationId: 'addNote',
            requestBody: {
              content: {
                'text/plain': { schema: { type: 'string' } },
                'application/json; charset=utf-8': { schema: { type: 'number' } },
              },
            },
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    })
    expect(appType).toContain('{ "notes": { post: { body: number; ')
  })

  it('types a body that may be left out as one that can be undefined', () => {
    const post = (requestBody: RequestBody) => ({
      post: { requestBody, responses: { '200': { description: 'OK' } } },
    })
    const title = { type: 'string' } as const
    const item = { type: 'object', required: ['title'], properties: { title } } as const
    const page = { type: 'object', properties: { size: { type: 'integer', default: 10 } } } as const
    const { appType } = makeAppType({
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/a': post({ required: false, content: { 'application/json': { schema: item } } }),
        '/b': post({ content: { 'application/json': { schema: item } } }),
        '/c': post({ required: false, content: { 'application/json': { schema: page } } }),
        '/d': post({ required: false, content: { 'text/plain': { schema: title } } }),
      },
    })
    expect(appType).toContain('"a": { post: { body: { "title": string } | undefined; ')
    expect(appType).toContain('"b": { post: { body: { "title": string }; ')
    // Elysia makes this one of its defaults where nothing is sent.
    expect(appType).toContain('"c": { post: { body: { "size"?: number }; ')
    expect(appType).toContain('"d": { post: { body: string | undefined; ')
  })

  it('drops the OpenAPI default response bucket', () => {
    const openAPI: OpenAPI = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/items': {
          get: {
            operationId: 'listItems',
            responses: {
              '200': { description: 'OK' },
              default: { description: 'Unexpected' },
            },
          },
        },
      },
    }
    const { appType } = makeAppType(openAPI)
    expect(appType).toBe(
      `export type App = Elysia<"", { decorator: {}; store: {}; derive: {}; resolve: {} }, { typebox: {}; error: {} }, { schema: {}; standaloneSchema: {}; macro: {}; macroFn: {}; parser: {}; response: {} }, { "items": { get: { body: unknown; params: {}; query: unknown; headers: unknown; response: { 200: unknown; 422: ${VALIDATION_ENVELOPE} } } } }, { derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }, { derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }>`,
    )
  })

  it('intersects multiple operations into one routes generic', () => {
    const openAPI: OpenAPI = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/a': {
          get: {
            operationId: 'a',
            responses: { '200': { description: 'OK' } },
          },
          post: {
            operationId: 'aCreate',
            responses: { '201': { description: 'Created' } },
          },
        },
      },
    }
    const { routes } = makeAppType(openAPI)
    expect(routes.length).toBe(2)
    expect(routes[0]).toBe(
      `{ "a": { get: { body: unknown; params: {}; query: unknown; headers: unknown; response: { 200: unknown; 422: ${VALIDATION_ENVELOPE} } } } }`,
    )
    expect(routes[1]).toBe(
      `{ "a": { post: { body: unknown; params: {}; query: unknown; headers: unknown; response: { 201: unknown; 422: ${VALIDATION_ENVELOPE} } } } }`,
    )
  })
})

describe('makeAppType — a query string after a path parameter', () => {
  it('leaves the path key out of the route tree', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { appType } = makeAppType({
        openapi: '3.1.0',
        info: { title: 'T', version: '0' },
        paths: {
          '/jobs/{id}': {
            get: { operationId: 'getJob', responses: { '204': { description: 'ok' } } },
          },
          '/jobs/{id}?beta=true': {
            get: { operationId: 'getJobBeta', responses: { '204': { description: 'ok' } } },
          },
          '/jobs/{id}/cancel': {
            post: { operationId: 'cancelJob', responses: { '204': { description: 'ok' } } },
          },
        },
      })
      expect(appType).toContain('"cancel"')
      expect(appType).not.toContain('beta')
    } finally {
      warn.mockRestore()
    }
  })
})

// `treaty<App>` and `treaty<typeof app>` agree only when `App` is keyed as the app registers its
// routes: Elysia registers `/v{version}/items` as `/v:version/items`.
describe('makeAppType — a segment that mixes a parameter with static text', () => {
  it('keys the segment as the app registers it', () => {
    const { appType } = makeAppType({
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/v{version}/items': {
          get: {
            operationId: 'listItems',
            parameters: [
              { name: 'version', in: 'path', required: true, schema: { type: 'string' } },
            ],
            responses: { '204': { description: 'ok' } },
          },
        },
      },
    })
    expect(appType).toContain('{ "v:version": { "items": { get: ')
    expect(appType).not.toContain('v{version}')
  })

  // The app is built with `new Elysia({ prefix })`, so the prefix is keyed exactly as written.
  it('keys the prefix as written', () => {
    const { appType } = makeAppType(
      {
        openapi: '3.1.0',
        info: { title: 'T', version: '0' },
        paths: { '/items': { get: { responses: { '204': { description: 'ok' } } } } },
      },
      '/api/v{n}',
    )
    expect(appType).toContain('{ "api": { "v{n}": { "items": { get: ')
  })
})
