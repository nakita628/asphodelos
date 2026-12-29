import { describe, expect, it, spyOn } from 'bun:test'

import { mergeSource } from './index.js'

/** A controller of the generator with a stub for each route, `get /items`. */
function controller(...routes: readonly string[]) {
  const chain = routes.map((route) => {
    const [method, path] = route.split(' ')
    return `.${method}("${path}",()=>{},{detail:{}})`
  })
  return `import {Elysia} from 'elysia'\nimport {ItemsModel} from './model'\n\nexport const items=new Elysia()${chain.join('')}\n`
}

const IMPORTS = "import { Elysia } from 'elysia'\nimport { ItemsModel } from './model'\n"

/** What the merge says of `chain`, the controller the user has, and of the `generated` one. */
function merge(chain: string, generated: string) {
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const merged = mergeSource(`${IMPORTS}\n${chain}\n`, generated, 'items/index.ts')
    const warnings = warn.mock.calls.map(([message]: readonly unknown[]) => message)
    expect(mergeSource(merged, generated, 'items/index.ts')).toBe(merged)
    return { chain: merged.replace(IMPORTS, '').trim(), warnings }
  } finally {
    warn.mockRestore()
  }
}

describe('mergeSource — routes that are new in the document', () => {
  it.each<[string, readonly string[], string, string]>([
    [
      'in front of the route that follows it, behind a guard that the user wrote before that',
      ['get /items', 'post /items', 'get /items/:id'],
      'export const items = new Elysia().get("/items", list, {detail:{}}).onBeforeHandle(auth)\n  // one\n  .get("/items/:id", read, {detail:{}})',
      'export const items = new Elysia().get("/items", list, {detail:{}}).onBeforeHandle(auth).post("/items",()=>{},{detail:{}})\n  // one\n  .get("/items/:id", read, {detail:{}})',
    ],
    [
      'at the end where none follows it',
      ['get /items', 'post /items', 'put /items'],
      'export const items = (new Elysia().get("/items", list, {detail:{}}).onError(log) satisfies Elysia) // mine',
      'export const items = (new Elysia().get("/items", list, {detail:{}}).onError(log).post("/items",()=>{},{detail:{}}).put("/items",()=>{},{detail:{}}) satisfies Elysia) // mine',
    ],
    [
      'in the guard that has the others',
      ['get /items', 'post /items'],
      'export const items = new Elysia().guard({ beforeHandle }, (app) => app.get("/items", list, {detail:{}})).get("/own", own)',
      'export const items = new Elysia().guard({ beforeHandle }, (app) => app.get("/items", list, {detail:{}}).post("/items",()=>{},{detail:{}})).get("/own", own)',
    ],
    [
      'below the path of a group',
      ['get /items', 'post /items', 'get /items/:id'],
      'export const items = new Elysia().group("/items", (app) => { return app.get("/:id", read, {detail:{}}) })',
      'export const items = new Elysia().group("/items", (app) => { return app.get("/",()=>{},{detail:{}}).post("/",()=>{},{detail:{}}).get("/:id", read, {detail:{}}) })',
    ],
    [
      'below the prefix of the app',
      ['get /items', 'get /items/:id/tags'],
      "export const items = new Elysia({ name: 'items', prefix: '/items' }).get('/', list, {detail:{}})",
      "export const items = new Elysia({ name: 'items', prefix: '/items' }).get('/', list, {detail:{}}).get(\"/:id/tags\",()=>{},{detail:{}})",
    ],
    [
      'to the chain that has the one before it',
      ['get /items', 'post /items'],
      'const reads = new Elysia().get(`/items`, list, {detail:{}})\nexport const items = new Elysia().use(reads).use(log)',
      'const reads = new Elysia().get(`/items`, list, {detail:{}}).post("/items",()=>{},{detail:{}})\nexport const items = new Elysia().use(reads).use(log)',
    ],
    [
      'to a chain in a function',
      ['get /items', 'post /items'],
      'const create = (db) => new Elysia().get("/items", () => db.all(), {detail:{}})\nexport const items = create(db)',
      'const create = (db) => new Elysia().get("/items", () => db.all(), {detail:{}}).post("/items",()=>{},{detail:{}})\nexport const items = create(db)',
    ],
    [
      'to a chain without a call',
      ['get /items'],
      'export const items = new Elysia()',
      'export const items = new Elysia().get("/items",()=>{},{detail:{}})',
    ],
  ])('adds a stub %s', (_, routes, chain, merged) => {
    expect(merge(chain, controller(...routes))).toStrictEqual({ chain: merged, warnings: [] })
  })

  it.each<[string, string, string]>([
    ['with another handler', 'get /items', '.get("/items", { list: [] }, {detail:{}})'],
    [
      'whose parameter has another name',
      'get /items/:id/tags',
      '.get("/items/:key/tags", list, {detail:{}})',
    ],
    ['with a slash at the end', 'get /items', '.get("/items/", list, {detail:{}})'],
    ['by .route()', 'get /items', '.route("GET", "/items", list, {detail:{}})'],
    ['in what is mounted', 'get /items', '.use(new Elysia().get("/items", list, {detail:{}}))'],
    [
      'in a function of the user',
      'get /items',
      '.use((app) => app.get("/items", list, {detail:{}}))',
    ],
  ])('adds none for a route that is there %s', (_, route, link) => {
    const chain = `export const items = new Elysia()${link}`
    expect(merge(chain, controller(route))).toStrictEqual({ chain, warnings: [] })
  })

  // A second registration takes the place of the first, so a stub could replace a handler.
  it.each<[string, string]>([
    ['has none of its routes any more', 'export const items = new Elysia().use(reads)'],
    ['writes a path as a constant', 'export const items = new Elysia().get(PATHS.list, list)'],
    ['takes its routes from elsewhere', 'export const items = createItems()'],
  ])('adds none to a file that %s, and says so', (_, chain) => {
    expect(merge(chain, controller('get /items', 'post /items'))).toStrictEqual({
      chain,
      warnings: [
        '[asphodelos] GET /items, POST /items cannot be added to items/index.ts, as it does not show where its routes are',
      ],
    })
  })
})

