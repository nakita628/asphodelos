import { describe, expect, it, spyOn } from 'bun:test'
import path from 'node:path'

import { fileOf, mergeSource, moduleOf, servedBy } from './index.js'
import type { Surroundings } from './index.js'

/** The files of the user by their paths, and the modules that are generated for the document. */
function around(
  files: { readonly [file: string]: string },
  modules: { readonly [file: string]: string } = {},
): Surroundings {
  const keyed = (all: { readonly [file: string]: string }) =>
    Object.entries(all).map(([file, code]) => [path.resolve(file), code] as const)
  const aliases = new Map([['@/', path.resolve('src')]])
  const known = new Map(keyed(files).map(([file, code]) => [moduleOf(file), fileOf(file, code)]))
  const entry = known.get(path.resolve('src')) ?? { path: path.resolve('src/index.ts') }
  const generated = new Map(keyed(modules).map(([file, code]) => [moduleOf(file), code]))
  const components = {
    from: '../../components/schemas',
    names: new Set(['ItemSchema', 'TagSchema']),
  }
  const project = { files: known, aliases, modules: generated, components }
  return { ...project, app: servedBy(project, entry, 'app') }
}

/** A controller of the generator with a stub for each route, `get /items`. */
function controller(...routes: readonly string[]) {
  const chain = routes.map((route) => {
    const [method, url] = route.split(' ')
    return `.${method}("${url}",()=>{},{detail:{}})`
  })
  return `import {Elysia} from 'elysia'\nimport {ItemsModel} from './model'\n\nexport const items=new Elysia()${chain.join('')}\n`
}

const IMPORTS = "import { Elysia } from 'elysia'\nimport { ItemsModel } from './model'\n"

const CONTROLLER = 'src/modules/items/index.ts'

