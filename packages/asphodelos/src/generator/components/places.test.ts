import { describe, expect, it, spyOn } from 'bun:test'

import type { Schema } from '../../openapi/index.js'
import { withPlaces } from './places.js'

const to = (name: string) => ({ $ref: `#/components/schemas/${name}` as const })

const text: Schema = { type: 'string' }
const prefixItems: readonly Schema[] = [{ type: 'number' }, text]
const List: Schema = { type: 'array', prefixItems, items: { type: 'boolean' } }
const Tuple: Schema = { type: 'array', prefixItems }

/** A part of a document as the pass writes it, and what is reported on the way. */
function apply(part: object, schemas: { readonly [name: string]: Schema } = {}) {
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const document = withPlaces({ ...part, components: { schemas } })
    const warnings = warn.mock.calls.map(([message]: readonly unknown[]) => String(message))
    return { document, warnings }
  } finally {
    warn.mockRestore()
  }
}

const warned = (where: string, name = 'a list with prefixItems') =>
  `[asphodelos] ${name} is a tuple of 2, as Elysia reads no longer or shorter one in ${where}`

describe('withPlaces', () => {
  it.each<Schema>([
    List,
    { type: 'object', properties: { list: List } },
    { type: 'array', items: List },
    { ...List, type: ['array', 'null'] },
    { oneOf: [List, { type: 'null' }, text, { type: 'object', properties: { a: text } }] },
    { type: 'object', properties: { list: to('List') } },
    { allOf: [to('List')], description: 'x' },
    { type: 'array', prefixItems: [List], items: {} },
    { type: 'object', additionalProperties: { ...Tuple, minItems: 2, maxItems: 2 } },
  ])('leaves a list that Elysia reads by a transform: %j', (schema) => {
    const schemas = { List, It: schema }
    const { document, warnings } = apply({}, schemas)
    expect(document.components?.schemas).toBe(schemas)
    expect(warnings).toStrictEqual([])
  })

  it.each<[string, (list: Schema) => Schema]>([
    ['a map', (list) => ({ type: 'object', additionalProperties: list })],
    ['a map', (list) => ({ type: 'object', patternProperties: { '^a': list } })],
    [
      'a map',
      (list) => ({
        type: 'object',
        additionalProperties: { type: 'object', properties: { deep: list } },
      }),
    ],
    ['a tuple', (list) => ({ type: 'array', prefixItems: [list] })],
    ['a union', (list) => ({ oneOf: [list, { type: 'array', items: text }] })],
    [
      'a union',
      (list) => ({
        anyOf: [
          { type: 'object', properties: { a: list } },
          { type: 'object', properties: { a: { type: 'array' } } },
        ],
      }),
    ],
    ['an allOf', (list) => ({ allOf: [list, { oneOf: [{ minItems: 1 }, { maxItems: 3 }] }] })],
    ['a not', (list) => ({ not: list })],
    ['a contains', (list) => ({ type: 'array', contains: list })],
    ['a dependentSchemas', (list) => ({ dependentSchemas: { a: { properties: { b: list } } } })],
  ])('has a tuple in %s', (where, around) => {
    const inline = apply({}, { It: around(List) })
    expect(inline.document.components?.schemas?.It).toStrictEqual(around(Tuple))
    expect(inline.warnings).toStrictEqual([warned(where)])
    // The component is one then, wherever else it is.
    const { document, warnings } = apply({}, { List, It: around(to('List')) })
    expect(document.components?.schemas).toStrictEqual({ List: Tuple, It: around(to('List')) })
    expect(warnings).toStrictEqual([warned(where, 'List')])
  })

  it('has a tuple in what arrives as text', () => {
    const parameters = (schema: Schema) => [{ name: 'q', in: 'query', schema }]
    const body = (mediaType: string, schema: Schema) => ({ content: { [mediaType]: { schema } } })
    const document = (schema: Schema) => ({
      paths: {
        '/a': {
          get: { parameters: parameters(schema) },
          post: { requestBody: body('multipart/form-data; boundary=x', schema) },
        },
      },
    })
    const found = apply(document(List)).document
    expect(found.paths).toStrictEqual(document(Tuple).paths as never)
    const json = { paths: { '/a': { post: { requestBody: body('application/json', List) } } } }
    expect(apply(json).document.paths).toBe(json.paths as never)
  })

  it('has a tuple in a cycle of components without a center', () => {
    const before = (name: string, more: Schema['properties'] = {}): Schema => ({
      type: 'object',
      properties: { next: to(name), ...more },
    })
    const { document, warnings } = apply(
      {},
      { A: before('B', { l: List }), B: before('C'), C: before('A') },
    )
    expect(document.components?.schemas?.A).toStrictEqual(before('B', { l: Tuple }))
    expect(warnings).toStrictEqual([warned('a cycle of components')])
    const tree = { Tree: { ...Tuple, items: to('Tree') } }
    expect(apply({}, tree).document.components?.schemas).toBe(tree)
  })

  // TypeBox would clean an element by the first branch that it fits.
  it('has a tuple for elements that it cannot check by their schema', () => {
    const either: Schema = {
      oneOf: [
        { type: 'object', properties: { a: text } },
        { type: 'object', properties: { a: text, b: text } },
      ],
    }
    const transform: Schema = { 'x-transform': 't.Transform(t.String())' }
    for (const [items, where] of [
      [either, 'a list of unions'],
      [to('Either'), 'a list of unions'],
      [{ type: 'object', properties: { a: transform } }, 'a list with an x-transform'],
    ] as const) {
      const { document, warnings } = apply({}, { Either: either, It: { ...Tuple, items } })
      expect(document.components?.schemas?.It).toStrictEqual(Tuple)
      expect(warnings).toStrictEqual([warned(where, 'It')])
    }
  })
})
