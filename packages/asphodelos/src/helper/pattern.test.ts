import { describe, expect, it } from 'bun:test'

import { isUnicodePattern, joinPatterns, patternsOf, regExpCode } from './pattern.js'

describe('joinPatterns', () => {
  it.each([
    ['^a', 'b$', ['ab', 'a\nb'], ['a', 'b', 'cab']],
    ['[a-z]', '[0-9]', ['a1', '1a'], ['a', '1', '']],
    ['a|b', '^.{2}$', ['ax', 'xb'], ['a', 'xy', 'abc']],
  ])('matches what matches both %s and %s', (a, b, matching, others) => {
    const pattern = new RegExp(joinPatterns(a, b) ?? '', 'u')
    expect(matching.every((value) => pattern.test(value))).toBe(true)
    expect(others.some((value) => pattern.test(value))).toBe(false)
  })

  it('is undone by patternsOf, however many are joined', () => {
    const joined = joinPatterns(
      joinPatterns('^a', '(?:b|c)') ?? '',
      joinPatterns('\\)', '^a') ?? '',
    )
    expect(patternsOf(joined ?? '')).toStrictEqual(['^a', '(?:b|c)', '\\)'])
    expect(patternsOf('^(a)$')).toStrictEqual(['^(a)$'])
  })

  it.each([['(a)\\1'], ['(?<year>\\d{4})'], ['\\k<year>']])('joins no %s', (pattern) => {
    expect(joinPatterns('^a', pattern)).toBeUndefined()
    expect(joinPatterns(pattern, '^a')).toBeUndefined()
  })

  it('joins a look behind', () => {
    expect(joinPatterns('(?<=a)b', '^a')).toBeDefined()
  })
})

describe('isUnicodePattern', () => {
  it.each([
    [String.raw`\p{L}`, true],
    [String.raw`[^\P{L}]`, true],
    [String.raw`\\\u{1F600}`, true],
    [String.raw`\\p{L}`, false],
    [String.raw`\u0041{2}`, false],
    ['p{2}', false],
  ])('%s: %p', (pattern, isUnicode) => {
    expect(isUnicodePattern(pattern)).toBe(isUnicode)
    expect(regExpCode(pattern).endsWith(',"u")')).toBe(isUnicode)
  })

  it('is joined only with a pattern that compiles with the u flag', () => {
    expect(joinPatterns(String.raw`\p{L}`, '^a')).toBeDefined()
    expect(joinPatterns(String.raw`\p{L}`, String.raw`\_`)).toBeUndefined()
  })
})
