import path from 'node:path'

import { appOf, callsOf, mountedBy } from './app.js'
import type { Place } from './app.js'
import { doneAround } from './around.js'
import { generatedApp } from './call.js'
import { modelsOf } from './models.js'
import { namesIn, propertiesOf } from './node.js'
import { checksOf, refresh } from './refresh.js'
import { importsOf, namesOf, targetOf } from './scope.js'
import type { Roots } from './scope.js'
import type { Source } from './syntax.js'

/** How the two files of a merge compare, `undefined` where they have no app in common. */
export function compare(existing: Source, generated: Source, file: string, project: Roots) {
  const main = generatedApp(generated)
  if (!main) return undefined
  const { name, app: other } = main
  const at = path.resolve(file)
  const app = appOf(existing, name)
  const [own, imported, declared] = [importsOf(existing), importsOf(generated), namesOf(existing)]
  const leadsTo = (from: string | undefined) =>
    from === undefined ? undefined : (targetOf(from, at, project) ?? from)

  // The names that the file has for something else: one that it declares itself, or that it imports
  // from another module, but for a component that it registers, as those may have moved.
  const values = app ? modelsOf(app.places, app.root).flatMap(propertiesOf) : []
  const registered = new Set(values.flatMap(({ property }) => namesIn(property.value)))
  const isOther = (one: string) => {
    const from = own.get(one)?.from
    return from !== undefined && leadsTo(from) !== leadsTo(imported.get(one)?.from)
  }
  const taken = new Set(
    [...imported.keys()].filter(
      (one) => declared.has(one) || (isOther(one) && !registered.has(one)),
    ),
  )

  // What the file mounts without an import has lost that.
  const mounted = (app?.places ?? []).flatMap(({ link }) => mountedBy(link))
  const lost = new Set(mounted.filter((one) => !own.has(one) && !declared.has(one)))
  const calls = callsOf(other.places, (one) => leadsTo(imported.get(one)?.from) ?? one)
  /** The calls at `places`. `fileOf` finds a module that another file passes on. */
  const foundIn = (places: readonly Place[], fileOf: (one: string) => string | undefined) =>
    callsOf(places, (one) => {
      const key = leadsTo((lost.has(one) ? imported : own).get(one)?.from)
      return key !== undefined && calls.has(key) ? key : (fileOf(one) ?? key ?? one)
    })
  const found = foundIn(app?.places ?? [], () => undefined)
  // Where the file has no app by the name it gets that of the generated file as a whole.
  const isNew = !declared.has(name) && !own.has(name)
  const lacking = isNew ? [] : [...calls].filter(([key]) => !found.has(key))
  return {
    file: at,
    name,
    existing,
    generated,
    app,
    other,
    foundIn,
    found,
    calls,
    lacking,
    taken,
    lost,
    isNew,
  }
}

export type Both = NonNullable<ReturnType<typeof compare>>

/** The routes that both files have on the app itself, as the document has them. */
function refreshedIn(both: Both, surroundings: Roots) {
  const files = { ...both, places: both.app?.places ?? [] }
  const self = { path: both.file, source: both.existing }
  const doing = doneAround(self, new Map(), surroundings)
  return refresh(files, checksOf({ ...both, surroundings }), both.taken, doing)
}

/**
 * Whether the other files of the user tell of a merge: the generated file has a route or a module that
 * the app of the existing one does not, another name for a parameter that they may have too, or a new
 * check that may take the place of one there.
 */
export function isTelling(both: Both, project: Roots) {
  return (
    both.lacking.length > 0 ||
    refreshedIn(both, project).some(
      ({ updated: { naming, adds } }) => naming === 'new' || adds.length > 0,
    )
  )
}
