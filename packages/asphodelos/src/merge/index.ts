import type { ImportDeclaration, Statement } from 'oxc-parser'

import { statementKey } from './statement-key.js'
import { parseSource, statementText, textOf } from './syntax.js'
import type { Source } from './syntax.js'

function isImport(statement: Statement): statement is ImportDeclaration {
  return statement.type === 'ImportDeclaration'
}

/**
 * An import of the existing file without the names that an import new in the file binds; nothing
 * where none is left.
 */
function unclaimed(source: Source, declaration: ImportDeclaration, claimed: ReadonlySet<string>) {
  const { specifiers, importKind } = declaration
  const surviving = specifiers.filter(({ local }) => !claimed.has(local.name))
  if (surviving.length === specifiers.length) return [textOf(source.code, declaration)]
  if (surviving.length === 0) return []
  const texts = surviving.map((specifier) => textOf(source.code, specifier))
  const named = texts.filter((_, index) => surviving[index]?.type === 'ImportSpecifier')
  const clauses = [
    ...texts.filter((_, index) => surviving[index]?.type !== 'ImportSpecifier'),
    ...(named.length > 0 ? [`{${named.join(',')}}`] : []),
  ]
  const keyword = importKind === 'type' ? 'import type' : 'import'
  return [`${keyword} ${clauses.join(',')} from '${declaration.source.value}'`]
}

/**
 * The import block of the merged file: every import of the generated file, then every import only
 * the existing file has, in that order. The existing file's imports win for a module both import,
 * all that it has of it. Of a name that the generated file now takes from a module new in the file,
 * an existing import is pruned, and dropped when nothing is left.
 */
function mergeImports(existing: Source, generated: Source) {
  const generatedImports = generated.program.body.filter(isImport)
  const existingImports = existing.program.body.filter(isImport)
  const known = new Set(existingImports.map(({ source }) => source.value))
  const claimed = new Set(
    generatedImports.flatMap(({ source, specifiers }) =>
      known.has(source.value) ? [] : specifiers.map(({ local }) => local.name),
    ),
  )
  const kept = (declaration: ImportDeclaration) => unclaimed(existing, declaration, claimed)
  const fromGenerated = generatedImports.flatMap((declaration) => {
    const spec = declaration.source.value
    const own = existingImports.filter(({ source }) => source.value === spec).flatMap(kept)
    return own.length > 0 ? own : [textOf(generated.code, declaration)]
  })
  const generatedSpecs = new Set(generatedImports.map(({ source }) => source.value))
  const fromExistingOnly = existingImports
    .filter(({ source }) => !generatedSpecs.has(source.value))
    .flatMap(kept)
  return [...new Set([...fromGenerated, ...fromExistingOnly])]
}

/** Every top-level statement that is not an import, with its key and its text. */
function keyedStatements(source: Source) {
  return source.program.body.flatMap((statement, index) =>
    isImport(statement)
      ? []
      : [{ key: statementKey(source.code, statement), text: statementText(source, index) }],
  )
}

/**
 * Merges the code the generator produced into what is already on disk, so that regenerating never
 * discards the user's work.
 *
 * Imports are merged into one block (see `mergeImports`). Every other top-level statement is matched by its
 * `statementKey`: a statement in both files is taken from the existing one, a generated statement
 * the existing file lacks is added in the generator's order, and an existing statement the
 * generator no longer emits is kept after them. The exception is an `expr:` statement, a bare call
 * such as the startup `console.log`: it is emitted only when the existing file holds no statement
 * at all, so that deleting it is an edit that lasts.
 *
 * Text is sliced from the source rather than printed from the tree, so the user's comments and
 * formatting come through unchanged. An existing file that does not parse is returned exactly as
 * it is: its tree is empty, and a merge against it would write the generated code over the edit
 * that broke it.
 */
export function mergeSource(existing: string, generated: string) {
  const existingSource = parseSource(existing)
  if (existingSource.errors.length > 0) return existing
  const generatedSource = parseSource(generated)
  const existingStmts = keyedStatements(existingSource)
  const generatedStmts = keyedStatements(generatedSource)
  const existingByKey = new Map<string, string>()
  for (const { key, text } of existingStmts) {
    if (key !== null) existingByKey.set(key, text)
  }
  const usedExistingKeys = new Set<string>()
  const isFirstEmit = existingStmts.length === 0
  const fromGenerated = generatedStmts.flatMap(({ key, text }) => {
    const existingText = key === null ? undefined : existingByKey.get(key)
    if (key !== null && existingText !== undefined) {
      usedExistingKeys.add(key)
      return [existingText]
    }
    if (!isFirstEmit && key?.startsWith('expr:')) return []
    return [text]
  })
  const fromExistingOnly = existingStmts
    .filter(({ key }) => key === null || !usedExistingKeys.has(key))
    .map(({ text }) => text)
  return [
    mergeImports(existingSource, generatedSource).join('\n'),
    '',
    [...fromGenerated, ...fromExistingOnly].join('\n\n'),
    '',
  ].join('\n')
}
