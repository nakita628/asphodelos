import type { Schema } from '../openapi/index.js'

/** Whether a binary number holds a step exactly: `3` and `0.25` it does, `0.1` it does not. */
export function isExact(step: number) {
  const [digits = '', exponent = '0'] = String(step).split('e')
  const [whole = '', fraction = ''] = digits.split('.')
  const places = fraction.length - Number(exponent)
  // As a fraction in its lowest terms it is one of halves then.
  return places <= 0 || BigInt(`${whole}${fraction}`) % 5n ** BigInt(places) === 0n
}

const warned = new Set<number>()

/**
 * A number without a `multipleOf` that TypeBox cannot check, which is said once for each. It compares
 * the remainder of two binary numbers, and `0.3 % 0.1` is not zero.
 */
export function withExactStep(schema: Schema): Schema {
  const { multipleOf: step, ...others } = schema
  if (step === undefined || isExact(step)) return schema
  if (!warned.has(step)) {
    warned.add(step)
    console.warn(
      `[asphodelos] multipleOf ${step} is not checked: TypeBox would refuse numbers that are multiples of it`,
    )
  }
  return others
}