/** What the merge says of `chain`, the controller the user has, and of the `generated` one. */
function merge(chain: string, generated: string, files: { readonly [file: string]: string } = {}) {
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const existing = `${IMPORTS}\n${chain}\n`
    const merged = mergeSource(
      existing,
      generated,
      CONTROLLER,
      around({ [CONTROLLER]: existing, ...files }),
    )
    const warnings = warn.mock.calls.map(([message]: readonly unknown[]) => message)
    const again = around({ [CONTROLLER]: merged, ...files })
    expect(mergeSource(merged, generated, CONTROLLER, again)).toBe(merged)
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
      'export const items = new Elysia().group("/items", (app) => { return app.get("",()=>{},{detail:{}}).post("",()=>{},{detail:{}}).get("/:id", read, {detail:{}}) })',
    ],
    [
      // Of two methods at `/items` and `/items/` Elysia answers one.
      'with the slash at the end that another method has',
      ['get /items', 'post /items'],
      'export const items = new Elysia().get("/items/", list, {detail:{}})',
      'export const items = new Elysia().get("/items/", list, {detail:{}}).post("/items/",()=>{},{detail:{}})',
    ],
    [
      'with that of a group',
      ['get /items', 'post /items'],
      'export const items = new Elysia().group("/items", (app) => app.get("/", list, {detail:{}}))',
      'export const items = new Elysia().group("/items", (app) => app.get("/", list, {detail:{}}).post("/",()=>{},{detail:{}}))',
    ],
    [
      'in the guard around a group that is for another path',
      ['get /items', 'post /items/import', 'get /items/:id'],
      'export const items = new Elysia().guard({ beforeHandle }, (app) => app.group("/items/:id", (one) => one.get("", read, {detail:{}}))).get("/items", list, {detail:{}})',
      'export const items = new Elysia().guard({ beforeHandle }, (app) => app.post("/items/import",()=>{},{detail:{}}).group("/items/:id", (one) => one.get("", read, {detail:{}}))).get("/items", list, {detail:{}})',
    ],
    [
      'behind the comment of the call before it, and in front of what compiles the app',
      ['get /items', 'post /items'],
      'export const items = new Elysia()\n  .get("/items", list, {detail:{}}) // public\n  .compile()',
      'export const items = new Elysia()\n  .get("/items", list, {detail:{}}) // public\n.post("/items",()=>{},{detail:{}})\n  .compile()',
    ],
    [
      'below the prefix of the app',
      ['get /items', 'get /items/:id/tags'],
      "export const items = new Elysia({ name: 'items', prefix: '/items' }).get('/', list, {detail:{}})",
      "export const items = new Elysia({ name: 'items', prefix: '/items' }).get('/', list, {detail:{}}).get(\"/:id/tags\",()=>{},{detail:{}})",
    ],
    [
      'to another app of the file that has the others',
      ['get /items', 'post /items'],
      'const secured = new Elysia().onBeforeHandle(auth).get(`/items`, list, {detail:{}})\nexport const items = new Elysia().use(open).use(secured)\nconst open = new Elysia()',
      'const secured = new Elysia().onBeforeHandle(auth).get(`/items`, list, {detail:{}}).post("/items",()=>{},{detail:{}})\nexport const items = new Elysia().use(open).use(secured)\nconst open = new Elysia()',
    ],
    [
      'to a chain that starts from a constant',
      ['get /items', 'post /items'],
      'const base = new Elysia({ prefix: "/items" })\nexport const items = base.get("/", list, {detail:{}})',
      'const base = new Elysia({ prefix: "/items" })\nexport const items = base.get("/", list, {detail:{}}).post("/",()=>{},{detail:{}})',
    ],
    [
      'to a statement on the app',
      ['get /items', 'post /items'],
      'export const items = new Elysia()\nitems.get("/items", list, {detail:{}})',
      'export const items = new Elysia()\nitems.get("/items", list, {detail:{}}).post("/items",()=>{},{detail:{}})',
    ],
    [
      'to a chain without a call',
      ['get /items'],
      'export const items = new Elysia()',
      'export const items = new Elysia().get("/items",()=>{},{detail:{}})',
    ],
    [
      'to an app that is made without parentheses',
      ['get /items'],
      'export const items = new Elysia',
      'export const items = new Elysia().get("/items",()=>{},{detail:{}})',
    ],
    [
      'whose path is no plain one',
      ['get /items', 'get /items/search?x=1'],
      'export const items = new Elysia().get("/items", list, {detail:{}})',
      'export const items = new Elysia().get("/items", list, {detail:{}}).get("/items/search?x=1",()=>{},{detail:{}})',
    ],
    [
      'beside a wildcard that is not for it',
      ['get /items', 'get /items/:id'],
      'export const items = new Elysia().get("/items/files/*", file).get("/items/:id/:tag?", tags)',
      'export const items = new Elysia().get("/items/files/*", file).get("/items",()=>{},{detail:{}}).get("/items/:id/:tag?", tags)',
    ],
    [
      'whatever a hook in the options of a route calls',
      ['get /items', 'get /items/:id'],
      'export const items = new Elysia().guard({ beforeHandle: ({ kv, path }) => kv.get(path, "json") }).get("/items", list, { beforeHandle: ({ kv, path }) => kv.get(path, "json") })',
      'export const items = new Elysia().guard({ beforeHandle: ({ kv, path }) => kv.get(path, "json") }).get("/items", list, { beforeHandle: ({ kv, path }) => kv.get(path, "json") }).get("/items/:id",()=>{},{detail:{}})',
    ],
    [
      // The `/` of the plugin is that of the app, not the end of any path.
      'as the document has it beside a plugin with a slash',
      ['get /items', 'post /items'],
      'const home = new Elysia().get("/", all)\nexport const items = new Elysia().use(home).get("/items", list, {detail:{}})',
      'const home = new Elysia().get("/", all)\nexport const items = new Elysia().use(home).get("/items", list, {detail:{}}).post("/items",()=>{},{detail:{}})',
    ],
    [
      'that a plugin has below a prefix',
      ['get /items', 'post /items'],
      'const v2 = new Elysia().get("/items", list)\nexport const items = new Elysia().group("/v2", (app) => app.use(v2)).post("/items", add, {detail:{}})',
      'const v2 = new Elysia().get("/items", list)\nexport const items = new Elysia().group("/v2", (app) => app.use(v2)).get("/items",()=>{},{detail:{}}).post("/items", add, {detail:{}})',
    ],
    [
      'whatever a client calls in the same way',
      ['get /items', 'put /items', 'get /items/:id'],
      "const load = (url) => http.get(url, options)\nconst http = createClient('/')\nexport const items = new Elysia().onAfterHandle(({ path, response }) => { cache.put(path, response) }).get('/items/:id', ({ params }) => api.get(`/items/${params.id}`, options), {detail:{}})",
      'const load = (url) => http.get(url, options)\nconst http = createClient(\'/\')\nexport const items = new Elysia().onAfterHandle(({ path, response }) => { cache.put(path, response) }).get("/items",()=>{},{detail:{}}).put("/items",()=>{},{detail:{}}).get(\'/items/:id\', ({ params }) => api.get(`/items/${params.id}`, options), {detail:{}})',
    ],
  ])('adds a stub %s', (_, routes, chain, merged) => {
    expect(merge(chain, controller(...routes))).toStrictEqual({ chain: merged, warnings: [] })
  })

  it.each<[string, string, string]>([
    ['with another handler', 'get /items', '.get("/items", { list: [] }, {detail:{}})'],
    ['with a slash at the end', 'get /items', '.get("/items/", list, {detail:{}})'],
    ['without a slash', 'get /items/tags', '.group("/items", (app) => app.get("tags", list))'],
    ['by .route()', 'get /items', '.route("GET", "/items", list, {detail:{}})'],
    ['for any method', 'get /items', '.all("/items", proxy)'],
    ['in what is mounted', 'get /items', '.use(new Elysia().get("/items", list, {detail:{}}))'],
    [
      'in a function of the user',
      'get /items',
      '.use((app) => app.get("/items", list, {detail:{}}))',
    ],
    ['with an optional parameter', 'get /items', '.get("/items/:id?", one)'],
    ['in a list of what is mounted', 'get /items', '.use([new Elysia().get("/items", list)])'],
  ])('adds none for a route that is there %s', (_, route, link) => {
    const chain = `export const items = new Elysia()${link}`
    expect(merge(chain, controller(route))).toStrictEqual({ chain, warnings: [] })
  })

  // Of `/items` and `/items/` Elysia answers the one that is registered first.
  it('writes a route as a function has the others that is given the app', () => {
    const add = "const add = (app) => { app.get('/', list) }"
    const chain = `${add}\nexport const items = new Elysia({ prefix: '/items' })\nadd(items)`
    expect(merge(chain, controller('get /items', 'post /items'))).toStrictEqual({
      chain: chain.replace("app.get('/', list)", `app.get('/', list).post("/",()=>{},{detail:{}})`),
      warnings: [],
    })
  })

  // Elysia answers with the last registration of a route, so a stub could replace a handler.
  it.each<[string, string, string]>([
    [
      'a path that is no text',
      'export const items = new Elysia().get(PATHS.tags, list)',
      '.get(PATHS.tags, …) may answer already',
    ],
    [
      'a wildcard',
      "export const items = new Elysia().all('/items/*', proxy)",
      ".all('/items/*', …) may answer already",
    ],
    [
      'a prefix that is no text',
      "export const items = new Elysia({ prefix: BASE }).get('/tags', list)",
      ".get('/tags', …) may answer already",
    ],
    [
      'options that are spread',
      "export const items = new Elysia({ ...options }).get('/tags', list)",
      ".get('/tags', …) may answer already",
    ],
    [
      'a group that is no text',
      "export const items = new Elysia().group(BASE, (app) => app.get('/tags', list))",
      ".get('/tags', …) may answer already",
    ],
    [
      'a function that makes a plugin',
      "const reads = (options) => new Elysia(options).get('/tags', list)\nexport const items = new Elysia().use(reads({ prefix: '/items' }))",
      ".get('/tags', …) may answer already",
    ],
    [
      'a function that is given the app under a condition',
      "const add = (app) => app.get('/items/tags', list)\nexport const items = new Elysia()\nif (dev) add(items)",
      ".get('/items/tags', …) may answer already",
    ],
    [
      'a class of the user',
      "class Tags extends Elysia { constructor() { super(); this.get('/items/tags', list) } }\nexport const items = new Elysia().use(new Tags())",
      ".get('/items/tags', …) may answer already",
    ],
    [
      'what is given as a list',
      'export const items = new Elysia().get(...tags)',
      '.get(...tags, …) may answer already',
    ],
    [
      'a mounted handler',
      'export const items = new Elysia().mount(auth.handler)',
      '.mount(auth.handler, …) may answer already',
    ],
    [
      'a loop',
      'export const items = new Elysia()\nfor (const [method, path] of ROUTES) items[method](path, list)',
      '[…](path, …) may answer already',
    ],
    [
      'a file that it does not show',
      'export const items = new Elysia().use(reads)',
      'its routes may be in reads, which cannot be read',
    ],
    [
      'an app that is made elsewhere',
      'export const items = await createItems()',
      'items is no chain of a new Elysia() that can be read',
    ],
    [
      'a function',
      'export const items = (app) => { console.log(1); return app.use(cors()) }',
      'items is no chain of a new Elysia() that can be read',
    ],
    [
      'a function by its name',
      'export function items(app) { return app.use(cors()) }',
      'items is no chain of a new Elysia() that can be read',
    ],
    [
      'an app by another name',
      'const server = new Elysia().use(cors())\nexport { server as items }',
      'items is no chain of a new Elysia() that can be read',
    ],
    [
      // Elysia throws where two routes call the parameter at one place by two names.
      'another name of a parameter',
      "export const items = new Elysia().get('/:item/:tag', one)",
      ".get('/:item/:tag', …) calls a parameter by another name",
    ],
  ])('adds none beside %s, and says so', (_, chain, reason) => {
    const route = chain.includes(':item') ? 'get /:items/tags' : 'get /items/tags'
    const url = route.slice('get '.length)
    expect(merge(chain, controller(route))).toStrictEqual({
      chain,
      warnings: [`[asphodelos] left out of ${CONTROLLER}: GET ${url}, as ${reason}`],
    })
  })

  it('reads the slash at the end past a wildcard', () => {
    const chain = `const list = new Elysia().get("/", all)
export const items = new Elysia().get("/items/w/*", any).group("/items", (app) => app.use(list))`
    expect(merge(chain, controller('post /items')).chain).toBe(
      chain.replace('app.use(list))', 'app.use(list)).post("/items/",()=>{},{detail:{}})'),
    )
  })

  it('adds a stub beside a component that another app has', () => {
    const generated = controller('get /items', 'post /items')
      .replace('new Elysia()', 'new Elysia().model({Item:ItemSchema})')
      .replace('{detail:{}})\n', "{body:'Item',detail:{}})\n")
      .replace(
        "from './model'",
        "from './model'\nimport {ItemSchema} from '../../components/schemas'",
      )
    const other = 'const other = new Elysia().model({ Item: t.String() })'
    expect(
      merge(`${other}\nexport const items = new Elysia().get("/items", list)`, generated).chain,
    ).toBe(
      `import {ItemSchema} from '../../components/schemas'\n\n${other}\nexport const items = new Elysia().model({Item:ItemSchema}).get("/items", list).post("/items",()=>{},{body:'Item',detail:{}})`,
    )
  })

  it('looks into the files that the file imports', () => {
    const chain = `import { reads } from './reads'
import { http } from './http'

export const items = new Elysia().use(reads)`
    const code = "import { Elysia } from 'elysia'\nexport const reads = new Elysia()"
    const files = {
      'src/modules/items/reads.ts': `${code}.get('/items', list).get('/tags', tags)`,
      'src/modules/items/http.ts': "export const load = (path) => http.get('/items/:id', path)",
    }
    const routes = ['get /items', 'get /items/tags', 'get /items/:id']
    expect(merge(chain, controller(...routes), files)).toStrictEqual({
      chain: `${chain}.get("/items/tags",()=>{},{detail:{}}).get("/items/:id",()=>{},{detail:{}})`,
      warnings: [
        "[asphodelos] added to src/modules/items/index.ts: GET /items/tags, GET /items/:id, for which a guard of .get('/items', …) of src/modules/items/reads.ts does not hold",
      ],
    })
  })

  // Each has the route in another file than the controller.
  it.each<[string, string, { readonly [file: string]: string }]>([
    [
      'that passes it on',
      "import { reads } from './parts'",
      {
        'src/modules/items/parts.ts': "export * from './none'\nexport * from './reads'",
        'src/modules/items/none.ts': '',
        'src/modules/items/reads.ts': "export const reads = new Elysia().get('/items', list)",
      },
    ],
    [
      'under another name',
      "import parts, { list as reads } from '..'",
      {
        'src/modules/index.ts': "export { all as list } from './all'\nexport default 1",
        'src/modules/all.ts': "const all = (app: any) => app.get('/items', list)\nexport { all }",
      },
    ],
    [
      'with JSX',
      "import * as reads from '@/reads'",
      {
        'src/reads.tsx':
          "export const reads = createApp().get('/items', () => <p>mine</p>)\nconst createApp = () => new Elysia()",
      },
    ],
    [
      'that is its service',
      "import { reads } from './service'",
      { 'src/modules/items/service.ts': "export const reads = new Elysia().get('/items', list)" },
    ],
  ])('adds none for a route that is there in a file %s', (_, own, files) => {
    const chain = `${own}\n\nexport const items = new Elysia().use(reads)`
    expect(merge(chain, controller('get /items'), files).chain).toBe(chain)
  })

  it.each([
    ['is not there', {}],
    ['does not parse', { 'src/modules/items/reads.ts': 'export const reads = new Elysia(' }],
  ])('adds none beside a file that %s, and says so', (_, files) => {
    const chain =
      "import { reads } from './reads'\n\nexport const items = new Elysia().use(reads).post('/items', add)"
    expect(merge(chain, controller('get /items'), files)).toStrictEqual({
      chain,
      warnings: [
        '[asphodelos] left out of src/modules/items/index.ts: GET /items, as its routes may be in ./reads, which cannot be read',
      ],
    })
  })

  describe('that the app answers in another file', () => {
    const chain = "export const items = new Elysia().get('/items', list)"
    const imports = "import { Elysia } from 'elysia'\nimport { items } from './modules/items'\n"
    const mergeInto = (calls: string, more = '') => {
      const app = `export const app = new Elysia({ prefix: '/api' })${calls}.use(items)`
      return merge(chain, controller('get /items', 'get /items/export'), {
        'src/index.ts': `${imports}${app}\n${more}`,
      })
    }
    const merged = `${chain}.get("/items/export",()=>{},{detail:{}})`

    it('adds none for it', () => {
      const calls = ".get('/items/export', mine)"
      expect(mergeInto(calls)).toStrictEqual({ chain, warnings: [] })
    })

    it.each([
      [".all('/items/*', proxy)", '', ".all('/items/*', …) of src/index.ts may answer already"],
      [
        '.use(exports({ prefix }))',
        "const exports = (options) => new Elysia(options).get('/api/items/export', mine)",
        ".get('/api/items/export', …) of src/index.ts may answer already",
      ],
    ])('adds none where it may be, and says so: %s', (calls, more, reason) => {
      expect(mergeInto(calls, more)).toStrictEqual({
        chain,
        warnings: [`[asphodelos] left out of ${CONTROLLER}: GET /items/export, as ${reason}`],
      })
    })

    it('adds it beside a file that cannot be read, and says so', () => {
      const own = "import { legacy } from './legacy'\n"
      const entry = `${imports}${own}export const app = new Elysia().use(legacy).use(items)`
      const result = merge(chain, controller('get /items', 'get /items/export'), {
        'src/index.ts': entry,
      })
      expect(result).toStrictEqual({
        chain: merged,
        warnings: [
          `[asphodelos] added to ${CONTROLLER}: GET /items/export, which ./legacy, which cannot be read, may have answered so far`,
        ],
      })
    })

    it.each([".get('/*', page)", '.mount(auth.handler)', '.get(PATHS.home, home)'])(
      'adds it before what is for any path, and says so: %s',
      (calls) => {
        const text = calls.replace(/,.*|\)$/u, ', …)')
        expect(mergeInto(calls)).toStrictEqual({
          chain: merged,
          warnings: [
            `[asphodelos] added to ${CONTROLLER}: GET /items/export, which ${text} of src/index.ts may have answered so far`,
          ],
        })
      },
    )
  })
})

