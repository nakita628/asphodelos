import { describe, expect, it } from 'bun:test'

import type { Schema } from '../../openapi/index.js'
import { modelFile } from './index.js'

describe('modelFile', () => {
  it('emits an empty Model object when there are no inline schemas', () => {
    const out = modelFile('items', [])
    expect(out).toBe(
      '\n' +
        'export const ItemsModel={} as const\n' +
        '\n' +
        'export type ItemsModel=typeof ItemsModel\n',
    )
  })

  it('writes per-op schemas inline inside the Model literal under their original keys', () => {
    const out = modelFile('items', [
      {
        name: 'listItemsQuery',
        schema: { type: 'object', properties: { page: { type: 'integer' } } },
      },
      { name: 'listItemsResponse200', schema: { type: 'string' } },
    ])
    expect(out.includes('export const ItemsModel={listItemsQuery:t.Object(')).toBe(true)
    expect(out.includes('listItemsResponse200:t.String()')).toBe(true)
    expect(out.includes('} as const')).toBe(true)
  })

  it('imports referenced component schemas and emits them as bare identifiers', () => {
    const out = modelFile(
      'pet',
      [
        {
          name: 'response200',
          schema: { type: 'array', items: { $ref: '#/components/schemas/Pet' } },
        },
      ],
      new Set(['Pet']),
    )
    expect(out.includes("import {PetSchema} from '../../components'")).toBe(true)
    expect(out.includes('t.Array(PetSchema)')).toBe(true)
  })

  it('honors a custom schemasImportPath (e.g. tsconfig path alias)', () => {
    const out = modelFile(
      'pet',
      [{ name: 'response200', schema: { $ref: '#/components/schemas/Pet' } }],
      new Set(['Pet']),
      '@/lib/schemas',
    )
    expect(out.includes("import {PetSchema} from '@/lib/schemas'")).toBe(true)
  })

  it('skips the import when no inline schema references components', () => {
    const out = modelFile(
      'items',
      [{ name: 'listItemsQuery', schema: { type: 'string' } }],
      new Set(['Pet']),
    )
    expect(out.includes('from')).toBe(true) // elysia import
    expect(out.includes('PetSchema')).toBe(false)
  })

  it('imports each referenced schema only once, alphabetically sorted', () => {
    const out = modelFile(
      'pet',
      [
        { name: 'a', schema: { $ref: '#/components/schemas/Order' } },
        { name: 'b', schema: { $ref: '#/components/schemas/Pet' } },
        { name: 'c', schema: { $ref: '#/components/schemas/Order' } }, // duplicate
      ],
      new Set(['Pet', 'Order']),
    )
    expect(out.includes("import {OrderSchema,PetSchema} from '../../components'")).toBe(true)
  })

  it('capitalizes the tag for the Model class name', () => {
    const out = modelFile('healthz', [])
    expect(out.includes('export const HealthzModel=')).toBe(true)
    expect(out.includes('export type HealthzModel=')).toBe(true)
  })

  it('prefixes a leading-digit tag so the Model identifier is valid', () => {
    expect(modelFile('1', [])).toBe(
      '\nexport const _1Model={} as const\n\nexport type _1Model=typeof _1Model\n',
    )
  })

  // A delimited array decodes its elements with TypeBox's `Value`, which the file then imports.
  it('imports Value when a schema decodes with it', () => {
    expect(
      modelFile('items', [
        {
          name: 'listQuery',
          schema: {
            type: 'object',
            properties: { ids: { type: 'array', items: { type: 'integer' } } },
          },
          context: { parameterLocation: 'query', delimitedProperties: { ids: '|' } },
        },
      ]),
    ).toContain(`import {Value} from '@sinclair/typebox/value'`)
  })

  it('imports Value when a number of a union leaves its value to the branches after it', () => {
    const q: Schema = {
      oneOf: [
        { type: 'number', maximum: 1 },
        { type: 'number', minimum: 9 },
      ],
    }
    const schema: Schema = { type: 'object', properties: { q } }
    const valueImport = `import {Value} from '@sinclair/typebox/value'`
    const context = { parameterLocation: 'query' } as const
    expect(modelFile('items', [{ name: 'listQuery', schema, context }])).toContain(valueImport)
    expect(modelFile('items', [{ name: 'itemBody', schema }])).not.toContain(valueImport)
  })

  it('imports Value when a schema checks another with it', () => {
    const schema: Schema = {
      type: 'object',
      dependentSchemas: { a: { type: 'object', required: ['b'] } },
      'x-dependentSchemas-message': 'a needs b',
    }
    expect(modelFile('items', [{ name: 'itemBody', schema }])).toContain(
      `import {Value} from '@sinclair/typebox/value'`,
    )
  })

  it('takes none for a body that may be left out, and fills in the defaults of one that is sent', () => {
    const schema: Schema = {
      type: 'object',
      required: ['title'],
      properties: { title: { type: 'string' }, size: { type: 'integer', default: 10 } },
    }
    const item: Schema = { $ref: '#/components/schemas/Item' }
    const code = modelFile(
      'items',
      [
        { name: 'createBody', schema, optional: { defaults: ['"size":10'] } },
        { name: 'updateBody', schema: item, optional: { defaults: [] } },
        { name: 'replaceBody', schema: item },
      ],
      new Set(['Item']),
    )
    expect(code).toContain(
      `import {t,ValidationError,type TSchema,type UnwrapSchema} from 'elysia'\n`,
    )
    expect(code).toContain(
      `const optional=<T extends TSchema>(body:T)=>t.Union([body,t.Undefined()],{error:({found}:{found?:unknown})=>new ValidationError('body',body,found).message})\n`,
    )
    expect(code).toContain(
      `createBody:t.Transform(optional(t.Object({"title":t.String(),"size":t.Optional(t.Integer({maximum:9007199254740991,default:10}))}))).Decode((v):typeof v=>v&&{"size":10,...v}).Encode((v)=>v),updateBody:optional(ItemSchema),replaceBody:ItemSchema}`,
    )
    expect(modelFile('items', [{ name: 'createBody', schema }])).not.toContain('optional')
  })
})
