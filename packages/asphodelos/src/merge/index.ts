import type { ImportDeclaration, Statement } from 'oxc-parser'

import { statementKey } from './statement-key.js'
import { below, codeEnd, parseSource, statementText, textOf, withEdits } from './syntax.js'
import type { Edit, Source } from './syntax.js'

function isImport(statement: Statement): statement is ImportDeclaration {
  return statement.type === 'ImportDeclaration'
}

/** The change that takes the names in `claimed` out of an import, all of it where none is left. */
function withoutNames(
  source: Source,
  declaration: ImportDeclaration,
  claimed: ReadonlySet<string>,
): readonly Edit[] {
  const { specifiers, importKind, source: from, start } = declaration
  const surviving = specifiers.filter(({ local }) => !claimed.has(local.name))
  if (surviving.length === specifiers.length) return []
  const end = codeEnd(source, declaration)
  if (surviving.length === 0) return [{ start, end, text: '' }]
  const texts = surviving.map((specifier) => textOf(source.code, specifier))
  const named = texts.filter((_, index) => surviving[index]?.type === 'ImportSpecifier')
  const clauses = [
    ...texts.filter((_, index) => surviving[index]?.type !== 'ImportSpecifier'),
    ...(named.length > 0 ? [`{${named.join(',')}}`] : []),
  ]
  const keyword = importKind === 'type' ? 'import type' : 'import'
  const text = `${keyword} ${clauses.join(',')} from ${source.code.slice(from.start, end)}`
  return [{ start, end, text }]
}

function namesOf(declarations: readonly ImportDeclaration[]) {
  return new Set(
    declarations.flatMap(({ specifiers }) => specifiers.map(({ local }) => local.name)),
  )
}

/** The imports of modules that the file has none of, or none that keeps a name when they come in. */
function missingImports(
  own: readonly ImportDeclaration[],
  generated: readonly ImportDeclaration[],
): readonly ImportDeclaration[] {
  const known = new Set(own.map(({ source }) => source.value))
  const missing = generated.filter(({ source }) => !known.has(source.value))
  const claimed = namesOf(missing)
  const left = own.filter(
    ({ specifiers }) =>
      specifiers.length === 0 || specifiers.some(({ local }) => !claimed.has(local.name)),
  )
  return left.length === own.length ? missing : missingImports(left, generated)
}

/**
 * The changes of the imports. A module that only the generated file imports is added below them, and
 * the names it binds are taken out of the others. For a module both import the existing file's
 * imports win, all that it has of it.
 */
function editImports(existing: Source, generated: Source): readonly Edit[] {
  const { program } = existing
  const own = program.body.filter(isImport)
  const added = missingImports(own, generated.program.body.filter(isImport))
  if (added.length === 0) return []
  const claimed = namesOf(added)
  const pruned = own.flatMap((declaration) => withoutNames(existing, declaration, claimed))
  const text = added.map((declaration) => textOf(generated.code, declaration)).join('\n')
  return [...pruned, below(existing, program.body.findLastIndex(isImport), text)]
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
 * for the imports and the statements that only the generated file has, which are added.
 *
 * An existing file that does not parse is returned exactly as it is: its tree is empty, and a merge
 * against it would write the generated code over the edit that broke it.
 */
export function mergeSource(existing: string, generated: string) {
  const source = parseSource(existing)
  if (source.errors.length > 0) return existing
  if (source.program.body.length === 0) {
    return `${existing}${existing === '' || existing.endsWith('\n') ? '' : '\n'}${generated}`
  }
  const other = parseSource(generated)
  return withEdits(existing, [...editImports(source, other), ...editStatements(source, other)])
}
