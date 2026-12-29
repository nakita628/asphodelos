/** Whether only the `u` flag gives a pattern its meaning: without it, `\p{L}` is the text `p{L}`. */
export function isUnicodePattern(pattern: string) {
  return /(?<!\\)(?:\\\\)*\\(?:[pP]|u)\{/u.test(pattern)
}

/** Whether a pattern compiles with the flags it is generated with. */
export function isCompiling(pattern: string) {
  try {
    return new RegExp(pattern, isUnicodePattern(pattern) ? 'u' : '') instanceof RegExp
  } catch {
    return false
  }
}

/** The code of the regular expression a pattern stands for. */
export function regExpCode(pattern: string) {
  const flags = isUnicodePattern(pattern) && isCompiling(pattern) ? ',"u"' : ''
  return `new RegExp(${JSON.stringify(pattern)}${flags})`
}

// Where each pattern of a joined one opens: a lookahead of its own, for a match anywhere.
const OPEN = '(?=[\\s\\S]*?(?:'

/** The patterns that a joined one holds a value to; one that was not joined is the only one. */
export function patternsOf(pattern: string): readonly string[] {
  if (!pattern.startsWith(`^${OPEN}`)) return [pattern]
  return pattern
    .split(OPEN)
    .slice(1)
    .map((part) => part.slice(0, -2))
}

/**
 * One pattern a value matches when it matches both, `undefined` when there is none: a back
 * reference or a named group is counted within its own pattern.
 */
export function joinPatterns(a: string, b: string) {
  const patterns = [...new Set([...patternsOf(a), ...patternsOf(b)])]
  if (patterns.some((pattern) => /\\[1-9k]|\(\?<[^=!]/u.test(pattern))) return undefined
  const joined = `^${patterns.map((pattern) => `${OPEN}${pattern}))`).join('')}`
  // One of them may need the `u` flag, and the other not compile with it.
  return isCompiling(joined) ? joined : undefined
}
