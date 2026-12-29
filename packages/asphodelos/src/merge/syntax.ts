import { parseSync } from 'oxc-parser'
import type { Comment, Declaration, Program, Span, Statement } from 'oxc-parser'

/**
 * A parsed module, read for positions, names and kinds only: every piece of text that is kept or
 * moved is sliced from `code` by a node's span, so that what is written back is the source as the
 * user wrote it, comments and formatting included.
 *
 * `errors` is what stopped the parser. A module that does not parse comes back with an empty tree
 * — the parser recovers nothing past a syntax error — in which every statement looks missing, so a
 * caller that reads a file a hand edit may have broken asks for the errors and leaves such a file
 * alone.
 */
export type Source = {
  readonly code: string
  readonly program: Program
  readonly comments: readonly Comment[]
  readonly errors: readonly string[]
}

export function parseSource(code: string): Source {
  // oxlint-disable-next-line node/no-sync -- parses a string in memory; there is no I/O to block on
  const { program, comments, errors } = parseSync('module.ts', code, {
    lang: 'ts',
    sourceType: 'module',
  })
  return { code, program, comments, errors: errors.map((error) => error.message) }
}

export function textOf(code: string, node: Span) {
  return code.slice(node.start, node.end)
}

/**
 * A top-level statement with its `export` taken off: `export const x = …` is the variable
 * declaration, `export default class X {}` the class. Any other statement is itself.
 */
export function declarationOf(statement: Statement): Declaration | Statement {
  if (statement.type === 'ExportNamedDeclaration' && statement.declaration !== null) {
    return statement.declaration
  }
  if (
    statement.type === 'ExportDefaultDeclaration' &&
    (statement.declaration.type === 'FunctionDeclaration' ||
      statement.declaration.type === 'ClassDeclaration')
  ) {
    return statement.declaration
  }
  return statement
}

/** Where the statement at `index` ends, with the comment that trails it on its line. */
export function endOf({ code, comments, program }: Source, index: number) {
  const end = program.body[index]?.end ?? 0
  const next = program.body[index + 1]?.start ?? code.length
  const trailing = comments.findLast(
    (comment) =>
      comment.start >= end && comment.end <= next && !code.slice(end, comment.start).includes('\n'),
  )
  return trailing?.end ?? end
}

/** The text of the statement at `index`, with the comments above it and the one that trails it. */
export function statementText(source: Source, index: number) {
  const start = index === 0 ? 0 : endOf(source, index - 1)
  return source.code.slice(start, endOf(source, index)).trim()
}

/** A change of a file: what it has from `start` to `end` becomes `text`. */
export type Edit = { readonly start: number; readonly end: number; readonly text: string }

/** Whether a text ends in front of `rest`, which would go on with it on its line or with a `[`. */
function isEndedBy(rest: string) {
  return rest.trim() === '' || (/^[^\S\n]*\n/u.test(rest) && !/^\s*[[(`]/u.test(rest))
}

/** The change that puts `text` below the statement at `index`, or on top of the file for `-1`. */
export function below(source: Source, index: number, text: string): Edit {
  const { code, program } = source
  const isTop = index === -1
  const at = isTop ? (program.hashbang?.end ?? 0) : endOf(source, index)
  const after = isTop ? '\n\n' : ''
  const end = isEndedBy(`${after}${code.slice(at)}`) ? '' : ';'
  return { start: at, end: at, text: `${at === 0 ? '' : '\n'}${text}${end}${after}` }
}

/** `code` with the `edits` made, those at one place in the order they are listed in. */
export function withEdits(code: string, edits: readonly Edit[]) {
  const sorted = edits.toSorted((one, other) => one.start - other.start)
  const pieces = sorted.map(
    ({ start, text }, index) => `${code.slice(sorted[index - 1]?.end ?? 0, start)}${text}`,
  )
  return `${pieces.join('')}${code.slice(sorted.at(-1)?.end ?? 0)}`
}
