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
  /** Whether it is a body that may be left out. */
  readonly isOptional?: boolean
}

// A `t.Optional` body would take `{}` for one that lacks a property. In a union Elysia fills in no
// default, and says nothing of what is wrong. The type stays that of the body, as Eden asks a client
// for what the type requires.
const OPTIONAL = `/** A body that may be left out. One that is sent gets its defaults, and the errors of its own schema. */
const optional=<T extends Body>(body:T)=>{
const given:{[name:string]:unknown}={}
const properties:{[name:string]:Body}={...body.properties}
for(const [name,one] of Object.entries(properties)){const value=Value.Default(one,[body],undefined);if(value===undefined||!Value.Check(one,[body],value))continue;given[name]=Value.Decode(one,[body],value);properties[name]=t.Optional(one)}
const isFilled=Object.keys(given).length>0
const sent:T=isFilled?Object.assign({...body,required:[]},t.Object(properties)):body
return t.Transform(t.Union([sent,t.Undefined()],{error:({found}:{found?:unknown},validator)=>{throw new ValidationError('body',validator['schema'].anyOf[0],found)}})).Decode((v):typeof v=>isFilled&&v&&typeof v==='object'&&!Array.isArray(v)?{...given,...v}:v).Encode((v)=>v)
}
`

function codeOf({ schema, context, isOptional }: ModelSchema, readonlyMode?: boolean) {
  const code = readonly(typebox(schema, context), readonlyMode)
  return isOptional ? `optional(${code})` : code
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
  const hasOptional = schemas.some(({ isOptional }) => isOptional)
  const valueImport =
    hasOptional || /\bValue\.(?:Check|Decode)\(/u.test(entries)
      ? `import {Value} from '@sinclair/typebox/value'\n`
      : ''
  // The const of a component may be a `TSchema` too.
  const elysiaImport = hasOptional
    ? `import {t,ValidationError,type TSchema as Body,type UnwrapSchema} from 'elysia'`
    : `import {t,type UnwrapSchema} from 'elysia'`
  return `${elysiaImport}
${valueImport}${componentImport}
${hasOptional ? `${OPTIONAL}\n` : ''}export const ${className}={${entries}} as const

export type ${className}={[k in keyof typeof ${className}]:UnwrapSchema<(typeof ${className})[k]>}
`
}
