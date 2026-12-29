/** Whether only the `u` flag gives a pattern its meaning: without it, `\p{L}` is the text `p{L}`. */
function isUnicodePattern(pattern: string) {
  return /(?<!\\)(?:\\\\)*\\(?:[pP]|u)\{/u.test(pattern)
}

function isCompiling(pattern: string, flags: string) {
  try {
    return new RegExp(pattern, flags) instanceof RegExp
  } catch {
    return false
  }
}

/**
 * The flags a pattern is compiled with, `undefined` where JavaScript cannot read it. `u` is there
 * only for the patterns that need it: a Unicode property, a range of characters above U+FFFF.
 */
export function flagsOf(pattern: string) {
  const candidates = isUnicodePattern(pattern) ? ['u'] : ['', 'u']
  return candidates.find((flags) => isCompiling(pattern, flags))
}

/** The code of the regular expression a pattern stands for. */
export function regExpCode(pattern: string) {
  return `new RegExp(${JSON.stringify(pattern)}${flagsOf(pattern) === 'u' ? ',"u"' : ''})`
}

/** Whether a value matches a pattern; one that JavaScript cannot read says nothing. */
export function isMatching(value: string, pattern: string): boolean {
  const flags = flagsOf(pattern)
  if (flags !== undefined) return new RegExp(pattern, flags).test(value)
  const patterns = patternsOf(pattern)
  return patterns.length < 2 || patterns.every((part) => isMatching(value, part))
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
 * reference or a named group is counted within its own pattern. Where they need other flags, it
 * does not compile, and is read by its {@link patternsOf}.
 */
export function joinPatterns(a: string, b: string) {
  const patterns = [...new Set([...patternsOf(a), ...patternsOf(b)])]
  if (patterns.some((pattern) => /\\[1-9k]|\(\?<[^=!]/u.test(pattern))) return undefined
  return `^${patterns.map((pattern) => `${OPEN}${pattern}))`).join('')}`
}
