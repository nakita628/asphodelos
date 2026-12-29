import type { ImportDeclaration, ImportDeclarationSpecifier, Statement } from 'oxc-parser'

import { NO_SURROUNDINGS } from './call.js'
import type { Surroundings } from './call.js'
import { loadedIn } from './chain.js'
import { rewriteBraces } from './object.js'
import { warnOfGone } from './outcome.js'
import { importsOf, namesOf, targetOf } from './scope.js'
import type { File, Roots } from './scope.js'
import { statementKey } from './statement-key.js'
import { below, blanked, codeEnd, parseSource, statementText, textOf, withEdits } from './syntax.js'
import type { Edit, Source } from './syntax.js'
import { editChains, isWide as tellsMore } from './update.js'

function isImport(statement: Statement): statement is ImportDeclaration {
  return statement.type === 'ImportDeclaration'
}

type Names = readonly ImportDeclarationSpecifier[]

/** An import of `names` of its own and of others, `''` where there is none. */
function importText(
  source: Source,
  declaration: ImportDeclaration,
  names: Names,
  added: readonly string[] = [],
) {
  const { specifiers, importKind, source: from, start } = declaration
  const end = codeEnd(source, declaration)
  if (names.length === specifiers.length && added.length === 0) return source.code.slice(start, end)
  const texts = names.map((specifier) => textOf(source.code, specifier))
  const named = [...texts.filter((_, index) => names[index]?.type === 'ImportSpecifier'), ...added]
  const clauses = [
    ...texts.filter((_, index) => names[index]?.type !== 'ImportSpecifier'),
    ...(named.length > 0 ? [`{${named.join(',')}}`] : []),
  ]
  if (clauses.length === 0) return ''
  const keyword = importKind === 'type' ? 'import type' : 'import'
  return `${keyword} ${clauses.join(',')} from ${source.code.slice(from.start, end)}`
}

/** The names in the braces of an import as they stand there, `undefined` where it has none. */
function bracesOf(source: Source, { specifiers, source: from, start }: ImportDeclaration) {
  const items = specifiers.filter(({ type }) => type === 'ImportSpecifier')
  const [first] = items
  if (!first) return undefined
  const front = blanked(source, start, first.start)
  const behind = blanked(source, first.start, from.start)
  return {
    items,
    nameOf: () => undefined,
    start: start + front.lastIndexOf('{'),
    end: first.start + behind.lastIndexOf('}') + 1,
  }
}

/** The changes that take the names in `claimed` out of an import and put `added` in. */
function editImport(
  source: Source,
  declaration: ImportDeclaration,
  claimed: ReadonlySet<string>,
  added: readonly string[],
): readonly Edit[] {
  const { specifiers, start } = declaration
  const kept = specifiers.filter(({ local }) => !claimed.has(local.name))
  const gone = new Set(specifiers.filter((one) => !kept.includes(one)))
  if (gone.size === 0 && added.length === 0) return []
  const braces = bracesOf(source, declaration)
  const last = braces?.items.at(-1)
  if (gone.size === 0 && last) {
    return [{ start: last.end, end: last.end, text: `,${added.join(',')}` }]
  }
  const isInBraces = [...gone].every(({ type }) => type === 'ImportSpecifier')
  if (braces && isInBraces && gone.size < braces.items.length) {
    const others = added.map((text) => ({ name: text, text }))
    return rewriteBraces(source, braces, { gone, added: others }, [])
  }
  const end = codeEnd(source, declaration)
  return [{ start, end, text: importText(source, declaration, kept, added) }]
}

function localsOf(names: Names) {
  return names.map(({ local }) => local.name)
}

/** The names that an import binds as values. */
function valuesOf({ importKind, specifiers }: ImportDeclaration) {
  const isType = (one: ImportDeclarationSpecifier) =>
    importKind === 'type' || (one.type === 'ImportSpecifier' && one.importKind === 'type')
  return localsOf(specifiers.filter((one) => !isType(one)))
}

/** Whether names can be added to an import: `import * as t from 'x'` and `import 'x'` take none. */
function isExtendable({ importKind, specifiers }: ImportDeclaration) {
  const isNamespace = specifiers.some(({ type }) => type === 'ImportNamespaceSpecifier')
  return importKind !== 'type' && specifiers.length > 0 && !isNamespace
}

