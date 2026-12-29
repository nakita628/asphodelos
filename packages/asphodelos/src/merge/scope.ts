import path from 'node:path'

import type { Node, Statement } from 'oxc-parser'

import { namesIn } from './node.js'
import { declarationOf, textOf } from './syntax.js'
import type { Source } from './syntax.js'

/** A file of the user, without a `source` where it is not found or does not parse. */
export type File = { readonly path: string; readonly source?: Source }

/** What the files of the user are looked up in. */
export type Project = {
  /** Those that the app is made of, by what an import of one leads to. */
  readonly files: ReadonlyMap<string, File>
  /** The directory that the front of an import stands for, `@/` that of the app entry. */
  readonly aliases: ReadonlyMap<string, string>
  /** The generated code of each module, by what an import of it leads to. */
  readonly modules: ReadonlyMap<string, string>
  /** The constants of the components of the document, and what the modules import them by. */
  readonly components: { readonly from: string; readonly names: ReadonlySet<string> }
}

/** What tells where an import leads to, and what the document has. */
export type Roots = Omit<Project, 'files'>

/** Code with the file that it is in. */
export type Code = { readonly file: File; readonly node: Node }

/** What an import binds: `name` of the module `from`, `*` for all of it. */
type Imported = { readonly name: string; readonly from: string }

/** A file as an import names it, without its ending: `items/index.ts` and `items` are one. */
export function moduleOf(file: string) {
  return file.replace(/(?:\.d)?\.[cm]?[jt]sx?$/u, '').replace(/[/\\]index$/u, '')
}

/** What an import leads to, `undefined` for a package. */
export function targetOf(from: string, file: string, { aliases, modules }: Roots) {
  const [front = '', directory] = [...aliases].find(([one]) => from.startsWith(one)) ?? []
  const isRelative = /^\.\.?(?:\/|$)/u.test(from)
  if (isRelative || directory !== undefined) {
    const target = path.resolve(directory ?? path.dirname(file), from.slice(front.length))
    // A path of the document may make a module that is called `index`.
    return modules.has(target) ? target : moduleOf(target)
  }
  // `$lib/api` is no name of a package, so it is a file, wherever that is.
  return /^@?\w/u.test(from) ? undefined : from
}

const IMPORTS = new WeakMap<Source, ReadonlyMap<string, Imported>>()

/** The names that a file imports as values, read once for each. */
export function importsOf(source: Source): ReadonlyMap<string, Imported> {
  const known = IMPORTS.get(source)
  if (known) return known
  const entries = source.program.body.flatMap((statement) => {
    if (statement.type !== 'ImportDeclaration' || statement.importKind === 'type') return []
    return statement.specifiers.flatMap((specifier): readonly (readonly [string, Imported])[] => {
      const isNamed = specifier.type === 'ImportSpecifier'
      if (isNamed && specifier.importKind === 'type') return []
      const other = specifier.type === 'ImportNamespaceSpecifier' ? '*' : 'default'
      const name = isNamed ? textOf(source.code, specifier.imported) : other
      return [[specifier.local.name, { name, from: statement.source.value }]]
    })
  })
  const imports = new Map(entries)
  IMPORTS.set(source, imports)
  return imports
}

/** The names that a statement declares, each with the code that it is. */
export function declarationsIn(statement: Statement) {
  const node = declarationOf(statement)
  if (node.type === 'VariableDeclaration') {
    return node.declarations.flatMap(({ id, init }) =>
      namesIn(id).map((name): readonly [string, Node] => [name, init ?? id]),
    )
  }
  const isNamed = node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration'
  return isNamed && node.id ? [[node.id.name, node] as const] : []
}

/** The names that a file has for values of its own, also those that it only exports them as. */
export function namesOf({ program }: Source): ReadonlySet<string> {
  const names = program.body.flatMap((statement) =>
    statement.type === 'ExportNamedDeclaration' && statement.declaration === null
      ? statement.specifiers.flatMap(({ exported }) => namesIn(exported))
      : declarationsIn(statement).map(([name]) => name),
  )
  return new Set(names)
}

/** What a name of a file's own is, `undefined` where the file does not declare it. */
export function declaredAs({ program }: Source, name: string) {
  return program.body.flatMap(declarationsIn).find(([one]) => one === name)?.[1]
}

/** What a name stands for: code, or an import that leads to no file that can be read. */
export type Found = Code | { readonly unread: string }

/** A project with what its imports led to so far. */
type Look = Project & { readonly reached: Set<string> }

/** What a statement of a file exports as `name` that it does not declare. */
function passedOn(
  look: Look,
  file: File,
  { code, statement, name }: { code: string; statement: Statement; name: string },
  trail: readonly string[],
): Found | undefined {
  if (statement.type === 'ExportDefaultDeclaration') {
    return name === 'default' ? { file, node: statement.declaration } : undefined
  }
  if (statement.type === 'ExportAllDeclaration') {
    const own = statement.exported ? textOf(code, statement.exported) : undefined
    if (own !== undefined && own !== name) return undefined
    const from = statement.source.value
    return lookInto(look, file, { name: own === undefined ? name : '*', from }, trail)
  }
  if (statement.type !== 'ExportNamedDeclaration') return undefined
  const specifier = statement.specifiers.find(({ exported }) => textOf(code, exported) === name)
  if (!specifier) return undefined
  const local = textOf(code, specifier.local)
  return statement.source
    ? lookInto(look, file, { name: local, from: statement.source.value }, trail)
    : lookUp(look, file, local, trail)
}

/** What a file exports as `name`, `*` for all of it, `undefined` where it does not. */
export function exportOf(
  look: Look,
  file: File,
  name: string,
  trail: readonly string[] = [],
): Found | undefined {
  const { source } = file
  if (!source) return undefined
  const own = name === '*' ? source.program : declaredAs(source, name)
  if (own) return { file, node: own }
  for (const statement of source.program.body) {
    const found = passedOn(look, file, { code: source.code, statement, name }, trail)
    if (found) return found
  }
  return undefined
}

/** Whether an import seems to be one of data, which mounts nothing: `../package.json`. */
export function isData(from: string) {
  return /\.(?:jsonc?|json5|toml|ya?ml|txt|md|html?|css|sql|svg|png|jpe?g|gif|webp|ico|wasm|node)$/iu.test(
    from,
  )
}

/** What an import binds, `undefined` where that is of a package or not exported. */
export function lookInto(
  look: Look,
  file: File,
  { name, from }: Imported,
  trail: readonly string[] = [],
): Found | undefined {
  const target = targetOf(from, file.path, look)
  const step = `${name} ${target}`
  if (target === undefined || trail.includes(step)) return undefined
  const other = look.files.get(target)
  // `api.node.ts` is code all the same.
  if (isData(from) && !other) return undefined
  look.reached.add(target)
  if (other?.source) return exportOf(look, other, name, [...trail, step])
  // A module that this run writes has nothing of the user yet.
  return !other && look.modules.has(target) ? undefined : { unread: from }
}

/** What a name of a file stands for, `undefined` where that is of a package or declared nowhere. */
export function lookUp(
  look: Look,
  file: File,
  name: string,
  trail: readonly string[] = [],
): Found | undefined {
  const own = file.source && declaredAs(file.source, name)
  if (own) return { file, node: own }
  const imported = file.source && importsOf(file.source).get(name)
  if (!imported) return undefined
  // A name that the other file does not seem to export may be anything in it.
  return (
    lookInto(look, file, imported, trail) ?? lookInto(look, file, { ...imported, name: '*' }, trail)
  )
}
