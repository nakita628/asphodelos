import { collectSchemaRefs } from '../../helper/schema.js'
import { readonly } from '../../helper/typebox.js'
import type { Schema } from '../../openapi/index.js'
import { pascalCase } from '../../utils/index.js'
import { typebox } from '../typebox/index.js'
import type { TypeboxCtx } from '../typebox/index.js'

export function modelFile(
  tag: string,
  schemas: readonly { name: string; schema: Schema; context?: TypeboxCtx }[],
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
  const entries = schemas
    .map(
      ({ name, schema, context }) => `${name}:${readonly(typebox(schema, context), readonlyMode)}`,
    )
    .join(',')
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
  const elysiaImport = /\bnew ValidationError\(/u.test(entries) ? 't,ValidationError' : 't'
  return `import {${elysiaImport},type UnwrapSchema} from 'elysia'
${valueImport}${componentImport}
export const ${className}={${entries}} as const

export type ${className}={[k in keyof typeof ${className}]:UnwrapSchema<(typeof ${className})[k]>}
`
}
