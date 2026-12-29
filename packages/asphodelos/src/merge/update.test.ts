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
function merge(chain: string, generated: string, files: Parameters<typeof mergeSource>[3] = []) {
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const merged = mergeSource(`${IMPORTS}\n${chain}\n`, generated, 'items/index.ts', files)
    const warnings = warn.mock.calls.map(([message]: readonly unknown[]) => message)
    expect(mergeSource(merged, generated, 'items/index.ts', files)).toBe(merged)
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
      'to the app, not to another that it mounts',
      ['get /items', 'post /items'],
      'const reads = new Elysia().get(`/items`, list, {detail:{}})\nexport const items = new Elysia().use(reads)',
      'const reads = new Elysia().get(`/items`, list, {detail:{}})\nexport const items = new Elysia().use(reads).post("/items",()=>{},{detail:{}})',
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
    [
      'whose parameter has another name',
      'get /items/:id/tags',
      '.get("/items/:key/tags", list, {detail:{}})',
    ],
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
  ])('adds none for a route that is there %s', (_, route, link) => {
    const chain = `export const items = new Elysia()${link}`
    expect(merge(chain, controller(route))).toStrictEqual({ chain, warnings: [] })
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
      'a function that is mounted in a group',
      "const reads = (app) => app.get('/tags', list)\nexport const items = new Elysia().group('/items', reads)",
      ".get('/tags', …) may answer already",
    ],
    [
      'an app that is mounted below a prefix',
      "const reads = new Elysia().get('/tags', list)\nexport const items = new Elysia({ prefix: '/items' }).use(reads)",
      ".get('/tags', …) may answer already",
    ],
    [
      'a loop',
      'export const items = new Elysia()\nfor (const [method, path] of ROUTES) items[method](path, list)',
      '[…](path, …) may answer already',
    ],
    [
      'a file that it does not show',
      'export const items = new Elysia().use(reads)',
      'its routes may be in what it mounts',
    ],
    [
      'an app that is made elsewhere',
      'export const items = await createItems()',
      'its items is no chain of a new Elysia() that can be read',
    ],
    [
      'a function',
      'export const items = (app) => { console.log(1); return app.use(cors()) }',
      'its items is no chain of a new Elysia() that can be read',
    ],
    [
      'a function by its name',
      'export function items(app) { return app.use(cors()) }',
      'its items is no chain of a new Elysia() that can be read',
    ],
    [
      'an app by another name',
      'const server = new Elysia().use(cors())\nexport { server as items }',
      'its items is no chain of a new Elysia() that can be read',
    ],
    [
      // Elysia throws where two routes call the parameter at one place by two names.
      'another name of a parameter',
      "export const items = new Elysia().get('/:item/:tag', one)",
      ".get('/:item/:tag', …) calls a parameter by another name",
    ],
  ])('adds none beside %s, and says so', (_, chain, reason) => {
    const route = chain.includes(':item') ? 'get /:items/tags' : 'get /items/tags'
    const path = route.slice('get '.length)
    expect(merge(chain, controller(route))).toStrictEqual({
      chain,
      warnings: [`[asphodelos] GET ${path} cannot be added to items/index.ts, as ${reason}`],
    })
  })

  it('reads the slash at the end past a wildcard', () => {
    const chain = `const list = new Elysia().get("/", all)
export const items = new Elysia().get("/items/w/*", any).group("/items", (app) => app.use(list))`
    expect(merge(chain, controller('post /items')).chain).toBe(
      chain.replace('app.use(list))', 'app.use(list)).post("/items/",()=>{},{detail:{}})'),
    )
  })

  it('looks into the files that the file imports', () => {
    const chain = `import { reads } from './reads'
import { http } from './http'

export const items = new Elysia().use(reads)`
    const code = "import { Elysia } from 'elysia'\nexport const reads = new Elysia()"
    const files = [
      { from: './reads', code: `${code}.get('/items', list).get('/tags', tags)` },
      { from: './http', code: "export const load = (path) => http.get('/items/:id', path)" },
    ]
    const routes = ['get /items', 'get /items/tags', 'get /items/:id']
    expect(merge(chain, controller(...routes), files)).toStrictEqual({
      chain: `${chain}.get("/items/:id",()=>{},{detail:{}})`,
      warnings: [
        "[asphodelos] GET /items/tags cannot be added to items/index.ts, as .get('/tags', …) of ./reads may answer already",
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

export const items = new elysia.Elysia().get("/items", list)
`
    const read = generated.replace("body:'Tag'", "body:'Tag',query:ItemsModel.putQuery")
    expect(mergeSource(existing, read)).toBe(`import * as elysia from 'elysia'
import {PetSchema,TagSchema} from '../../components/schemas'

import {t} from 'elysia'
import {ItemsModel} from './model'

export const items = new elysia.Elysia().model({Tag:TagSchema}).get("/items", list).put("/items",({body})=>{},{body:'Tag',query:ItemsModel.putQuery,response:{204:t.Void()}})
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

export const items = new Elysia()${own}.get("/items", list)
`
    const put = `.put("/items",({body})=>{},{body:'Tag',response:{204:t.Void()}})`
    expect(mergeSource(existing, generated)).toBe(
      existing.replace(`${own}.get("/items", list)`, `${merged}.get("/items", list)${put}`),
    )
  })

  it('registers nothing where no new route names it', () => {
    const existing = `import { Elysia, t } from 'elysia'
import { ItemsModel } from './model'

export const items = new Elysia().model({ ...shared }).get("/items", list).put("/items", put)
`
    expect(mergeSource(existing, generated)).toContain('.model({ ...shared }).get("/items", list)')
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
    [
      'in front of a statement that is new too',
      "import { items } from './modules/items'\nimport { tags } from './modules/tags'\n",
      'export const app = new Elysia().use(withAuth(tags)).use(items)',
      'export const app = new Elysia().use(withAuth(tags)).use(items).use(other)',
    ],
  ])('mounts a new module %s', (_, imports, chain, merged) => {
    expect(mergeSource(`${elysia}${imports}\n${chain}\n`, generated)).toBe(
      `${elysia}${imports}import {other} from './modules/other'\n\n${merged}${start}`,
    )
  })

  // A second one is open where the user has the module behind a guard.
  it.each<[string, string, string]>([
    [
      'behind a function',
      "import { items } from './modules/items'\n",
      '.use(withAuth(items)).use([other]).use(tags as Elysia)',
    ],
    [
      'by another path',
      "import { items as list } from '@/modules/items'\n",
      '.guard({ beforeHandle }, (app) => app.use(list).use(other).use(tags))',
    ],
    ['as it is called', '', ".use(import('./modules/items')).use(other).use(tags)"],
  ])('mounts no module that is there %s', (_, own, calls) => {
    const imports = `${own}import { other } from './modules/other'\nimport { tags } from './modules/tags'\n`
    const existing = `${elysia}${imports}\nexport const app = new Elysia()${calls}${start}`
    expect(mergeSource(existing, generated)).toBe(existing)
  })

  it('mounts no module that a file does which it imports', () => {
    const existing = `${elysia}import { api } from './api'\n\nexport const app = new Elysia().use(api)${start}`
    const modules = ['items', 'other', 'tags']
    const code = modules.map((name) => `import { ${name} } from './modules/${name}'\n`).join('')
    const files = [{ from: './api', code: `${code}export const api = [items, other, tags]\n` }]
    expect(mergeSource(existing, generated, 'index.ts', files)).toBe(existing)
  })

  it('mounts none where a file cannot be read that may do it, and says so', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const existing = `${elysia}import { api } from '~/api'\n\nexport const app = new Elysia().use(api)${start}`
      const files = [{ from: '~/api', code: null }]
      expect(mergeSource(existing, generated, 'index.ts', files)).toBe(existing)
      expect(warn.mock.calls.map(([message]: readonly unknown[]) => message)).toStrictEqual([
        '[asphodelos] .use(items), .use(other), .use(tags) cannot be added to index.ts, as it may be mounted in ~/api, which cannot be read',
      ])
    } finally {
      warn.mockRestore()
    }
  })

  it('mounts a module that an earlier run only imported', () => {
    const imports = ['items', 'other', 'tags']
      .map((name) => `import { ${name} } from './modules/${name}'\n`)
      .join('')
    const app = 'export const app = new Elysia().use(swagger({ tags: [] })).use(items)'
    expect(mergeSource(`${elysia}${imports}\n${app}${start}`, generated)).toBe(
      `${elysia}${imports}\n${app}.use(other).use(tags)${start}`,
    )
  })

  it('imports a module again that it mounts without an import', () => {
    const imports = ['items', 'tags'].map((name) => `import { ${name} } from './modules/${name}'\n`)
    const app = 'export const app = new Elysia().use(items).use(other).use(tags)'
    expect(mergeSource(`${elysia}${imports.join('')}\n${app}${start}`, generated)).toBe(
      `${elysia}${imports.join('')}import {other} from './modules/other'\n\n${app}${start}`,
    )
  })

  it.each([
    'export const app = await createApp()',
    'export const app = dev ? new Elysia().use(cors()) : new Elysia()',
  ])('mounts none where the app cannot be read, and says so: %s', (app) => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const merged = mergeSource(`${elysia}\n${app}${start}`, generated, 'index.ts')
      expect(merged).toContain(`\n${app}${start}`)
      expect(warn.mock.calls.map(([message]: readonly unknown[]) => message)).toStrictEqual([
        '[asphodelos] .use(items), .use(other), .use(tags) cannot be added to index.ts, as its app is no chain of a new Elysia() that can be read',
      ])
    } finally {
      warn.mockRestore()
    }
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
      '[asphodelos] POST /items cannot be added to index.ts, as it has TagSchema for something else',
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