describe('mergeSource — what a new call reads', () => {
  const generated = `import {Elysia,t} from 'elysia'
import { PetSchema,TagSchema } from '../../components/schemas'
import {ItemsModel} from './model'

export const items=new Elysia().model({Pet:PetSchema,Tag:TagSchema}).get("/items",()=>{},{response:{200:'Pet'}}).put("/items",({body})=>{},{body:'Tag',response:{204:t.Void()}})
`

  it('registers and imports the components of a new route', () => {
    const existing = `import {
  Elysia, // the app
} from 'elysia'
import { PetSchema as Pet } from '../../components/schemas'

export const items = new Elysia().model({ Pet }).get("/items", list, { response: { 200: 'Pet' } })
`
    expect(mergeSource(existing, generated)).toBe(`import {
  Elysia,t, // the app
} from 'elysia'
import { PetSchema as Pet,TagSchema } from '../../components/schemas'
import {ItemsModel} from './model'

export const items = new Elysia().model({ Pet,Tag:TagSchema }).get("/items", list, { response: { 200: 'Pet' } }).put("/items",({body})=>{},{body:'Tag',response:{204:t.Void()}})
`)
  })

  it('imports a name as a value where the file has it as a type or takes none', () => {
    const existing = `import * as elysia from 'elysia'
import { type TagSchema, PetSchema } from '../../components/schemas'
import type { ItemsModel } from './model'

export const items = new elysia.Elysia().get("/items", list, { response })
`
    const read = generated.replace("body:'Tag'", "body:'Tag',query:ItemsModel.putQuery")
    expect(mergeSource(existing, read)).toBe(`import * as elysia from 'elysia'
import { PetSchema,TagSchema } from '../../components/schemas'

import {t} from 'elysia'
import {ItemsModel} from './model'

export const items = new elysia.Elysia().model({Tag:TagSchema}).get("/items", list, { response }).put("/items",({body})=>{},{body:'Tag',query:ItemsModel.putQuery,response:{204:t.Void()}})
`)
  })

  // The user may register a stricter one by the name, and what comes last wins.
  it.each<[string, string, string]>([
    ['with what is spread', '.model({ ...shared })', '.model({Tag:TagSchema, ...shared })'],
    ['in a call of its own', ".model('Tag', Tag)", ".model({Tag:TagSchema}).model('Tag', Tag)"],
    ['nowhere', '', '.model({Tag:TagSchema})'],
  ])('registers a component below what the user registers %s', (_, own, merged) => {
    const existing = `import { Elysia, t } from 'elysia'
import { TagSchema } from '../../components/schemas'
import { ItemsModel } from './model'

export const items = new Elysia()${own}.get("/items", list, { response })
`
    const put = `.put("/items",({body})=>{},{body:'Tag',response:{204:t.Void()}})`
    expect(mergeSource(existing, generated)).toBe(
      existing.replace(
        `${own}.get("/items", list, { response })`,
        `${merged}.get("/items", list, { response })${put}`,
      ),
    )
  })

  it('registers nothing where no new route names it', () => {
    const existing = `import { Elysia, t } from 'elysia'
import { ItemsModel } from './model'

export const items = new Elysia().model({ ...shared }).get("/items", list, { response }).put("/items", put, { body, response })
`
    expect(mergeSource(existing, generated)).toContain(existing.split('\n').at(-2) ?? '')
  })
})

