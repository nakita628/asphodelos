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

/** Parses a module as TypeScript, one whose `file` ends like it with JSX. */
export function parseSource(code: string, file = 'module.ts'): Source {
  // oxlint-disable-next-line node/no-sync -- parses a string in memory; there is no I/O to block on
  const { program, comments, errors } = parseSync(file, code, {
    lang: file.endsWith('x') ? 'tsx' : 'ts',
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

/** The code between two places with blanks for its comments, so that every character stays where it is. */
export function blanked({ code, comments }: Source, start: number, end: number) {
  return comments
    .filter((comment) => comment.start >= start && comment.end <= end)
    .reduce(
      (text, comment) =>
        `${text.slice(0, comment.start - start)}${' '.repeat(comment.end - comment.start)}${text.slice(comment.end - start)}`,
      code.slice(start, end),
    )
}

/**
 * Where the code of a statement ends. Code that is written without semicolons has one in front of a
 * `(` or a `[`, which the parser takes for the end of the statement above.
 */
export function codeEnd(source: Source, { start, end }: Span) {
  const { code } = source
  if (code[end - 1] !== ';') return end
  const last = start + blanked(source, start, end - 1).trimEnd().length
  return code.slice(last, end).includes('\n') ? last : end
}

/** Where the statement at `index` ends, with the comment that trails it on its line. */
function endOf(source: Source, index: number) {
  const { code, comments, program } = source
  const statement = program.body[index]
  const end = statement ? codeEnd(source, statement) : 0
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

/** The change that puts `text` below the statement at `index`, or on top of the file for `-1`. */
export function below(source: Source, index: number, text: string): Edit {
  const { code, program } = source
  const isTop = index === -1
  const at = isTop ? (program.hashbang?.end ?? 0) : endOf(source, index)
  const next = program.body[index + 1]
  // The next statement goes on with the text where it is on its line, or where it starts like this.
  const isApart =
    next === undefined ||
    (program.body[index]?.end ?? 0) > at ||
    ((isTop || code.slice(at, next.start).includes('\n')) &&
      !/[[(`/+-]/u.test(code.charAt(next.start)))
  const [before, after] = [at === 0 ? '' : '\n', isTop ? '\n\n' : '']
  return { start: at, end: at, text: `${before}${text}${isApart ? '' : ';'}${after}` }
}

/** The change that puts `text` where something ends, behind a comment that trails it on its line. */
export function behind({ code, comments }: Source, end: number, text: string): Edit {
  const comment = comments.find(({ start }) => start >= end)
  const isTrailing = comment && /^[^\S\n]*$/u.test(code.slice(end, comment.start))
  return isTrailing
    ? { start: comment.end, end: comment.end, text: `\n${text}` }
    : { start: end, end, text }
}

/** `code` with the `edits` made, those at one place in the order they are listed in. */
export function withEdits(code: string, edits: readonly Edit[]) {
  const sorted = edits.toSorted((one, other) => one.start - other.start)
  const pieces = sorted.map(
    ({ start, text }, index) => `${code.slice(sorted[index - 1]?.end ?? 0, start)}${text}`,
  )
  return `${pieces.join('')}${code.slice(sorted.at(-1)?.end ?? 0)}`
}