describe('mergeSource — what a new call reads', () => {
  const generated = `import {Elysia,t} from 'elysia'
import {PetSchema,TagSchema} from '../../components/schemas'
import {ItemsModel} from './model'

export const items=new Elysia().model({Pet:PetSchema,Tag:TagSchema}).get("/items",()=>{},{response:{200:'Pet'}}).put("/items",({body})=>{},{body:'Tag',response:{204:t.Void()}})
`

  it('registers and imports the components of a new route', () => {
    const existing = `import { Elysia } from 'elysia'
import { PetSchema as Pet } from '../../components/schemas'

export const items = new Elysia().model({ Pet }).get("/items", list, { response: { 200: 'Pet' } })
`
    expect(mergeSource(existing, generated)).toBe(`import {Elysia,t} from 'elysia'
import {PetSchema as Pet,TagSchema} from '../../components/schemas'
import {ItemsModel} from './model'

export const items = new Elysia().model({ Pet,Tag:TagSchema }).get("/items", list, { response: { 200: 'Pet' } }).put("/items",({body})=>{},{body:'Tag',response:{204:t.Void()}})
`)
  })

  it('imports a name beside an import that takes none', () => {
    const existing = `import * as elysia from 'elysia'
import type { PetSchema } from '../../components/schemas'

export const items = new elysia.Elysia().get("/items", list)
`
    expect(mergeSource(existing, generated)).toBe(`import * as elysia from 'elysia'
import type { PetSchema } from '../../components/schemas'
import {t} from 'elysia'
import {TagSchema} from '../../components/schemas'
import {ItemsModel} from './model'

export const items = new elysia.Elysia().model({Pet:PetSchema,Tag:TagSchema}).get("/items", list).put("/items",({body})=>{},{body:'Tag',response:{204:t.Void()}})
`)
  })
})

describe('mergeSource — modules that are new in the document', () => {
  const generated = `import {Elysia} from 'elysia'
import {items} from './modules/items'
import {other} from './modules/other'
import {tags} from './modules/tags'

export const app=new Elysia().use(items).use(other).use(tags)
`

  it.each<[string, string, string, string]>([
    [
      'in its place',
      "import { items } from './modules/items'\nimport { tags } from './modules/tags'\n",
      'export const app = new Elysia().use(cors()).use(items).use(tags)',
      'export const app = new Elysia().use(cors()).use(items).use(other).use(tags)',
    ],
    [
      'in the group that has the others, whatever they are called',
      "import { items as list } from './modules/items'\nimport { tags } from './modules/tags'\n",
      'export const app = new Elysia().group("/v1", (app) => app.use(tags).use(list))',
      'export const app = new Elysia().group("/v1", (app) => app.use(other).use(tags).use(list))',
    ],
    [
      'before the server starts',
      "import { items } from './modules/items'\nimport { tags } from './modules/tags'\n",
      'export const app = new Elysia().use(tags).use(items).listen(3000)',
      'export const app = new Elysia().use(other).use(tags).use(items).listen(3000)',
    ],
  ])('mounts a new module %s', (_, imports, chain, merged) => {
    const elysia = "import { Elysia } from 'elysia'\n"
    expect(mergeSource(`${elysia}${imports}\n${chain}\n`, generated)).toBe(
      `${elysia}${imports}import {other} from './modules/other'\n\n${merged}\n`,
    )
  })
})

describe('mergeSource — a name that the file has for something else', () => {
  function warningsOf(existing: string, generated: string) {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(mergeSource(existing, generated, 'index.ts')).toBe(existing)
      return warn.mock.calls.map(([message]: readonly unknown[]) => message)
    } finally {
      warn.mockRestore()
    }
  }

  it.each([
    [
      'status',
      `import { Elysia, status } from 'elysia'
import { items } from './modules/items'

export const app = new Elysia().onBeforeHandle(() => status(401)).use(items)
`,
    ],
    [
      'auth',
      `import { Elysia } from 'elysia'
import { auth } from './auth'
import { items } from './modules/items'

export const app = new Elysia().use(auth).use(items)
`,
    ],
  ])('does not mount a module of that name, and says so: %s', (name, existing) => {
    const generated = `import {Elysia} from 'elysia'
import {items} from './modules/items'
import {${name}} from './modules/${name}'

export const app=new Elysia().use(items).use(${name})
`
    expect(warningsOf(existing, generated)).toStrictEqual([
      `[asphodelos] .use(${name}) cannot be added to index.ts, as it has ${name} for something else`,
    ])
  })

  it('does not register a component of that name, and says so', () => {
    const existing = `import { Elysia, t } from 'elysia'
import { ItemsModel } from './model'

const TagSchema = t.String()
export const items = new Elysia().get('/items', list, { query: t.Object({ tag: TagSchema }) })
`
    const generated = `import {Elysia} from 'elysia'
import {TagSchema} from '../../components/schemas'
import {ItemsModel} from './model'

export const items=new Elysia().model({Tag:TagSchema}).get("/items",()=>{},{}).post("/items",()=>{},{body:'Tag'})
`
    expect(warningsOf(existing, generated)).toStrictEqual([
      '[asphodelos] POST /items cannot be added to index.ts, as it has TagSchema for something else',
    ])
  })
})
