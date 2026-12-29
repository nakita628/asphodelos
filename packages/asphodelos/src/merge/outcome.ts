import path from 'node:path'

import { clashingFor, knownOf } from './answer.js'
import { nameOf } from './call.js'
import type { Merge } from './call.js'
import type { Link } from './chain.js'
import { missingFor, writtenIn } from './models.js'
import { placeCall } from './place.js'
import type { Addition } from './place.js'
import { isOutdated } from './refresh.js'
import type { Checks, Refreshed } from './refresh.js'

/** What becomes of a call of the generated file. */
type Outcome =
  | { readonly is: 'there' }
  /** `text` says why, or what the user is to know of it. */
  | { readonly is: 'left' | 'kept' | 'renamed'; readonly text: string }
  | { readonly is: 'added'; readonly addition: Addition; readonly text?: string }

/** What becomes of a call that only the generated file has. `taken` are names of something else. */
export function outcomeOfNew(
  [key, link]: readonly [string, Link],
  merge: Merge,
  checks: Checks,
  taken: ReadonlySet<string>,
): Outcome {
  const known = knownOf(key, link, merge)
  if (known.is === 'unsure') return { is: 'left', text: `as ${known.text}` }
  if (known.is === 'there') {
    const { answer } = known
    if (!answer || !isOutdated(answer, link, merge, checks)) return { is: 'there' }
    const file = path.relative(process.cwd(), answer.file)
    return { is: 'kept', text: `as its checks in ${file} are not those of the document` }
  }
  const addition = placeCall(key, link, merge)
  if (typeof addition === 'string') return { is: 'left', text: `as ${addition}` }
  const models = writtenIn(merge.generated, missingFor(merge, addition.root, [link]))
  const others = [...new Set([...addition.names, ...models.names])].filter((one) => taken.has(one))
  if (others.length > 0) {
    return { is: 'left', text: `as it has ${others.join(', ')} for something else` }
  }
  const texts = [
    known.text ? `which ${known.text} may have answered so far` : [],
    addition.beside ? `for which a guard of ${addition.beside} does not hold` : [],
  ].flat()
  return { is: 'added', addition, ...(texts.length > 0 ? { text: texts.join(', and ') } : {}) }
}

/** What becomes of a route that both files have. */
export function outcomeOfOwn({ link, updated }: Refreshed, merge: Merge): Outcome {
  if (updated.is === 'kept') return { is: 'kept', text: `as ${updated.text}` }
  if (!updated.isRenamed) return { is: 'there' }
  // Elysia throws at two names for the parameter at one place.
  const clashing = clashingFor(link, merge)
  if (clashing !== undefined) {
    return { is: 'kept', text: `as ${clashing} calls a parameter by another name` }
  }
  const text = 'whose handler may read the old name'
  return updated.isStub ? { is: 'there' } : { is: 'renamed', text }
}

const SAID = {
  left: 'left out of',
  kept: 'not updated in',
  renamed: 'renamed a parameter in',
  added: 'added to',
} as const

/** Says of the calls what is not as the document has it and why, and what is to be known of others. */
export function warnOf(
  file: string,
  all: readonly { readonly link: Link; readonly outcome: Outcome }[],
) {
  const texts = all.flatMap(({ link, outcome }) => {
    if (outcome.is === 'there' || outcome.text === undefined) return []
    return [{ link, said: SAID[outcome.is], text: outcome.text }]
  })
  for (const those of Map.groupBy(texts, ({ said, text }) => `${said} ${text}`).values()) {
    const list = those.map(({ link }) => nameOf(link)).join(', ')
    const [first] = those
    if (first) console.warn(`[asphodelos] ${first.said} ${file}: ${list}, ${first.text}`)
  }
}
