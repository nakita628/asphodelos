import path from 'node:path'

import { knownOf } from './answer.js'
import { nameOf } from './call.js'
import type { Merge } from './call.js'
import { loadedIn, routeOf } from './chain.js'
import type { Link } from './chain.js'
import { missingFor, unnamedFor, writtenIn } from './models.js'
import { textsIn } from './node.js'
import { placeCall } from './place.js'
import type { Addition } from './place.js'
import { outdatedIn } from './refresh.js'
import type { Checks, Refreshed } from './refresh.js'
import { isGuard, textsOf } from './route.js'
import { parseSource } from './syntax.js'

/** What becomes of a call of the generated file. */
type Outcome =
  | { readonly is: 'there' }
  /** `text` says why, or what the user is to know of it. */
  | { readonly is: 'left' | 'kept' | 'renamed'; readonly text: string }
  | { readonly is: 'added'; readonly addition: Addition; readonly text?: string }

type Named = { readonly link: Link; readonly outcome: Outcome }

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
    const outdated = answer && outdatedIn(answer, link, merge, checks)
    if (!answer || !outdated) return { is: 'there' }
    const file = path.relative(process.cwd(), answer.file)
    const text = {
      checks: `as its checks in ${file} are not those of the document`,
      names: `as a parameter of it has another name in ${file}`,
    }[outdated]
    return { is: 'kept', text }
  }
  const addition = placeCall(key, link, merge)
  if (typeof addition === 'string') return { is: 'left', text: `as ${addition}` }
  const texts = textsIn(link.args)
  const models = writtenIn(merge.generated, missingFor(merge, addition.root, texts))
  const others = [...new Set([...addition.names, ...models.names])].filter((one) => taken.has(one))
  if (others.length > 0) {
    return { is: 'left', text: `as it has ${others.join(', ')} for something else` }
  }
  const why = unnamedFor(merge, addition.root, texts)
  if (why !== undefined) return { is: 'left', text: `as ${why}` }
  const said = [
    known.text ? `which ${known.text} may have answered so far` : [],
    addition.beside ? `for which a guard of ${addition.beside} does not hold` : [],
  ].flat()
  return { is: 'added', addition, ...(said.length > 0 ? { text: said.join(', and ') } : {}) }
}

/** What the user is to know of a route that both files have. */
export function outcomesOf({
  link,
  updated: { naming, hasReader, why },
}: Refreshed): readonly Named[] {
  const text = 'whose handler or hooks may read the old name'
  return [
    naming === 'new' && hasReader ? [{ link, outcome: { is: 'renamed', text } as const }] : [],
    why === undefined ? [] : [{ link, outcome: { is: 'kept', text: `as ${why}` } as const }],
  ].flat()
}

const SAID = {
  left: 'left out of',
  kept: 'not updated in',
  renamed: 'renamed a parameter in',
  added: 'added to',
} as const

/** Says of the calls what is not as the document has it and why, and what is to be known of others. */
export function warnOf(file: string, all: readonly Named[]) {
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

/** Says of a file which routes and guards still name a component that the document has no more. */
export function warnOfGone(file: string, code: string, gone: readonly string[]) {
  if (gone.length === 0) return
  const { calls } = loadedIn(parseSource(code).program)
  const checking = calls.flatMap(({ link }) => (isGuard(link) || routeOf(link) ? [link] : []))
  for (const name of new Set(gone)) {
    const list = checking.filter((link) => textsOf(link).includes(name)).map(nameOf)
    if (list.length === 0) continue
    const why = `as '${name}' in them is no component of the document any more`
    console.warn(`[asphodelos] not updated in ${file}: ${list.join(', ')}, ${why}`)
  }
}
