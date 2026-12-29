import type { ImportDeclaration, ImportDeclarationSpecifier, Statement } from 'oxc-parser'

import { statementKey } from './statement-key.js'
import { below, parseSource, statementText, textOf, withEdits } from './syntax.js'
import type { Edit, Source } from './syntax.js'
import { editChains } from './update.js'

function isImport(statement: Statement): statement is ImportDeclaration {
  return statement.type === 'ImportDeclaration'
}

function isNamed({ type }: ImportDeclarationSpecifier) {
  return type === 'ImportSpecifier'
}

/** An import without the names in `claimed` and with those in `added`, `''` where none is left. */
function importText(
  { code }: Source,
  declaration: ImportDeclaration,
  claimed: ReadonlySet<string>,
  added: readonly string[],
) {
  const { specifiers, importKind, source, start, end } = declaration
  const surviving = specifiers.filter(({ local }) => !claimed.has(local.name))
  if (surviving.length === specifiers.length && added.length === 0) return code.slice(start, end)
  const named = [...surviving.filter(isNamed).map((specifier) => textOf(code, specifier)), ...added]
  const clauses = [
    ...surviving
      .filter((specifier) => !isNamed(specifier))
      .map((specifier) => textOf(code, specifier)),
    ...(named.length > 0 ? [`{${named.join(',')}}`] : []),
  ]
  if (clauses.length === 0) return ''
  const keyword = importKind === 'type' ? 'import type' : 'import'
  return `${keyword} ${clauses.join(',')} from ${code.slice(source.start, end)}`
}

/** Whether names can be added to an import: `import * as t from 'x'` and `import 'x'` take none. */
function isExtendable({ importKind, specifiers }: ImportDeclaration) {
  const isNamespace = specifiers.some(({ type }) => type === 'ImportNamespaceSpecifier')
  return importKind !== 'type' && specifiers.length > 0 && !isNamespace
}

/**
 * The changes of the imports. A module that only the generated file imports is added below them, and
 * the names it binds are taken out of the others. For a module both import the existing file's
 * imports win, all that it has of it, with the names added that calls new in the file read (`read`).
 * A name that the file has for something else (`taken`) is not imported.
 */
function editImports(
  existing: Source,
  generated: Source,
  { read, taken }: { readonly read: ReadonlySet<string>; readonly taken: ReadonlySet<string> },
): readonly Edit[] {
  const { program } = existing
  const own = program.body.filter(isImport)
  const bound = new Set(own.flatMap(({ specifiers }) => specifiers.map(({ local }) => local.name)))
  // What the existing file lacks of each: all of it where it does not import the module.
  const lacking = generated.program.body.filter(isImport).flatMap((declaration) => {
    const { source, specifiers } = declaration
    const imports = own.filter((one) => one.source.value === source.value)
    const isLacking = ({ local }: ImportDeclarationSpecifier) =>
      !taken.has(local.name) &&
      (imports.length === 0 || (read.has(local.name) && !bound.has(local.name)))
    const names = specifiers.filter(isLacking)
    return names.length > 0 ? [{ declaration, names, target: imports.find(isExtendable) }] : []
  })
  const added = lacking.filter(({ target }) => target === undefined)
  const claimed = new Set(added.flatMap(({ names }) => names.map(({ local }) => local.name)))
  const rewritten = own.flatMap((declaration) => {
    const names = lacking
      .filter(({ target }) => target === declaration)
      .flatMap((one) => one.names.map((name) => textOf(generated.code, name)))
    const { start, end } = declaration
    const text = importText(existing, declaration, claimed, names)
    return text === existing.code.slice(start, end) ? [] : [{ start, end, text }]
  })
  if (added.length === 0) return rewritten
  const text = added
    .map(({ declaration, names }) => {
      const others = declaration.specifiers.filter((specifier) => !names.includes(specifier))
      return importText(generated, declaration, new Set(others.map(({ local }) => local.name)), [])
    })
    .join('\n')
  return [...rewritten, below(existing, program.body.findLastIndex(isImport), text)]
}

/** Every top-level statement that is not an import, with its key and its text. */
function keyedStatements(source: Source) {
  return source.program.body.flatMap((statement, index) =>
    isImport(statement)
      ? []
      : [{ key: statementKey(source.code, statement), text: statementText(source, index), index }],
  )
}

/**
 * The generated statements that the existing file lacks, by their `statementKey`, each in front of
 * the one that follows it in the generated file, or else behind the one before it. A lone one goes
 * below the imports, which are all that it reads, as the file may read it further down. An `expr:`
 * statement, a bare call such as the startup `console.log`, is added only where the file holds no
 * statement at all, so that deleting it is an edit that lasts.
 */
function editStatements(existing: Source, generated: Source): readonly Edit[] {
  const own = keyedStatements(existing)
  const statements = keyedStatements(generated)
  const places = statements.map(
    ({ key }) => own.find((statement) => key !== null && statement.key === key)?.index,
  )
  return statements.flatMap(({ key, text }, index) => {
    if (places[index] !== undefined || (own.length > 0 && key?.startsWith('expr:'))) return []
    const next = places.slice(index + 1).find((place) => place !== undefined)
    const previous = places.slice(0, index).findLast((place) => place !== undefined)
    const imports = existing.program.body.findLastIndex(isImport)
    const place = next === undefined ? (previous ?? imports) : next - 1
    return [below(existing, place, place === -1 ? text : `\n${text}`)]
  })
}

/**
 * Merges the code the generator produced into what is already on disk, so that regenerating never
 * discards the user's work: the file stays as it is, comments, formatting and order included, but
 * for what only the generated file has, which is added: an import, a statement, and a route or a
 * module of its chain.
 *
 * An existing file that does not parse is returned exactly as it is: its tree is empty, and a merge
 * against it would write the generated code over the edit that broke it.
 */
export function mergeSource(existing: string, generated: string, file = 'the existing file') {
  const source = parseSource(existing)
  if (source.errors.length > 0) return existing
  if (source.program.body.length === 0) {
    return `${existing}${existing === '' || existing.endsWith('\n') ? '' : '\n'}${generated}`
  }
  const other = parseSource(generated)
  const { edits, ...names } = editChains(source, other, file)
  return withEdits(existing, [
    ...editImports(source, other, names),
    ...editStatements(source, other),
    ...edits,
  ])
}