/**
 * The changes of the imports. A module that only the generated file imports is added below them, and
 * the names it binds are taken out of the others. For a module both import the existing file's
 * imports win, all that it has of it, with the names added that calls new in the file read (`read`),
 * which an `import type` does not bind. A name in `unwanted` is not imported, and one in `dropped`
 * not any more.
 */
function editImports(
  existing: Source,
  generated: Source,
  { read, unwanted, dropped }: Omit<ReturnType<typeof editChains>, 'edits' | 'gone'>,
): readonly Edit[] {
  const { program } = existing
  const own = program.body.filter(isImport)
  const bound = new Set(own.flatMap(valuesOf))
  // What the existing file lacks of each: all of it where it does not import the module.
  const lacking = generated.program.body.filter(isImport).flatMap((declaration) => {
    const imports = own.filter(({ source }) => source.value === declaration.source.value)
    const names = declaration.specifiers.filter(
      ({ local: { name } }) =>
        !unwanted.has(name) && (imports.length === 0 || (read.has(name) && !bound.has(name))),
    )
    return names.length > 0 ? [{ declaration, names, target: imports.find(isExtendable) }] : []
  })
  const added = lacking.filter(({ target }) => target === undefined)
  const claimed = new Set([...lacking.flatMap(({ names }) => localsOf(names)), ...dropped])
  const rewritten = own.flatMap((declaration) => {
    const others = lacking
      .filter(({ target }) => target === declaration)
      .flatMap(({ names }) => names.map((name) => textOf(generated.code, name)))
    return editImport(existing, declaration, claimed, others)
  })
  if (added.length === 0) return rewritten
  const text = added
    .map(({ declaration, names }) => importText(generated, declaration, names))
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
 * statement at all, so that deleting it is an edit that lasts. A constant is not where the file has
 * its name for a function, an import or an export.
 */
function editStatements(existing: Source, generated: Source): readonly Edit[] {
  const own = keyedStatements(existing)
  const names = [...namesOf(existing), ...importsOf(existing).keys()]
  const declared = new Set(names.map((name) => `var:${name}`))
  const statements = keyedStatements(generated)
  const places = statements.map(
    ({ key }) => own.find((statement) => key !== null && statement.key === key)?.index,
  )
  return statements.flatMap(({ key, text }, index) => {
    const isLeft = declared.has(key ?? '') || (own.length > 0 && key?.startsWith('expr:'))
    if (places[index] !== undefined || isLeft) return []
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
 * module of its chain. Where {@link isWide} says that there is one of those, `surroundings` tell
 * whether the user has it in another file.
 *
 * An existing file that does not parse is returned exactly as it is: its tree is empty, and a merge
 * against it would write the generated code over the edit that broke it.
 */
export function mergeSource(
  existing: string,
  generated: string,
  file = 'the existing file',
  surroundings: Partial<Surroundings> = {},
) {
  const source = parseSource(existing)
  if (source.errors.length > 0) return existing
  if (source.program.body.length === 0) {
    return `${existing}${existing === '' || existing.endsWith('\n') ? '' : '\n'}${generated}`
  }
  const other = parseSource(generated)
  const around = { ...NO_SURROUNDINGS, ...surroundings }
  const { edits, gone, ...names } = editChains(source, other, file, around)
  const merged = withEdits(existing, [
    ...editImports(source, other, names),
    // A chain ends where its statement does, so that what is added to it comes in front of the next.
    ...edits,
    ...editStatements(source, other),
  ])
  warnOfGone(file, merged, gone)
  return merged
}

/** Whether a merge has to know the other files of the user, which are the `surroundings`. */
export function isWide(existing: string, generated: string, file: string, project: Roots) {
  return tellsMore(parseSource(existing), parseSource(generated), file, project)
}

/** A file of the user with its code. */
export function fileOf(path: string, code: string): File {
  const source = parseSource(code, path)
  return source.errors.length > 0 ? { path } : { path, source }
}

/** What the files that may have more of an app are imported by in one of them. */
export function importedBy({ path, source }: File, project: Roots) {
  if (!source) return []
  const imported = importsOf(source)
  const { names, files } = loadedIn(source.program)
  const all = [names.map((name) => imported.get(name)?.from), files].flat()
  const targets = all.map((from) =>
    from === undefined ? undefined : targetOf(from, path, project),
  )
  return [...new Set(targets)].filter((target) => target !== undefined)
}

export type { Surroundings } from './call.js'
export { isData, moduleOf } from './scope.js'
export type { File, Roots } from './scope.js'
export { servedBy } from './served.js'
