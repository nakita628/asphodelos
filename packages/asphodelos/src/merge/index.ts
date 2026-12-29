import type { ImportDeclaration, Statement } from 'oxc-parser'

import { statementKey } from './statement-key.js'
import { parseSource, statementText, textOf } from './syntax.js'
import type { Source } from './syntax.js'

function isImport(statement: Statement): statement is ImportDeclaration {
  return statement.type === 'ImportDeclaration'
}

/** The names an import binds as the generated file would claim them: `a` in `{ a as b }`. */
function importedNames(source: Source, declaration: ImportDeclaration) {
  return declaration.specifiers.map((specifier) =>
    specifier.type === 'ImportSpecifier'
      ? textOf(source.code, specifier.imported)
      : specifier.local.name,
  )
}

/**
 * An import that only the existing file has, without the names that the generated file now takes from
 * another module; nothing where none is left.
 */
function unclaimed(source: Source, declaration: ImportDeclaration, claimed: ReadonlySet<string>) {
  const { specifiers, importKind } = declaration
  const named = specifiers.filter((specifier) => specifier.type === 'ImportSpecifier')
  const def = specifiers.find((specifier) => specifier.type === 'ImportDefaultSpecifier')
  const ns = specifiers.find((specifier) => specifier.type === 'ImportNamespaceSpecifier')
  const survivingNamed = named.filter(
    (specifier) => !claimed.has(textOf(source.code, specifier.imported)),
  )
  const defClaimed = def ? claimed.has(def.local.name) : false
  const nsClaimed = ns ? claimed.has(ns.local.name) : false
  if (survivingNamed.length === named.length && !defClaimed && !nsClaimed) {
    return [textOf(source.code, declaration)]
  }
  const clauseParts = [
    def && !defClaimed ? def.local.name : '',
    ns && !nsClaimed ? `* as ${ns.local.name}` : '',
    survivingNamed.length > 0
      ? `{${survivingNamed.map((specifier) => textOf(source.code, specifier)).join(',')}}`
      : '',
  ].filter(Boolean)
  if (clauseParts.length === 0) return []
  const keyword = importKind === 'type' ? 'import type' : 'import'
  return [`${keyword} ${clauseParts.join(',')} from '${declaration.source.value}'`]
}

/**
 * The import block of the merged file: every import of the generated file, then every import only
 * the existing file has, in that order. The existing file's imports win for a module both import,
 * all that it has of it, and an existing import whose names the generated file now takes from
 * another module is pruned of those names, or dropped when nothing is left.
 */
function mergeImports(existing: Source, generated: Source) {
  const generatedImports = generated.program.body.filter(isImport)
  const existingImports = existing.program.body.filter(isImport)
  const claimed = new Set(
    generatedImports.flatMap((declaration) => importedNames(generated, declaration)),
  )
  const generatedSpecs = new Set(generatedImports.map(({ source }) => source.value))
  const fromGenerated = generatedImports.flatMap((declaration) => {
    const own = existingImports.filter(({ source }) => source.value === declaration.source.value)
    if (own.length === 0) return [textOf(generated.code, declaration)]
    return own.map((one) => textOf(existing.code, one))
  })
  const fromExistingOnly = existingImports
    .filter(({ source }) => !generatedSpecs.has(source.value))
    .flatMap((declaration) => unclaimed(existing, declaration, claimed))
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