describe('mergeSource — modules that are new in the document', () => {
  const generated = `import {Elysia} from 'elysia'
import {items} from './modules/items'
import {other} from './modules/other'
import {tags} from './modules/tags'

export const app=new Elysia().use(items).use(other).use(tags)

if (import.meta.main) {
  app.listen(3000)
}
`
  const start = '\n\nif (import.meta.main) {\n  app.listen(3000)\n}\n'
  const elysia = "import { Elysia } from 'elysia'\n"
  const importOf = (...names: readonly string[]) =>
    names.map((name) => `import { ${name} } from './modules/${name}'\n`).join('')
  const controllerOf = (name: string, ...paths: readonly string[]) =>
    `import {Elysia} from 'elysia'\nexport const ${name}=new Elysia()${paths.map((one) => `.get(${JSON.stringify(one)},()=>{},{})`).join('')}\n`

  const all = {
    'src/modules/items/index.ts': controllerOf('items', '/items'),
    'src/modules/other/index.ts': controllerOf('other', '/other', '/other/:id'),
    'src/modules/tags/index.ts': controllerOf('tags', '/tags'),
  }

  /** What the merge makes of the entry that the user has, and what it says. */
  function mount(
    entry: string,
    files: { readonly [file: string]: string } = {},
    modules: { readonly [file: string]: string } = all,
  ) {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const surroundings = around({ 'src/index.ts': entry, ...files }, modules)
      const merged = mergeSource(entry, generated, 'src/index.ts', surroundings)
      return { merged, warnings: warn.mock.calls.map(([message]: readonly unknown[]) => message) }
    } finally {
      warn.mockRestore()
    }
  }

  it.each<[string, string, string]>([
    [
      'in its place',
      '.use(cors()).use(items).use(tags)',
      '.use(cors()).use(items).use(other).use(tags)',
    ],
    [
      'in the group that has the others',
      '.group("/v1", (app) => app.use(tags).use(items))',
      '.group("/v1", (app) => app.use(other).use(tags).use(items))',
    ],
    [
      'out of a group that has only one of them',
      '.use(items).group("/admin", (app) => app.use(tags))',
      '.use(items).use(other).group("/admin", (app) => app.use(tags))',
    ],
    [
      'before the server starts',
      '.use(tags).use(items).listen(3000)',
      '.use(other).use(tags).use(items).listen(3000)',
    ],
    [
      'whatever a hook calls by its name',
      '.derive(({ headers }) => { const other = headers.x; return { who: other } }).use(items).use(tags)',
      '.derive(({ headers }) => { const other = headers.x; return { who: other } }).use(items).use(other).use(tags)',
    ],
  ])('mounts a new module %s', (_, calls, merged) => {
    const entry = `${elysia}${importOf('items', 'tags')}\nexport const app = new Elysia()${calls}\n`
    expect(mount(entry)).toStrictEqual({
      merged: `${elysia}${importOf('items', 'tags')}import {other} from './modules/other'\n\nexport const app = new Elysia()${merged}${start}`,
      warnings: [],
    })
  })

  it('mounts it beside the others on another app of the file', () => {
    const app = (calls: string) => `const secured = new Elysia().onBeforeHandle(auth)${calls}
export const app = new Elysia().use(secured)${start}`
    const entry = `${elysia}${importOf('items', 'tags')}\n${app('.use(items).use(tags)')}`
    expect(mount(entry).merged).toBe(
      `${elysia}${importOf('items', 'tags')}import {other} from './modules/other'\n\n${app('.use(items).use(other).use(tags)')}`,
    )
  })

  it('mounts it beside the others that another file passes on', () => {
    const own = "import { items, tags } from './modules'\n"
    const files = {
      'src/modules/index.ts': "export * from './items'\nexport * from './tags'\n",
      'src/modules/items/index.ts': controllerOf('items', '/items'),
      'src/modules/tags/index.ts': controllerOf('tags', '/tags'),
    }
    const entry = `${elysia}${own}\nexport const app = new Elysia().use(items).use(tags)${start}`
    expect(mount(entry, files)).toStrictEqual({
      merged: `${elysia}${own}import {other} from './modules/other'\n\nexport const app = new Elysia().use(items).use(other).use(tags)${start}`,
      warnings: [],
    })
  })

  it('tells a module that is called index from the index of a directory', () => {
    const entry = `${elysia}import { index } from './modules/index'\nexport const app = new Elysia().use(index)${start}`
    const files = { 'src/modules/index/index.ts': controllerOf('index', '/index') }
    const { merged, warnings } = mount(entry, files, { ...all, ...files })
    expect(merged).toContain('new Elysia().use(index).use(items).use(other).use(tags)')
    expect(warnings).toStrictEqual([])
  })

  it('mounts it whatever type a file that is not there has', () => {
    const types = "import type { Env } from './env'\nimport { type Other } from './other'\n"
    const entry = `${elysia}${importOf('items', 'tags')}${types}\nexport const app = new Elysia<Env>().use(items).use(tags)\n`
    expect(mount(entry)).toMatchObject({
      merged: expect.stringContaining('.use(items).use(other).use(tags)'),
      warnings: [],
    })
  })

  // A second one is open where the user has the module behind a guard.
  it.each<[string, string, string]>([
    [
      'behind a function',
      importOf('items', 'other', 'tags'),
      '.use(withAuth(items)).use([other]).use(tags as Elysia)',
    ],
    [
      'by another path',
      `import { items as list } from '@/modules/items/index.js'\n${importOf('other', 'tags')}`,
      '.guard({ beforeHandle }, (app) => app.use(list).use(other).use(tags))',
    ],
    [
      'as it is called',
      importOf('other', 'tags'),
      ".use(import('./modules/items').then(({ items }) => items)).use(other).use(tags)",
    ],
  ])('mounts no module that is there %s', (_, imports, calls) => {
    const entry = `${elysia}${imports}\nexport const app = new Elysia()${calls}${start}`
    expect(mount(entry)).toStrictEqual({ merged: entry, warnings: [] })
  })

  it.each<[string, string, { readonly [file: string]: string }]>([
    [
      'a file beside them',
      "import { api } from './modules'",
      {
        'src/modules/index.ts': `${elysia}import { items } from './items'
import { other } from './other'
import { tags } from '../modules/tags'
export const api = new Elysia().onBeforeHandle(auth).use([items, other, tags])`,
      },
    ],
    [
      'a file that another one passes on',
      "import { api } from '@/api'",
      {
        'src/api/index.ts': "export { v1 as api } from './v1'",
        'src/api/v1.ts': `import * as all from '../modules'
export const v1 = (app: any) => app.guard({ beforeHandle }, (one: any) => one.use(Object.values(all)))`,
        'src/modules/index.ts':
          "export * from './items'\nexport * from './other'\nexport { tags } from './tags'",
      },
    ],
  ])('mounts no module that %s does', (_, own, files) => {
    const entry = `${elysia}${own}\n\nexport const app = new Elysia().use(api)${start}`
    expect(mount(entry, files)).toStrictEqual({ merged: entry, warnings: [] })
  })

  it('leaves it out where another file mounts the ones beside it, and says so', () => {
    const files = {
      'src/api.ts': `${elysia}${importOf('items', 'tags')}export const api = new Elysia().onBeforeHandle(auth).use(items).use(tags)`,
    }
    const entry = `${elysia}import { api } from './api'\n\nexport const app = new Elysia().use(api)${start}`
    expect(mount(entry, files)).toStrictEqual({
      merged: entry,
      warnings: [
        '[asphodelos] left out of src/index.ts: .use(other), as .use(tags), which is next to it, is mounted in another way',
      ],
    })
  })

  it('mounts it beside a function that is given the others', () => {
    const withAuth =
      'const withAuth = (one) => (app) => app.guard({ beforeHandle }, (inner) => inner.use(one))'
    const app = (calls: string) =>
      `${withAuth}\nexport const app = new Elysia().use(withAuth(cors))${calls}${start}`
    const entry = `${elysia}${importOf('items', 'tags')}\n${app('.use(items).use(tags)')}`
    expect(mount(entry).merged).toContain(app('.use(items).use(other).use(tags)'))
  })

  it('leaves it out where it was there before, and says so', () => {
    const entry = `${elysia}${importOf('items', 'other', 'tags')}\nexport const app = new Elysia().use(items)/* .use(other) */.use(tags)${start}`
    const files = { 'src/modules/other/index.ts': controllerOf('other', '/other') }
    expect(mount(entry, files)).toStrictEqual({
      merged: entry,
      warnings: [
        '[asphodelos] left out of src/index.ts: .use(other), as it was generated before and may be left out on purpose',
      ],
    })
  })

  it('leaves any out where a file cannot be read that may have it, and says so', () => {
    const entry = `${elysia}import { api } from '$lib/api'\n\nexport const app = new Elysia().use(api)${start}`
    const files = { 'src/modules/items/index.ts': controllerOf('items', '/items') }
    expect(mount(entry, files)).toStrictEqual({
      merged: entry,
      warnings: [
        '[asphodelos] left out of src/index.ts: .use(items), as it may be mounted in $lib/api, which cannot be read',
        '[asphodelos] left out of src/index.ts: .use(other), as its routes may be in $lib/api, which cannot be read, for GET /other',
        '[asphodelos] left out of src/index.ts: .use(tags), as its routes may be in $lib/api, which cannot be read, for GET /tags',
      ],
    })
  })

  describe('whose routes the app has', () => {
    const imports = `${elysia}${importOf('items', 'tags')}`
    const entryOf = (calls: string) =>
      `${imports}\nexport const app = new Elysia()${calls}.use(items).use(tags)${start}`

    it('mounts none that it has all of', () => {
      const entry = entryOf(".get('/other', () => 'ok').get('/other/:id', one)")
      expect(mount(entry)).toStrictEqual({ merged: entry, warnings: [] })
    })

    it.each<[string, string, { readonly [file: string]: string }]>([
      [".get('/other', () => 'ok')", ".get('/other', …) answers already, for GET /other", {}],
      [".all('/other/*', proxy)", ".all('/other/*', …) may answer already, for GET /other", {}],
      [".get('/*', page)", ".get('/*', …) may answer already, for GET /other", {}],
      ['.mount(auth.handler)', '.mount(auth.handler, …) may answer already, for GET /other', {}],
      [
        '.get(PATHS.health, health)',
        '.get(PATHS.health, …) may answer already, for GET /other',
        {},
      ],
      [
        ".mount('/other', auth.handler)",
        ".mount('/other', …) may answer already, for GET /other",
        {},
      ],
      [
        ".use(import('./plugin'))",
        ".get('/other/:id', …) of src/plugin.ts may answer already, for GET /other/:id",
        { 'src/plugin.ts': "export default (app) => app.get('/other/:id', one)" },
      ],
      [
        ".get('/:lang/about', mine)",
        ".get('/:lang/about', …) calls a parameter by another name, for GET /:locale/other",
        {},
      ],
    ])('leaves one out beside %s, and says so', (calls, reason, files) => {
      const entry = entryOf(calls)
      const lang = { 'src/modules/other/index.ts': controllerOf('other', '/:locale/other') }
      expect(mount(entry, files, calls.includes(':lang') ? lang : all)).toStrictEqual({
        merged: entry,
        warnings: [`[asphodelos] left out of src/index.ts: .use(other), as ${reason}`],
      })
    })
  })

  it('imports a module again that it mounts without an import', () => {
    const app = 'export const app = new Elysia().use(items).use(other).use(tags)'
    expect(mount(`${elysia}${importOf('items', 'tags')}\n${app}${start}`)).toStrictEqual({
      merged: `${elysia}${importOf('items', 'tags')}import {other} from './modules/other'\n\n${app}${start}`,
      warnings: [],
    })
  })

  it('mounts none in an app that is in another file, and says so', () => {
    const entry = `import { app } from './app'${start}`
    const files = {
      'src/app.ts': `${elysia}${importOf('items', 'tags')}export const app = new Elysia().use(items).use(tags)`,
    }
    expect(mount(entry, files)).toStrictEqual({
      merged: `import { app } from './app'\nimport {Elysia} from 'elysia'${start}`,
      warnings: [
        '[asphodelos] left out of src/index.ts: .use(other), as app is no chain of a new Elysia() that can be read',
      ],
    })
  })

  it.each([
    'export const app = await createApp()',
    'export const app = dev ? new Elysia().use(cors()) : new Elysia()',
  ])('mounts none where the app cannot be read, and says so: %s', (app) => {
    const entry = `${elysia}\n${app}${start}`
    expect(mount(entry)).toStrictEqual({
      merged: entry,
      warnings: [
        '[asphodelos] left out of src/index.ts: .use(items), .use(other), .use(tags), as app is no chain of a new Elysia() that can be read',
      ],
    })
  })
})

