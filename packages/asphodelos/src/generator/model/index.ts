import { collectSchemaRefs } from '../../helper/schema.js'
import { readonly } from '../../helper/typebox.js'
import type { Schema } from '../../openapi/index.js'
import { pascalCase } from '../../utils/index.js'
import { typebox } from '../typebox/index.js'
import type { TypeboxCtx } from '../typebox/index.js'

type ModelSchema = {
  readonly name: string
  readonly schema: Schema
  readonly context?: TypeboxCtx
  /** For a body that may be left out: what its properties have by default. */
  readonly optional?: { readonly defaults: readonly string[] } | undefined
}

// A `t.Optional` body would take `{}` for one that lacks a property, and the error of a choice says
// nothing of the value.
const OPTIONAL = `/** A body that may be left out, with the errors of the body itself. */
const optional=<T extends TSchema>(body:T)=>t.Union([body,t.Undefined()],{error:({found}:{found?:unknown})=>new ValidationError('body',body,found).message})
`

function codeOf({ schema, context, optional }: ModelSchema, readonlyMode?: boolean) {
  const code = readonly(typebox(schema, context), readonlyMode)
  if (!optional) return code
  const { defaults } = optional
  // The type stays that of the body, as Eden asks a client for what the type requires.
  return defaults.length === 0
    ? `optional(${code})`
    : `t.Transform(optional(${code})).Decode((v):typeof v=>v&&{${defaults.join(',')},...v}).Encode((v)=>v)`
}

export function modelFile(
  tag: string,
  schemas: readonly ModelSchema[],
  componentNames: ReadonlySet<string> = new Set(),
  schemasImportPath = '../../components',
  readonlyMode?: boolean,
) {
  const className = `${pascalCase(tag)}Model`
  const referenced = new Set<string>()
  for (const { schema } of schemas) {
    for (const ref of collectSchemaRefs(schema)) {
      if (componentNames.has(ref)) referenced.add(ref)
    }
  }
  const importedIdents = [...referenced].toSorted().map((n) => `${pascalCase(n)}Schema`)
  const componentImport =
    importedIdents.length > 0
      ? `import {${importedIdents.join(',')}} from '${schemasImportPath}'\n`
      : ''
  const entries = schemas.map((one) => `${one.name}:${codeOf(one, readonlyMode)}`).join(',')
  if (entries === '') {
    return `${componentImport}
export const ${className}={} as const

export type ${className}=typeof ${className}
`
  }
  // A delimited array decodes its elements, and a dependent schema is checked, with TypeBox's
  // `Value`, a peer dependency of Elysia.
  const valueImport = /\bValue\.(?:Check|Decode)\(/u.test(entries)
    ? `import {Value} from '@sinclair/typebox/value'\n`
    : ''
  const hasOptional = schemas.some(({ optional }) => optional !== undefined)
  const elysiaImport = hasOptional
    ? `import {t,ValidationError,type TSchema,type UnwrapSchema} from 'elysia'`
    : `import {t,type UnwrapSchema} from 'elysia'`
  return `${elysiaImport}
${valueImport}${componentImport}
${hasOptional ? `${OPTIONAL}\n` : ''}export const ${className}={${entries}} as const

export type ${className}={[k in keyof typeof ${className}]:UnwrapSchema<(typeof ${className})[k]>}
`
}
