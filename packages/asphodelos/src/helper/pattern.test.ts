import { describe, expect, it } from 'bun:test'

import { flagsOf, isMatching, isUnread, joinPatterns, patternsOf, regExpCode } from './pattern.js'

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

describe('flagsOf', () => {
  it.each([
    [String.raw`\p{L}`, 'u'],
    [String.raw`[^\P{L}]`, 'u'],
    [String.raw`\\\u{1F600}`, 'u'],
    // Two code units each, so without the flag the range is out of order.
    ['^[😀-🙏]+$', 'u'],
    [String.raw`\\p{L}`, ''],
    [String.raw`\u0041{2}`, ''],
    // An escape that only reads without the flag.
    [String.raw`\_`, ''],
    ['p{2}', ''],
  ])('%s is compiled with %p', (pattern, flags) => {
    expect(flagsOf(pattern)).toBe(flags)
    expect(regExpCode(pattern)).toBe(
      `new RegExp(${JSON.stringify(pattern)}${flags === 'u' ? ',"u"' : ''})`,
    )
  })

  it.each([['(?i)abc'], [String.raw`\p{Print}`], [String.raw`\p{L}\_`]])(
    '%s is not read by JavaScript',
    (pattern) => {
      expect(flagsOf(pattern)).toBeUndefined()
      expect(isMatching('anything', pattern)).toBe(true)
      expect(isUnread({ properties: { a: { allOf: [{ pattern }] } } })).toBe(true)
    },
  )

  it('is found for each part of a pattern whose parts need other flags', () => {
    const joined = joinPatterns(String.raw`\p{L}`, String.raw`^\_`) ?? ''
    expect(flagsOf(joined)).toBeUndefined()
    expect(patternsOf(joined).map(flagsOf)).toStrictEqual(['u', ''])
    expect(isMatching('_é', joined)).toBe(true)
    expect(isMatching('é_', joined)).toBe(false)
    expect(isMatching('_1', joined)).toBe(false)
    expect(isUnread({ pattern: joined })).toBe(false)
  })

  it('is matched by whole characters, though no flag is needed to compile it', () => {
    expect(flagsOf('^.$')).toBe('')
    expect(isMatching('👍', '^.$')).toBe(true)
    expect(isMatching('👍👎', '^.$')).toBe(false)
  })
})