describe('mergeSource — a name that the file has for something else', () => {
  function warningsOf(existing: string, generated: string) {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(mergeSource(existing, generated, 'src/index.ts')).toBe(existing)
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
      `[asphodelos] left out of src/index.ts: .use(${name}), as it has ${name} for something else`,
    ])
  })

  it.each([
    ['declares', 'const TagSchema = t.String()'],
    ['imports from elsewhere', "import { TagSchema } from './validators'"],
  ])('does not register a component of a name that it %s, and says so', (_, own) => {
    const existing = `import { Elysia, t } from 'elysia'
import { ItemsModel } from './model'
${own}
export const items = new Elysia().get('/items', list, { query: t.Object({ tag: TagSchema }) })
`
    const generated = `import {Elysia} from 'elysia'
import {TagSchema} from '../../components/schemas'
import {ItemsModel} from './model'

export const items=new Elysia().model({Tag:TagSchema}).get("/items",()=>{},{}).post("/items",()=>{},{body:'Tag'})
`
    expect(warningsOf(existing, generated)).toStrictEqual([
      '[asphodelos] left out of src/index.ts: POST /items, as it has TagSchema for something else',
    ])
  })

  it('takes a component that it registers from where the document has it now', () => {
    const existing = `import { Elysia } from 'elysia'
import { TagSchema } from '../../schemas'

export const items = new Elysia().model({ Tag: TagSchema }).get('/items', list, { body: 'Tag' })
`
    const generated = `import {Elysia} from 'elysia'
import {TagSchema} from '../../components/schemas'

export const items=new Elysia().model({Tag:TagSchema}).get("/items",()=>{},{body:'Tag'})
`
    expect(mergeSource(existing, generated)).toBe(
      existing.replace(
        "import { TagSchema } from '../../schemas'",
        "\nimport {TagSchema} from '../../components/schemas'",
      ),
    )
  })
})

