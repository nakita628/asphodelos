import { describe, expect, it, spyOn } from 'bun:test'

import { hasInexactStep, withExactStep } from './step.js'

describe('withExactStep', () => {
  it.each([1, 3, 10, 0.5, 0.25, 0.75, 2.5, 0.125, 1e21])('keeps a step of %d', (multipleOf) => {
    const schema = { type: 'number', multipleOf } as const
    expect(withExactStep(schema)).toBe(schema)
  })

  it.each([0.1, 0.01, 1.1, 0.35, 1e-7])(
    'leaves out a step of %d, and says so once',
    (multipleOf) => {
      const warn = spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const schema = { type: 'number', multipleOf, minimum: 0 } as const
        expect(withExactStep(schema)).toStrictEqual({ type: 'number', minimum: 0 })
        expect(withExactStep(schema)).toStrictEqual({ type: 'number', minimum: 0 })
        expect(warn.mock.calls).toStrictEqual([
          [
            `[asphodelos] multipleOf ${multipleOf} is not checked: TypeBox would refuse numbers that are multiples of it`,
          ],
        ])
      } finally {
        warn.mockRestore()
      }
    },
  )
})

describe('hasInexactStep', () => {
  it('finds a step in a part of a schema, and no property of that name', () => {
    expect(hasInexactStep({ items: { anyOf: [{ multipleOf: 0.1 }] } })).toBe(true)
    expect(hasInexactStep({ properties: { multipleOf: { multipleOf: 0.5 } } })).toBe(false)
  })
})