describe('mergeSource — a route that is there', () => {
  const COMPONENTS = "import { ItemSchema } from '../../components/schemas'\n"

  /** What the merge makes of a route of the user and of the generated one, in files with models. */
  function update(own: string, generated: string) {
    const { chain, warnings } = merge(
      `${COMPONENTS}export const items = new Elysia().model({ Item: ItemSchema })${own}`,
      `import {Elysia,t} from 'elysia'\n${COMPONENTS}import {ItemsModel} from './model'\n\nexport const items=new Elysia().model({Item:ItemSchema})${generated}\n`,
    )
    return { route: chain.replace(/^[\s\S]*\.model\(\{ Item: ItemSchema \}\)/u, ''), warnings }
  }

  it.each<[string, string, string, string]>([
    [
      'a check that is new, where the generator has it',
      '.get("/items", list, { beforeHandle, detail: { hide: true } })',
      '.get("/items",({query})=>{},{query:ItemsModel.listQuery,detail:{tags:[]}})',
      '.get("/items", list, { beforeHandle,query:ItemsModel.listQuery, detail: { hide: true } })',
    ],
    [
      'a check that is another one',
      '.post("/items", add, { body: ItemsModel.addBody, /* mine */ parse: "json" })',
      `.post("/items",({body})=>{},{body:'Item'})`,
      `.post("/items", add, { body: 'Item', /* mine */ parse: "json" })`,
    ],
    [
      'no check that the document has no more',
      `.get("/items", list, { query: ItemsModel.oldQuery, body: 'Item', headers: t.Object({}), detail: {} })`,
      '.get("/items",()=>{},{detail:{}})',
      '.get("/items", list, { headers: t.Object({}), detail: {} })',
    ],
    [
      'the answers, beside one of the user',
      '.get("/items", list, { response: { 200: ItemsModel.oldAnswer, 401: t.String(), 404: ItemsModel.oldFault } })',
      '.get("/items",()=>{},{response:{200:ItemsModel.listAnswer200,500:ItemsModel.fault}})',
      '.get("/items", list, { response: { 200: ItemsModel.listAnswer200, 401: t.String(),500:ItemsModel.fault } })',
    ],
    [
      'the answers where it has none, in front of its `detail`',
      '.put("/items", put, { body: \'Item\', detail: {} })',
      `.put("/items",()=>{},{body:'Item',response:{204:t.Void()},detail:{}})`,
      `.put("/items", put, { body: 'Item',response:{204:t.Void()}, detail: {} })`,
    ],
    [
      'what an empty stub is given, not one with a comment',
      '.get("/items", () => {}, { detail: {} }).put("/items", () => { /* later */ }, { detail: {} })',
      '.get("/items",({query})=>{},{detail:{}}).put("/items",({body})=>{},{detail:{}})',
      '.get("/items", ({query})=>{}, { detail: {} }).put("/items", () => { /* later */ }, { detail: {} })',
    ],
    [
      'the check of a route in a guard, below a path',
      '.guard({ beforeHandle }, (app) => app.group("/items", (one) => one.get("/:id", read, { detail: {} })))',
      '.get("/items/:id",({params})=>{},{params:ItemsModel.readParams,detail:{}})',
      '.guard({ beforeHandle }, (app) => app.group("/items", (one) => one.get("/:id", read, {params:ItemsModel.readParams, detail: {} })))',
    ],
  ])('gets %s', (_, own, generated, route) => {
    expect(update(own, generated)).toStrictEqual({ route, warnings: [] })
  })

  // One that the generator does not write is of the user, also a text that names no component.
  it.each<[string, string]>([
    ['checks of the user', '{ query: t.Object({}), response: { 200: Answer } }'],
    ['one answer of the user for all', '{ query, response: Answer }'],
    [
      'models of the user',
      `{ query: 'mine', cookie: 'session', body: 'Mine', response: { 200: 'Mine' } }`,
    ],
    [
      'the same checks written in another way',
      '{ "query": ItemsModel["listQuery"], response: { "200": \'Item\' } }',
    ],
  ])('keeps %s', (_, options) => {
    const own = `.get("/items", list, ${options})`
    const generated = `.get("/items",({query})=>{},{query:ItemsModel.listQuery,response:{200:'Item'},detail:{}})`
    expect(update(own, generated)).toStrictEqual({ route: own, warnings: [] })
  })

  // The parts are called after the operation, whose id may be the one of another route now.
  it('gets its own part of the model where it has that of another route', () => {
    const [own, generated] = [
      ['x', 'y'],
      ['y', 'x'],
    ].map(
      ([one, other]) =>
        `.get("/a", a, {query:ItemsModel.${one}Query,detail:{}}).get("/b", b, {query:ItemsModel.${other}Query,detail:{}})`,
    )
    expect(update(own ?? '', generated ?? '').route).toBe(generated ?? '')
  })

  it.each<[string, string, string]>([
    [
      'of a check that goes',
      '{ query: ItemsModel.old, /* admins only */ beforeHandle: admin }',
      '{ /* admins only */ beforeHandle: admin }',
    ],
    [
      'above and behind it',
      '{\n // one\n query: ItemsModel.old, // two\n beforeHandle: admin, // three\n}',
      '{\n // one\n  // two\n beforeHandle: admin, // three\n}',
    ],
    [
      'behind the last one',
      '{ beforeHandle: admin, // one\n query: ItemsModel.old // two\n}',
      '{ beforeHandle: admin // one\n  // two\n}',
    ],
    ['in an object that has nothing else', '{ query: ItemsModel.old /* one */ }', '{  /* one */ }'],
  ])('keeps a comment %s', (_, options, left) => {
    expect(
      update(`.get("/items", list, ${options})`, '.get("/items",()=>{},{detail:{}})'),
    ).toStrictEqual({
      route: `.get("/items", list, ${left})`,
      warnings: [],
    })
  })

  it('has the names of the document for the parameters in its path', () => {
    const own =
      '.get("/items/:id?/tags/:tag-name", read, { detail: {} }).put("items/:id/", () => {}, { detail: {} })'
    const generated =
      '.get("/items/:itemId/tags/:tag",()=>{},{detail:{}}).put("/items/:itemId",()=>{},{detail:{}})'
    expect(update(own, generated)).toStrictEqual({
      route:
        '.get("/items/:itemId?/tags/:tag", read, { detail: {} }).put("items/:itemId/", () => {}, { detail: {} })',
      warnings: [
        '[asphodelos] renamed a parameter in src/modules/items/index.ts: GET /items/:itemId/tags/:tag, whose handler or hooks may read the old name',
      ],
    })
  })

  // Elysia lets a hook that is behind a route without options hold for it: with them it would be open.
  it.each(['', ', {}'])('writes no checks where a route has `%s` for options', (options) => {
    const own = `.get("/items/:id", read${options}).onBeforeHandle(auth)`
    const generated =
      '.get("/items/:itemId",({params})=>{},{params:ItemsModel.readParams,detail:{}})'
    expect(update(own, generated)).toStrictEqual({
      route: own.replace(':id', ':itemId'),
      warnings: [
        '[asphodelos] renamed a parameter in src/modules/items/index.ts: GET /items/:itemId, whose handler or hooks may read the old name',
        '[asphodelos] not updated in src/modules/items/index.ts: GET /items/:itemId, as it has no options',
      ],
    })
  })

  // Elysia throws at two names for the parameter at one place.
  it('renames a parameter with a new route beside it', () => {
    const generated = controller('get /:locale/items', 'get /:locale/tags', 'post /:lang')
    const own = 'export const items = new Elysia().get("/:lang/items", list, {detail:{}})'
    expect(merge(own, generated)).toStrictEqual({
      chain: `${own.replace(':lang', ':locale')}.get("/:locale/tags",()=>{},{detail:{}}).post("/:lang",()=>{},{detail:{}})`,
      warnings: [
        '[asphodelos] renamed a parameter in src/modules/items/index.ts: GET /:locale/items, whose handler or hooks may read the old name',
      ],
    })
  })

  it.each<[string, string, { readonly [file: string]: string }]>([
    ['.get("/:lang/mine", mine)', '.get("/:lang/mine", …) calls a parameter by another name', {}],
    // A call in another file that cannot be read may have the old name as well.
    [
      '',
      '[…](path, …) of src/loop.ts may call a parameter by the old name',
      {
        'src/index.ts': `${IMPORTS}import { items } from './modules/items'\nimport { loop } from './loop'\nexport const app = new Elysia().use(items).use(loop)\n`,
        'src/loop.ts': `${IMPORTS}export const loop = new Elysia()\nfor (const [method, path] of all) loop[method](path, read)\n`,
      },
    ],
  ])(
    'keeps the name of a parameter, and leaves out what has the new one, beside %p',
    (call, why, files) => {
      const own = 'export const items = new Elysia().get("/:lang/items", list, {detail:{}})'
      const generated = controller('get /:locale/items', 'get /:locale/tags')
      const { chain, warnings } = merge(`${own}${call}`, generated, files)
      expect(chain).toBe(`${own}${call}`)
      expect(warnings).toStrictEqual([
        '[asphodelos] left out of src/modules/items/index.ts: GET /:locale/tags, as .get("/:lang/items", …) calls a parameter by another name',
        `[asphodelos] not updated in src/modules/items/index.ts: GET /:locale/items, as ${why}`,
      ])
    },
  )

  it('knows of the names that another module gets in this run', () => {
    const app = `import { Elysia } from 'elysia'
import { items } from './modules/items'

export const app = new Elysia().use(items)
`
    const entry = `import {Elysia} from 'elysia'
import {items} from './modules/items'
import {tags} from './modules/tags'

export const app=new Elysia().use(items).use(tags)
`
    const items = (chain: string) =>
      `${IMPORTS}\nexport const items = new Elysia().get("/:lang/items", list, {detail:{}})${chain}\n`
    const mount = (chain: string) => {
      const files = { 'src/index.ts': app, [CONTROLLER]: items(chain) }
      const modules = {
        [CONTROLLER]: controller('get /:locale/items'),
        'src/modules/tags/index.ts': controller('get /:locale/tags').replace('items', 'tags'),
      }
      const warn = spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const merged = mergeSource(app, entry, 'src/index.ts', around(files, modules))
        return { isMounted: merged.includes('.use(tags)'), warnings: warn.mock.calls.flat() }
      } finally {
        warn.mockRestore()
      }
    }
    expect(mount('')).toStrictEqual({ isMounted: true, warnings: [] })
    expect(mount('.get("/:lang/mine", mine)')).toStrictEqual({
      isMounted: false,
      warnings: [
        '[asphodelos] left out of src/index.ts: .use(tags), as .get("/:lang/mine", …) of src/modules/items/index.ts calls a parameter by another name, for GET /:locale/tags',
      ],
    })
  })

  it('knows of them where the other module has the route on another app', () => {
    const items = `${IMPORTS}\nexport const items = new Elysia().get("/:lang/items", list, {detail:{}})\n`
    const files = {
      [CONTROLLER]: items,
      'src/modules/tags/index.ts': `${IMPORTS}\nconst secured = new Elysia().get("/:lang/tags", tag, {detail:{}})\nexport const tags = new Elysia().use(secured)\n`,
      'src/index.ts': `${IMPORTS}import { items } from './modules/items'\nimport { tags } from './modules/tags'\n\nexport const app = new Elysia().use(items).use(tags)\n`,
    }
    const modules = {
      [CONTROLLER]: controller('get /:locale/items'),
      'src/modules/tags/index.ts': controller('get /:locale/tags').replace('items', 'tags'),
    }
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const generated = controller('get /:locale/items')
      expect(mergeSource(items, generated, CONTROLLER, around(files, modules))).toBe(
        items.replace(':lang', ':locale'),
      )
    } finally {
      warn.mockRestore()
    }
  })

  // `/documents:search` may be a text of the document, so what is behind a colon there is no name.
  it('leaves a path as it is that has another name behind a text', () => {
    const own = 'export const items = new Elysia().get("/v:older/items", list, { detail: {} })'
    expect(merge(own, controller('get /v:version/items'))).toStrictEqual({
      chain: own,
      warnings: [
        '[asphodelos] not updated in src/modules/items/index.ts: GET /v:version/items, as its path is written in another way',
      ],
    })
  })

  // One call is for two routes of the document then.
  it('updates an app that is mounted twice where both routes say the same', () => {
    const own = (options: string) =>
      `const crud = new Elysia().get("/:id", read, ${options})\nexport const items = new Elysia().group("/items", (app) => app.use(crud)).group("/tags", (app) => app.use(crud))`
    const generated = (id: string) =>
      controller('get /items/:id', `get /tags/${id}`).replaceAll('{detail', '{body:t.Void(),detail')
    const { chain, warnings } = merge(own('{ detail: {} }'), generated(':id'))
    expect(chain).toBe(own('{body:t.Void(), detail: {} }'))
    expect(warnings).toStrictEqual([])
    expect(merge(own('{ detail: {} }'), generated(':tagId'))).toStrictEqual({
      chain: own('{ detail: {} }'),
      warnings: [
        '[asphodelos] not updated in src/modules/items/index.ts: GET /items/:id, GET /tags/:tagId, as its call is the one of another route too',
      ],
    })
  })

  it('writes components to the app that has the route, also one without parentheses', () => {
    const own = (chain: string) =>
      `const base = ${chain}\nexport const items = new Elysia().use(base)`
    const generated = controller('post /items')
      .replace('{detail', "{body:'Item',detail")
      .replace('new Elysia()', 'new Elysia().model({Item:ItemSchema})')
      .replace(
        'import {ItemsModel}',
        "import {ItemSchema} from '../../components/schemas'\nimport {ItemsModel}",
      )
    const { chain } = merge(own("new Elysia\nbase.post('/items', add, { detail: {} })"), generated)
    expect(chain).toEndWith(
      own(
        "new Elysia().model({Item:ItemSchema})\nbase.post('/items', add, {body:'Item', detail: {} })",
      ),
    )
  })

  const HIDING = 'as its own headers would hide all others from your code'

  // Elysia gives hooks the declared headers only, and takes a check of a route in place of a guard's.
  it.each<[string, string, string, { readonly [file: string]: string }]>([
    [HIDING, '.get("/items", list, { detail: {} })', '', {}],
    [HIDING, '.get("/items", ({headers})=>{}, { beforeHandle: isOwner, detail: {} })', '', {}],
    [HIDING, '.get("/items", ({headers})=>{}, { detail: {} })', '.onBeforeHandle(auth)', {}],
    [HIDING, '.get("/items", ({headers})=>{}, { detail: {} })', '.use(bearer())', {}],
    [
      HIDING,
      '.get("/items", ({headers})=>{}, { detail: {} })',
      '',
      {
        'src/index.ts': `${IMPORTS}import { items } from './modules/items'\nexport const app = new Elysia().derive(user).use(items)\n`,
      },
    ],
    [
      'as its own headers would replace that of a guard',
      '.get("/items", ({headers})=>{}, { detail: {} })',
      '',
      {
        'src/index.ts': `${IMPORTS}import { items } from './modules/items'\nexport const app = new Elysia().guard({ headers: Key }).use(items)\n`,
      },
    ],
  ])('writes no headers, %s: %s after `%s`', (why, route, hook, files) => {
    const own = `export const items = new Elysia()${hook}${route}`
    const generated = controller('get /items')
      .replace('()=>', '({headers})=>')
      .replace('{detail', '{headers:ItemsModel.listHeaders,detail')
    expect(merge(own, generated, files)).toStrictEqual({
      chain: own,
      warnings: [`[asphodelos] not updated in src/modules/items/index.ts: GET /items, ${why}`],
    })
  })

  const ELYSIA = "import { Elysia } from 'elysia'\n"
  const GUARD = 'guard({ query: t.Object({ key: t.String() }) })'
  const REPLACING = 'as its own query would replace that of a guard'
  const HIDING_QUERY = 'as its own query would hide all others from your code'

  // A guard holds for all that is mounted behind it, whatever file gives it to the app.
  it.each<[string, string, { readonly [file: string]: string }]>([
    [
      'a function of another file',
      REPLACING,
      {
        'src/index.ts': `${ELYSIA}import { secure } from './secure'\nimport { items } from './modules/items'\nexport const app = new Elysia().use(secure).use(items)\n`,
        'src/secure.ts': `export const secure = (app) => app.${GUARD}\n`,
      },
    ],
    [
      'a function that makes the app',
      REPLACING,
      {
        'src/index.ts': `import { createApp } from './create'\nimport { items } from './modules/items'\nexport const app = createApp().use(items)\n`,
        'src/create.ts': `${ELYSIA}export function createApp() { return new Elysia().${GUARD} }\n`,
      },
    ],
    [
      'the app that another file goes on with',
      REPLACING,
      {
        'src/index.ts': `import { base } from './base'\nimport { items } from './modules/items'\nexport const app = base.use(items)\n`,
        'src/base.ts': `${ELYSIA}export const base = new Elysia().${GUARD}\n`,
      },
    ],
    [
      'the app behind a file that passes the modules on',
      REPLACING,
      {
        'src/index.ts': `${ELYSIA}import { items } from './modules'\nexport const app = new Elysia().${GUARD}.use(items)\n`,
        'src/modules/index.ts': "export { items } from './items'\n",
      },
    ],
    [
      'the app that imports it by a call',
      REPLACING,
      {
        'src/index.ts': `${ELYSIA}export const app = new Elysia().${GUARD}.use(import('./modules/items').then(({ items }) => items))\n`,
      },
    ],
    [
      'a hook that reads another one',
      HIDING_QUERY,
      {
        'src/index.ts': `${ELYSIA}import { items } from './modules/items'\nimport { hasKey } from './key'\nexport const app = new Elysia().onBeforeHandle(hasKey).use(items)\n`,
        'src/key.ts': 'export const hasKey = (context) => check(context.query.api_key)\n',
      },
    ],
  ])('writes no query where %s has one', (_, why, files) => {
    const own = 'export const items = new Elysia().get("/items", list, {detail:{}})'
    const generated = controller('get /items').replace(
      '{detail',
      '{query:ItemsModel.listQuery,detail',
    )
    expect(merge(own, generated, files)).toStrictEqual({
      chain: own,
      warnings: [`[asphodelos] not updated in ${CONTROLLER}: GET /items, ${why}`],
    })
  })

  it('writes one beside a package and what another file does for its own routes', () => {
    const files = {
      'src/index.ts': `${ELYSIA}import { cors } from '@elysiajs/cors'\nimport { items } from './modules/items'\nimport { tags } from './tags'\nexport const app = new Elysia().use(cors()).use(tags).use(items)\n`,
      'src/tags.ts': `${ELYSIA}export const tags = new Elysia().${GUARD}.get('/tags', ({ query }) => query.key)\n`,
    }
    const own = 'export const items = new Elysia().get("/items", ({ body }) => body, {detail:{}})'
    const generated = controller('get /items').replace(
      '{detail',
      '{query:ItemsModel.listQuery,detail',
    )
    expect(merge(own, generated, files)).toStrictEqual({
      chain: own.replace('{detail', '{query:ItemsModel.listQuery,detail'),
      warnings: [],
    })
  })

  it('writes any check to a stub that no code of the user is around', () => {
    const generated = controller('post /items').replace(
      '()=>{},{',
      '({headers,cookie,body})=>{},{headers:ItemsModel.h,cookie:ItemsModel.c,body:ItemsModel.b,',
    )
    const files = {
      'src/index.ts': `${IMPORTS}import pkg from '../package.json'\nimport { items } from './modules/items'\nexport const app = new Elysia().use(items)\nif (import.meta.main) console.log(pkg.version)\n`,
    }
    const own = 'export const items = new Elysia().post("/items", () => {}, {detail:{}})'
    expect(merge(own, generated, files)).toStrictEqual({
      chain:
        'export const items = new Elysia().post("/items", ({headers,cookie,body})=>{}, {headers:ItemsModel.h,cookie:ItemsModel.c,body:ItemsModel.b,detail:{}})',
      warnings: [],
    })
  })

  it.each<[string, string, string]>([
    [
      'a body, which the handler reads from the request',
      '.post("/items", async ({ request }) => save(await request.text()), { detail: {} })',
      'your code may read its request, which a body check does',
    ],
    [
      'a body that a hook reads',
      '.onBeforeHandle(async ({ request }) => verify(await request.text())).post("/items", add, { detail: {} })',
      'your code may read its request, which a body check does',
    ],
    [
      'a check that a guard has, but the others',
      '.guard({ body: Mine }, (app) => app.post("/items", add, { detail: {} }))',
      'its own body would replace that of a guard',
    ],
  ])('writes no check for %s', (_, own, why) => {
    const generated =
      '.post("/items",({body})=>{},{query:ItemsModel.q,body:ItemsModel.b,detail:{}})'
    expect(update(own, generated)).toStrictEqual({
      route: own.replace('{ detail', '{query:ItemsModel.q, detail'),
      warnings: [`[asphodelos] not updated in src/modules/items/index.ts: POST /items, as ${why}`],
    })
  })

  // `params.id` is `undefined` in the hook then, so it would let everyone in.
  it.each([
    ['.get("/items/:id", () => {}, { beforeHandle: isOwner, detail: {} })', ''],
    ['.get("/items/:id", () => {}, { detail: {} })', '.onBeforeHandle(isOwner)'],
  ])('says of a stub with a hook that a parameter has another name: %s', (route, hook) => {
    const own = `export const items = new Elysia()${hook}${route}`
    expect(merge(own, controller('get /items/:itemId'))).toStrictEqual({
      chain: own.replace(':id', ':itemId'),
      warnings: [
        '[asphodelos] renamed a parameter in src/modules/items/index.ts: GET /items/:itemId, whose handler or hooks may read the old name',
      ],
    })
  })

  it.each<[string, string, string]>([
    ['its options are written elsewhere', '.get("/items/:id", read, options)', ''],
    [
      'its options are written elsewhere',
      '.get("/items/:id", read, { ...options, detail: {} })',
      '',
    ],
    [
      'its path is written elsewhere',
      '.group("/items/:key", (app) => app.get("", read, { detail: {} }))',
      '',
    ],
    // With its parameter called `:id` the check would refuse every request.
    [
      'a check of yours has the old name of a parameter',
      '.get("/items/:key", read, { params: t.Object({ key: t.String() }) })',
      '',
    ],
    ['its options are written elsewhere', '.get("/items/:key", read, { ...options })', ''],
    [
      'a check of yours has the old name of a parameter',
      '.guard({ params: Key }, (app) => app.get("/items/:key", read, { detail: {} }))',
      '',
    ],
    [
      'a check of yours has the old name of a parameter',
      '.guard(hooks).get("/items/:key", read, { detail: {} })',
      '',
    ],
    [
      'its options are written elsewhere',
      '.get("/items/:id", read, { params: ItemsModel.p, response: { ...faults } })',
      '',
    ],
    [
      '.get(PATHS.key, …) may call a parameter by the old name',
      '.get("/items/:key", read, { detail: {} }).get(PATHS.key, readKey)',
      '',
    ],
    [
      'it has ItemsModel for something else',
      '.get("/items/:id", read, { detail: {} })',
      'const ItemsModel = {}',
    ],
  ])('stays where %s, and says so', (why, own, more) => {
    const chain = `${more}\nexport const items = new Elysia()${own}`.trim()
    const generated = controller('get /items/:id').replace(
      '{detail',
      "{params:ItemsModel.p,response:{200:'Item'},detail",
    )
    const existing = more === '' ? IMPORTS : IMPORTS.replace(/import \{ ItemsModel.*\n/u, '')
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const code = `${existing}\n${chain}\n`
      expect(mergeSource(code, generated, CONTROLLER, around({ [CONTROLLER]: code }))).toBe(code)
      expect(warn.mock.calls).toStrictEqual([
        [`[asphodelos] not updated in ${CONTROLLER}: GET /items/:id, as ${why}`],
      ])
    } finally {
      warn.mockRestore()
    }
  })

  // Elysia throws at two names for the parameter at one place.
  it.each<[string, string, string, { readonly [file: string]: string }]>([
    [
      'a route in a condition',
      '',
      ".get('/:lang/debug', …) of src/index.ts calls a parameter by another name",
      {
        'src/index.ts': `${ELYSIA}import { items } from './modules/items'\nexport const app = new Elysia().use(items)\nif (debugging) app.get('/:lang/debug', debug)\n`,
      },
    ],
    [
      'a guard of another app of the file',
      'const checked = new Elysia().guard({ as: "scoped", params: Lang })\n',
      'a check of yours has the old name of a parameter',
      {},
    ],
  ])('keeps the name of a parameter that %s has too', (_, front, why, files) => {
    const own = `${front}export const items = new Elysia().get("/:lang/items", list, { detail: {} })`
    expect(merge(own, controller('get /:locale/items'), files)).toStrictEqual({
      chain: own,
      warnings: [`[asphodelos] not updated in ${CONTROLLER}: GET /:locale/items, as ${why}`],
    })
  })

  it('keeps both routes of a call where one of them cannot have another name', () => {
    const own =
      "const crud = new Elysia().get('/:id', read)\nexport const items = new Elysia().group('/items', (app) => app.use(crud)).group('/tags', (app) => app.use(crud)).get('/tags/:id/mine', mine)"
    expect(merge(own, controller('get /items/:key', 'get /tags/:key'))).toStrictEqual({
      chain: own,
      warnings: [
        `[asphodelos] not updated in ${CONTROLLER}: GET /items/:key, GET /tags/:key, as .get('/tags/:id/mine', …) calls a parameter by another name`,
      ],
    })
  })

  // Elysia throws at a name that no app registers, and takes what the user has by it.
  it.each<[string, string, string]>([
    [
      'an app that a function makes',
      "createRouter().model({ Tag: TagSchema }).post('/items', add, { body: 'Tag', detail: {} })\nconst createRouter = () => new Elysia()",
      "nothing is seen to register 'Item' for it",
    ],
    [
      'an app with a model of the user',
      "new Elysia().model({ Tag: TagSchema, Item: Mine }).post('/items', add, { body: 'Tag', detail: {} })",
      "its app has 'Item' for something else",
    ],
  ])('writes no component for %s', (_, app, why) => {
    const own = `import { TagSchema } from '../../components/schemas'\n\nexport const items = ${app}`
    const generated = `import {Elysia} from 'elysia'\n${COMPONENTS}\nexport const items=new Elysia().model({Item:ItemSchema}).post("/items",()=>{},{body:'Item',detail:{}})\n`
    expect(merge(own, generated)).toStrictEqual({
      chain: own,
      warnings: [`[asphodelos] not updated in ${CONTROLLER}: POST /items, as ${why}`],
    })
  })

  it('writes one for an app that a function makes where the file registers it', () => {
    const own = `${COMPONENTS}\nconst createRouter = () => new Elysia()\nexport const items = createRouter().model({ Item: ItemSchema }).post('/items', add, { detail: {} })`
    const generated = `import {Elysia} from 'elysia'\n${COMPONENTS}\nexport const items=new Elysia().model({Item:ItemSchema}).post("/items",()=>{},{response:{200:'Item'},detail:{}})\n`
    expect(merge(own, generated)).toStrictEqual({
      chain: own.replace('{ detail', "{response:{200:'Item'}, detail"),
      warnings: [],
    })
  })

  it('says of a route in another file of the user that its checks are other ones', () => {
    const generated = controller('get /items/:id', 'put /items/:id').replaceAll(
      '{detail',
      '{params:ItemsModel.readParams,detail',
    )
    const own = 'export const items = new Elysia().use(reads)'
    const reads = (options: string) => ({
      'src/modules/items/reads.ts': `${IMPORTS}export const reads = new Elysia({ prefix: '/items' }).get('/:id', read, ${options}).put('/:id', put, { params: t.Object({}) })\n`,
    })
    const imported = "import { reads } from './reads'\n"
    const { warnings } = merge(`${imported}${own}`, generated, reads('{ detail: {} }'))
    expect(warnings).toStrictEqual([
      '[asphodelos] not updated in src/modules/items/index.ts: GET /items/:id, as its checks in src/modules/items/reads.ts are not those of the document',
    ])
    const settled = reads('{ params: ItemsModel.readParams }')
    expect(merge(`${imported}${own}`, generated, settled).warnings).toStrictEqual([])
    expect(
      merge(`${imported}${own}`, generated.replaceAll(':id', ':itemId'), settled).warnings,
    ).toStrictEqual([
      '[asphodelos] not updated in src/modules/items/index.ts: GET /items/:itemId, PUT /items/:itemId, as a parameter of it has another name in src/modules/items/reads.ts',
    ])
  })

  // The module of the components no longer exports them, and the app would not load.
  it('takes out the components that the document has no more', () => {
    const existing = `import { Elysia } from 'elysia'
import { FaultSchema, ItemSchema, OldSchema } from '../../components/schemas'
import { mine as MineSchema } from './mine'

const isOld = Value.Check(OldSchema, {})
export const items = new Elysia().model({ Fault: FaultSchema, Mine: MineSchema, Item: ItemSchema, Old: OldSchema }).get("/items", list, { response: { 200: 'Item', 404: 'Fault', 409: 'Mine' } })
`
    const generated = `import {Elysia} from 'elysia'
import {TagSchema} from '../../components/schemas'

export const items=new Elysia().model({Tag:TagSchema}).get("/items",()=>{},{response:{200:'Tag'}})
`
    const components = { from: '../../components/schemas', names: new Set(['TagSchema']) }
    const project = { ...around({ [CONTROLLER]: existing }), components }
    const merged = mergeSource(existing, generated, CONTROLLER, project)
    expect(merged).toBe(`import { Elysia } from 'elysia'
import { OldSchema,TagSchema } from '../../components/schemas'
import { mine as MineSchema } from './mine'

const isOld = Value.Check(OldSchema, {})
export const items = new Elysia().model({ Mine: MineSchema,Tag:TagSchema }).get("/items", list, { response: { 200: 'Tag', 409: 'Mine' } })
`)
    expect(mergeSource(merged, generated, CONTROLLER, project)).toBe(merged)
  })

  /** The merge of a controller with models, where the document has only the component `Item`. */
  function withoutOld(chain: string, generated: string, from = '../../components/schemas') {
    const existing = `${IMPORTS}import { ItemSchema, OldSchema } from '${from}'\n\n${chain}\n`
    const components = { from, names: new Set(['ItemSchema']) }
    const project = { ...around({ [CONTROLLER]: existing }), components }
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const merged = mergeSource(existing, generated, CONTROLLER, project)
      return { existing, merged, warnings: warn.mock.calls.flat() }
    } finally {
      warn.mockRestore()
    }
  }

  it('takes them out of any app of the file, also of one that is mounted twice', () => {
    const chain = (models: string) =>
      `const models = new Elysia().model({ ${models} })\nexport const items = new Elysia().group('/a', (app) => app.use(models)).group('/b', (app) => app.use(models)).get('/items', list, { detail: {} })`
    const { merged } = withoutOld(
      chain('Item: ItemSchema, Old: OldSchema'),
      controller('get /items'),
    )
    expect(merged).toBe(
      `${IMPORTS}import { ItemSchema } from '../../components/schemas'\n\n${chain('Item: ItemSchema')}\n`,
    )
  })

  // A package may export what the user has beside the components.
  it('leaves what comes from a package or has another name than the generator gives it', () => {
    const chain = (name: string) =>
      `export const items = new Elysia().model({ ${name}: OldSchema }).get('/items', list, { response: { 401: '${name}' } })`
    for (const [name, from] of [
      ['Old', '@acme/schemas'],
      ['Session', '../../components/schemas'],
    ] as const) {
      const { existing, merged } = withoutOld(chain(name), controller('get /items'), from)
      expect(merged).toBe(existing)
    }
  })

  it('says which routes still name one that is gone', () => {
    const chain = (models: string) =>
      `export const items = new Elysia().model({ Item: ItemSchema${models} }).get('/items', list, { response: 'Old' }).post('/old', add, { body: 'Old' })`
    const { merged, warnings } = withoutOld(chain(', Old: OldSchema'), controller('get /items'))
    expect(merged).toContain(chain(''))
    expect(warnings).toStrictEqual([
      "[asphodelos] not updated in src/modules/items/index.ts: GET /items, POST /old, as 'Old' in them is no component of the document any more",
    ])
  })

  it('says which guards still name one that is gone', () => {
    const own =
      "export const items = new Elysia().model({ Old: OldSchema }).guard({ response: { 401: 'Old' } }).group('/items', { body: 'Old' }, (app) => app.get('', list))"
    const { warnings } = withoutOld(own, controller('get /items'))
    expect(warnings).toStrictEqual([
      `[asphodelos] not updated in ${CONTROLLER}: .guard(…), .group(/items, …), as 'Old' in them is no component of the document any more`,
    ])
  })

  it('keeps the comments in the braces of an import', () => {
    const existing = `import { Elysia } from 'elysia'
import {
  // the row of the list
  ItemSchema, // as the table has it
  OldSchema,
} from '../../components/schemas'

export const items = new Elysia().model({ Item: ItemSchema, Old: OldSchema })
`
    const generated = `import {Elysia} from 'elysia'
import {ItemSchema} from '../../components/schemas'

export const items=new Elysia().model({Item:ItemSchema})
`
    const project = around({ [CONTROLLER]: existing })
    expect(mergeSource(existing, generated, CONTROLLER, project)).toBe(
      existing.replace('\n  OldSchema,', '').replace(', Old: OldSchema', ''),
    )
  })

  it('writes no component whose constant the file has for something else', () => {
    const chain = `const TagSchema = t.Object({ mine: t.String() })\nexport const items = new Elysia().model({ Item: ItemSchema }).post('/items', add, { body: 'Item' })`
    const generated = `import {Elysia} from 'elysia'\nimport {TagSchema} from '../../components/schemas'\n\nexport const items=new Elysia().model({Tag:TagSchema}).post("/items",()=>{},{body:'Tag',detail:{}})\n`
    const { merged, warnings } = withoutOld(chain, generated)
    expect(merged).toContain(chain)
    expect(warnings).toStrictEqual([
      '[asphodelos] not updated in src/modules/items/index.ts: POST /items, as it has TagSchema for something else',
    ])
  })

  it('imports no component that only the generated file registers', () => {
    const existing =
      "import { Elysia } from 'elysia'\n\nexport const items = new Elysia().model({}).get('/items', list, { detail: {} })\n"
    const generated = `import {Elysia} from 'elysia'\n${COMPONENTS}\nexport const items=new Elysia().model({Item:ItemSchema}).get("/items",()=>{},{detail:{}})\n`
    expect(mergeSource(existing, generated)).toBe(existing)
  })
})
