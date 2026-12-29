import { describe, expect, it } from 'bun:test'

import { mergeSource } from './index.js'

describe('mergeSource — service.ts patterns', () => {
  it('keeps existing class entirely when generated has empty class of same name', () => {
    expect(
      mergeSource(
        `export abstract class Pet { static addPet() { return null } }\n`,
        `export abstract class Pet {}\n`,
      ),
    ).toBe(`export abstract class Pet { static addPet() { return null } }\n`)
  })

  it('preserves multi-method existing class', () => {
    expect(
      mergeSource(
        `export abstract class P { static a() {} static b() {} }\n`,
        `export abstract class P {}\n`,
      ),
    ).toBe(`export abstract class P { static a() {} static b() {} }\n`)
  })
})

describe('mergeSource — imports', () => {
  it('unions imports across both files', () => {
    expect(
      mergeSource(`import { a } from "x"\nconst z = 1\n`, `import { b } from "y"\nconst z = 2\n`),
    ).toBe(`import { a } from "x"\nimport { b } from "y"\nconst z = 1\n`)
  })

  it('existing import wins for the same module specifier', () => {
    expect(
      mergeSource(
        `import { a, b } from "shared"\nconst z = 1\n`,
        `import { c } from "shared"\nconst z = 2\n`,
      ),
    ).toBe(`import { a, b } from "shared"\nconst z = 1\n`)
  })

  it.each<[string, string, string]>([
    [
      'the generated file imports too',
      "import { Elysia } from 'elysia'",
      "import { t } from 'elysia'",
    ],
    [
      'only the existing file imports',
      "import { a } from './own'",
      "import { b as c } from './own'",
    ],
    ['it imports a type from', "import { a } from './own'", "import type { B } from './own'"],
  ])('keeps both existing imports of a module that %s', (_, first, second) => {
    const existing = `${first}\nimport { x } from './x'\n${second}\n\nconst z = 1\n`
    const generated = "import { Elysia } from 'elysia'\nconst z = 2\n"
    const merged = mergeSource(existing, generated)
    expect(merged).toContain(`${first}\n`)
    expect(merged).toContain(`${second}\n`)
    expect(mergeSource(merged, generated)).toBe(merged)
  })

  it('drops a stale existing named import when generated imports the same name from a different spec', () => {
    expect(
      mergeSource(
        `import { Pet } from "../components"\nconst z = 1\n`,
        `import { Pet } from "../components/schemas"\nconst z = 2\n`,
      ),
    ).toBe(`\nimport { Pet } from "../components/schemas"\nconst z = 1\n`)
  })

  it('keeps unrelated bindings on a partially-pruned existing import', () => {
    expect(
      mergeSource(
        `import { Pet, helper } from "../components"\nconst z = 1\n`,
        `import { Pet } from "../components/schemas"\nconst z = 2\n`,
      ),
    ).toBe(
      `import {helper} from "../components"\nimport { Pet } from "../components/schemas"\nconst z = 1\n`,
    )
  })

  it.each<[string, string, string, string]>([
    [
      'takes a name out of an import of a module that both files import',
      "import { b } from './users'\nimport { users } from './users'",
      "import { users } from './users'\nimport { b } from './b'",
      "\nimport { users } from './users'\nimport { b } from './b'",
    ],
    [
      'leaves an import whose alias is another name',
      "import { Pet as Own } from './own'",
      "import { Pet } from './schemas'",
      "import { Pet as Own } from './own'\nimport { Pet } from './schemas'",
    ],
    [
      'leaves a name that the generated file takes from a module already imported',
      "import { Pet } from './own'\nimport { Owner } from './schemas'",
      "import { Owner, Pet } from './schemas'",
      "import { Pet } from './own'\nimport { Owner } from './schemas'",
    ],
    [
      'prunes the default import beside a namespace',
      "import Pet, * as own from './own'",
      "import { Pet } from './schemas'",
      "import * as own from './own'\nimport { Pet } from './schemas'",
    ],
  ])('%s', (_, existing, generated, merged) => {
    expect(mergeSource(`${existing}\nconst z = 1\n`, `${generated}\nconst z = 2\n`)).toBe(
      `${merged}\nconst z = 1\n`,
    )
  })

  it('keeps a pruned type import one of types', () => {
    expect(
      mergeSource(
        `import type { Pet, Owner } from "../types"\nconst z = 1\n`,
        `import { Pet } from "../components"\nconst z = 2\n`,
      ),
    ).toBe(
      `import type {Owner} from "../types"\nimport { Pet } from "../components"\nconst z = 1\n`,
    )
  })
})

describe('mergeSource — describe / test patterns', () => {
  it('preserves user-added top-level describe alongside auto-gen one', () => {
    expect(
      mergeSource(
        `describe("API", () => {})\ndescribe("USER", () => { it("x", () => {}) })\n`,
        `describe("API", () => {})\n`,
      ),
    ).toBe(`describe("API", () => {})\ndescribe("USER", () => { it("x", () => {}) })\n`)
  })

  it('keeps user modifications inside an existing describe block', () => {
    expect(
      mergeSource(
        `describe("API", () => { it("/a", () => { /* USER */ }) })\n`,
        `describe("API", () => { it("/a", () => {}) })\n`,
      ),
    ).toBe(`describe("API", () => { it("/a", () => { /* USER */ }) })\n`)
  })

  it('adds new describe blocks introduced by generated', () => {
    expect(
      mergeSource(
        `describe("API", () => {})\n`,
        `describe("API", () => {})\ndescribe("NEW", () => {})\n`,
      ),
    ).toBe(`describe("API", () => {})\n\ndescribe("NEW", () => {})\n`)
  })

  it('preserves user mock helper while existing version of generated mock wins', () => {
    expect(
      mergeSource(
        `function userHelper() { return "x" }\nfunction mockShared() { return "EXISTING" }\n`,
        `function mockShared() { return "GENERATED" }\nfunction mockNew() { return "NEW" }\n`,
      ),
    ).toBe(
      `function userHelper() { return "x" }\nfunction mockShared() { return "EXISTING" }\n\nfunction mockNew() { return "NEW" }\n`,
    )
  })
})

describe('mergeSource — edge cases', () => {
  it('uses generated when existing is empty', () => {
    expect(mergeSource('', `export const x = 1\n`)).toBe(`export const x = 1\n`)
  })

  it('keeps existing when generated is empty', () => {
    expect(mergeSource(`export const x = 1\n`, '')).toBe(`export const x = 1\n`)
  })

  it('returns nothing when both inputs are empty', () => {
    expect(mergeSource('', '')).toBe('')
  })

  it('puts a generated statement in front of the one that follows it, or behind the one before', () => {
    expect(
      mergeSource(
        `export const a = "EX_A"\nexport const userExtra = "X"\n`,
        `export const c = "C"\nexport const a = "GEN_A"\nexport const b = "B"\n`,
      ),
    ).toBe(
      `export const c = "C"\n\nexport const a = "EX_A"\n\nexport const b = "B"\nexport const userExtra = "X"\n`,
    )
  })

  // The chain reads `auth` as the module loads, so that has to stay above it.
  it('leaves a file as it is that has all the generated one has', () => {
    const existing = `// @ts-nocheck
import './instrument'
import { Elysia } from 'elysia' // the framework

// Plugins of ours.
import { cors } from './cors'

// Only for signed-in users.
const auth = new Elysia({ name: 'auth' }) // see ./auth.md

export const items = new Elysia().use(cors).use(auth).get('/items', () => 'mine')

export default items

// TODO: the other routes
`
    const generated = `import { Elysia } from 'elysia'

export const items = new Elysia().get('/items', () => {})
`
    expect(mergeSource(existing, generated)).toBe(existing)
  })

  it.each<[string, string, string]>([
    [
      'above a comment and the `;` in front of its statement',
      "import { Elysia } from 'elysia'\n\n// a; b\n;[1].map(String)\nexport const app = new Elysia()\n",
      "import { Elysia } from 'elysia'\nimport { b } from './b'\n\n// a; b\n;[1].map(String)\nexport const app = new Elysia()\n",
    ],
    [
      'beside a statement on the same line',
      "import { Elysia } from 'elysia'; const port = 1\nexport const app = new Elysia()\n",
      "import { Elysia } from 'elysia';\nimport { b } from './b'; const port = 1\nexport const app = new Elysia()\n",
    ],
    [
      'and a declaration in front of a statement that would go on with it',
      "import { Elysia } from 'elysia'\n// one\n;(function () {})()\n",
      "import { Elysia } from 'elysia'\nimport { b } from './b'\n\nexport const app = new Elysia()\n// one\n;(function () {})()\n",
    ],
    [
      'on top of a statement that would go on with it',
      '[1].map(String)\nexport const app = new Elysia()\n',
      "import { Elysia } from 'elysia'\nimport { b } from './b';\n\n[1].map(String)\nexport const app = new Elysia()\n",
    ],
    [
      'instead of one that binds its name',
      "import { Elysia } from 'elysia'\nimport { a as b } from './a'\nexport const app = new Elysia()\n",
      "import { Elysia } from 'elysia'\n\nimport { b } from './b'\nexport const app = new Elysia()\n",
    ],
    [
      'below a hashbang',
      '#!/usr/bin/env bun\nexport const app = 1\n',
      "#!/usr/bin/env bun\nimport { Elysia } from 'elysia'\nimport { b } from './b'\n\n\nexport const app = 1\n",
    ],
    [
      'and a declaration above the code that reads it',
      "import { Elysia } from 'elysia'\n\nexport default app\n",
      "import { Elysia } from 'elysia'\nimport { b } from './b'\n\nexport const app = new Elysia()\n\nexport default app\n",
    ],
    [
      'below a comment without a statement',
      '// my app',
      "// my app\nimport { Elysia } from 'elysia'\nimport { b } from './b'\n\nexport const app = new Elysia()\n",
    ],
  ])('adds an import %s', (_, existing, merged) => {
    const generated =
      "import { Elysia } from 'elysia'\nimport { b } from './b'\n\nexport const app = new Elysia()\n"
    expect(mergeSource(existing, generated)).toBe(merged)
    expect(mergeSource(merged, generated)).toBe(merged)
  })

  it('adds the import of a module again whose own import loses its names', () => {
    const existing =
      "import { users as people } from './modules/users'\nexport const app = new Elysia().use(people)\n"
    const generated =
      "import { people } from './modules/people'\nimport { users } from './modules/users'\n\nexport const app = new Elysia().use(people).use(users)\n"
    const merged =
      "\nimport { people } from './modules/people'\nimport { users } from './modules/users'\nexport const app = new Elysia().use(people)\n"
    expect(mergeSource(existing, generated)).toBe(merged)
    expect(mergeSource(merged, generated)).toBe(merged)
  })

  it('merges function declarations by name (existing wins, new from spec appended in order)', () => {
    expect(
      mergeSource(
        `function helper() { return "EX" }\nfunction userOnly() { return "U" }\n`,
        `function helper() { return "GEN" }\nfunction newSpec() { return "N" }\n`,
      ),
    ).toBe(
      `function helper() { return "EX" }\n\nfunction newSpec() { return "N" }\nfunction userOnly() { return "U" }\n`,
    )
  })

  it('preserves user variable declaration when generated has same name', () => {
    expect(
      mergeSource(
        `export const Service = { foo: "EXISTING" }\n`,
        `export const Service = { foo: "GENERATED" }\n`,
      ),
    ).toBe(`export const Service = { foo: "EXISTING" }\n`)
  })
})

describe('mergeSource — type aliases & interfaces', () => {
  // Type aliases used to fall through `statementKey` (returning null)
  // and end up duplicated on every regeneration. Keying them as `type:Name` fixed it.
  it('dedupes `type X = ...` shared by both files (existing wins)', () => {
    expect(mergeSource(`type App = { v: 1 }\n`, `type App = { v: 2 }\n`)).toBe(
      `type App = { v: 1 }\n`,
    )
  })

  it('dedupes `export type X = ...` shared by both files', () => {
    expect(mergeSource(`export type App = typeof app\n`, `export type App = typeof app\n`)).toBe(
      `export type App = typeof app\n`,
    )
  })

  it('keeps a user-only type alias and adds a new generated one', () => {
    expect(
      mergeSource(
        `export type App = typeof app\nexport type Helper = string\n`,
        `export type App = typeof app\nexport type Generated = number\n`,
      ),
    ).toBe(
      `export type App = typeof app\n\nexport type Generated = number\nexport type Helper = string\n`,
    )
  })

  it('dedupes `interface X { ... }` declared on both sides', () => {
    expect(
      mergeSource(`interface Config { port: number }\n`, `interface Config { port: string }\n`),
    ).toBe(`interface Config { port: number }\n`)
  })

  it('treats type-alias and var of the same name as different statements', () => {
    // `type App` (type:App) and `const App` (var:App) are different keys —
    // both survive. Prevents a future "smart dedup" from clobbering a
    // value-binding that happens to share a name with a type alias.
    const out = mergeSource(`type App = { v: 1 }\nconst App = 'hello'\n`, `type App = { v: 1 }\n`)
    expect(out.includes(`type App = { v: 1 }`)).toBe(true)
    expect(out.includes(`const App = 'hello'`)).toBe(true)
  })
})

describe('mergeSource — variable kinds', () => {
  it('keys `let` declarations the same as `const` (existing wins)', () => {
    expect(mergeSource(`let counter = 5\n`, `let counter = 0\n`)).toBe(`let counter = 5\n`)
  })

  it('keys `var` declarations the same as `const` (existing wins)', () => {
    expect(mergeSource(`var legacy = "user"\n`, `var legacy = "gen"\n`)).toBe(
      `var legacy = "user"\n`,
    )
  })

  it('treats multi-declarator statements by their first declarator name', () => {
    // `const a = 1, b = 2` — only `a` is the keyed name. Both sides
    // declare `a` so existing wins, which carries `b` along too.
    expect(mergeSource(`const a = 1, b = 2\n`, `const a = 99, b = 99\n`)).toBe(
      `const a = 1, b = 2\n`,
    )
  })
})

describe('mergeSource — import edge cases', () => {
  it('preserves a default import distinct from a named import on the same module', () => {
    // Default and named occupy different binding slots; the merger must
    // keep both when the existing file has a default and generated has
    // only the named (or vice versa).
    expect(
      mergeSource(
        `import elysia from 'elysia'\nconst x = 1\n`,
        `import { Elysia } from 'elysia'\nconst x = 2\n`,
      ),
    ).toBe(`import elysia from 'elysia'\nconst x = 1\n`)
  })

  it('keeps namespace imports (`import * as`)', () => {
    expect(
      mergeSource(
        `import * as E from 'elysia'\nconst x = 1\n`,
        `import { Elysia } from 'elysia'\nconst x = 2\n`,
      ),
    ).toBe(`import * as E from 'elysia'\nconst x = 1\n`)
  })

  it('keeps `import type { X }` distinct from a value import', () => {
    expect(mergeSource(`import type { App } from './types'\nconst x = 1\n`, `const x = 2\n`)).toBe(
      `import type { App } from './types'\nconst x = 1\n`,
    )
  })

  it('keeps a side-effect-only import alongside named imports', () => {
    expect(
      mergeSource(
        `import './side-effect'\nimport { a } from 'x'\nconst z = 1\n`,
        `import { b } from 'y'\nconst z = 2\n`,
      ).includes(`import './side-effect'`),
    ).toBe(true)
  })

  it('preserves user-added imports across ten-plus existing module imports', () => {
    // Stress-checks that a busy import block still has the user-only
    // entry resolved to the bottom (per mergeSource's import-union order)
    // rather than being dropped by some accidental dedup.
    const existing = `import { Elysia } from 'elysia'
import { customCors } from '@elysiajs/cors'
import { logger } from '@bogeychan/elysia-logger'
import { jwt } from '@elysiajs/jwt'
import { staticPlugin } from '@elysiajs/static'
import { swagger } from '@elysiajs/swagger'
import { auth } from './lib/auth'
import { db } from './lib/db'
import { config } from './lib/config'
import { items } from './modules/items'
import { users } from './modules/users'

const app = new Elysia()
  .use(swagger())
  .use(staticPlugin())
  .use(customCors())
  .use(logger())
  .use(jwt({ secret: 'x' }))
  .mount('/api/auth', auth.handler)
  .decorate('db', db)
  .use(items)
  .use(users)
  .listen(config.port)

export type App = typeof app
`
    const generated = `import { Elysia } from 'elysia'
import { items } from './modules/items'
import { users } from './modules/users'

const app = new Elysia().use(items).use(users).listen(3000)

export type App = typeof app
`
    const out = mergeSource(existing, generated)
    for (const userImport of [
      `import { customCors } from '@elysiajs/cors'`,
      `import { logger } from '@bogeychan/elysia-logger'`,
      `import { jwt } from '@elysiajs/jwt'`,
      `import { staticPlugin } from '@elysiajs/static'`,
      `import { swagger } from '@elysiajs/swagger'`,
      `import { auth } from './lib/auth'`,
      `import { db } from './lib/db'`,
      `import { config } from './lib/config'`,
    ]) {
      expect(out.includes(userImport)).toBe(true)
    }
    // app declaration: existing wins → `.listen(config.port)`, every
    // user `.use(...)` chain link survives.
    expect(out.includes(`.listen(config.port)`)).toBe(true)
    expect(out.includes(`.mount('/api/auth', auth.handler)`)).toBe(true)
    expect(out.includes(`.decorate('db', db)`)).toBe(true)
    expect(out.includes(`.listen(3000)`)).toBe(false)
  })
})

describe('mergeSource — async / class methods / arrow', () => {
  it('preserves async function bodies with same name (existing wins)', () => {
    expect(
      mergeSource(
        `async function load() { await db.connect(); return db }\n`,
        `async function load() { /* TODO */ }\n`,
      ),
    ).toBe(`async function load() { await db.connect(); return db }\n`)
  })

  it('preserves arrow-function variable assignments', () => {
    expect(
      mergeSource(
        `const handler = async (ctx: Context) => ctx.json({ ok: true })\n`,
        `const handler = (ctx) => null\n`,
      ).includes(`async (ctx: Context) => ctx.json({ ok: true })`),
    ).toBe(true)
  })

  it('does not collapse class declaration into same-name function', () => {
    // `class Foo {}` and `function Foo() {}` have different statementKey
    // prefixes (`class:Foo` vs `fn:Foo`) so both survive — guarding
    // against a regression where a future statementKey change would
    // accidentally merge the two.
    const out = mergeSource(`class Foo {}\nfunction Foo() { return 1 }\n`, `class Foo {}\n`)
    expect(out.includes('class Foo')).toBe(true)
    expect(out.includes('function Foo')).toBe(true)
  })
})

describe('mergeSource — exhaustive idempotence', () => {
  // Running the merger on its own output should be a fixed point.
  // Any drift between run N and run N+1 means a regeneration would diverge
  // over time — the most insidious kind of bug because it'd show up
  // as "this file keeps growing" months down the line.
  it('is a fixed point when applied to its own output', () => {
    const existing = `import { Elysia } from 'elysia'
import { cors } from '@elysiajs/cors'
import { items } from './modules/items'

const app = new Elysia().use(cors()).use(items).listen(8080)

export type App = typeof app

export default app
`
    const generated = `import { Elysia } from 'elysia'
import { items } from './modules/items'

const app = new Elysia().use(items).listen(3000)

export type App = typeof app
`
    const once = mergeSource(existing, generated)
    const twice = mergeSource(once, generated)
    expect(twice).toBe(once)
  })

  it('is a fixed point on a complex realistic file', () => {
    const existing = `import { Elysia } from 'elysia'
import { swagger } from '@elysiajs/swagger'
import { jwt } from '@elysiajs/jwt'
import { auth } from './lib/auth'
import type { Config } from './lib/config'
import { items } from './modules/items'
import { users } from './modules/users'

interface AppConfig {
  port: number
  jwt: { secret: string }
}

const config: AppConfig = { port: 4000, jwt: { secret: process.env.SECRET ?? '' } }

const app = new Elysia()
  .use(swagger())
  .use(jwt(config.jwt))
  .mount('/auth', auth.handler)
  .use(items)
  .use(users)
  .listen(config.port)

export type App = typeof app

export default app
`
    const generated = `import { Elysia } from 'elysia'
import { items } from './modules/items'
import { users } from './modules/users'

const app = new Elysia().use(items).use(users).listen(3000)

export type App = typeof app
`
    const once = mergeSource(existing, generated)
    const twice = mergeSource(once, generated)
    const thrice = mergeSource(twice, generated)
    expect(twice).toBe(once)
    expect(thrice).toBe(once)
  })
})

describe('mergeSource — side-effect statement (expr:*) contract', () => {
  it('respects user deletion of a top-level console.log on regeneration', () => {
    const existing = `import { Elysia } from 'elysia'

const app = new Elysia().listen(3000)
`
    const generated = `import { Elysia } from 'elysia'

const app = new Elysia().listen(3000)

console.log(\`🦊 Elysia is running at \${app.server?.hostname}:\${app.server?.port}\`)
`
    expect(mergeSource(existing, generated)).toBe(
      `import { Elysia } from 'elysia'

const app = new Elysia().listen(3000)
`,
    )
  })

  it('emits the generated console.log on initial emit (no existing statements)', () => {
    const generated = `import { Elysia } from 'elysia'

const app = new Elysia().listen(3000)

console.log(\`hello\`)
`
    expect(mergeSource('', generated)).toBe(generated)
  })

  it('keeps a user-edited console.log message instead of generator default', () => {
    const existing = `import { Elysia } from 'elysia'

const app = new Elysia().listen(3000)

console.log('hello from user')
`
    const generated = `import { Elysia } from 'elysia'

const app = new Elysia().listen(3000)

console.log('generator default')
`
    expect(mergeSource(existing, generated)).toBe(
      `import { Elysia } from 'elysia'

const app = new Elysia().listen(3000)

console.log('hello from user')
`,
    )
  })

  it('restores a deleted named declaration (var:app) — contrast with expr:* drop', () => {
    const existing = `import { Elysia } from 'elysia'
`
    const generated = `import { Elysia } from 'elysia'

const app = new Elysia().listen(3000)
`
    expect(mergeSource(existing, generated)).toBe(
      `import { Elysia } from 'elysia'

const app = new Elysia().listen(3000)
`,
    )
  })

  it('restores a deleted import — contrast with expr:* drop', () => {
    const existing = `const app = 1
`
    const generated = `import { Elysia } from 'elysia'

const app = new Elysia().listen(3000)
`
    expect(mergeSource(existing, generated)).toBe(
      `import { Elysia } from 'elysia'

const app = 1
`,
    )
  })

  it('is idempotent: merge(merge(e, g), g) === merge(e, g)', () => {
    const existing = `import { Elysia } from 'elysia'

const app = new Elysia().listen(3000)
`
    const generated = `import { Elysia } from 'elysia'

const app = new Elysia().listen(3000)

console.log(\`startup\`)
`
    const once = mergeSource(existing, generated)
    const twice = mergeSource(once, generated)
    expect(twice).toBe(once)
  })
})

describe('mergeSource — expr:* edge cases', () => {
  it('keeps multiple top-level console.log statements with the same callee', () => {
    const existing = `import { Elysia } from 'elysia'

const app = new Elysia().listen(3000)

console.log('a')
console.log('b')
`
    const generated = `import { Elysia } from 'elysia'

const app = new Elysia().listen(3000)

console.log('c')
`
    expect(mergeSource(existing, generated)).toBe(
      `import { Elysia } from 'elysia'

const app = new Elysia().listen(3000)

console.log('a')
console.log('b')
`,
    )
  })

  it('preserves emoji and template-literal placeholders byte-for-byte through merge', () => {
    const generated = `import { Elysia } from 'elysia'

const app = new Elysia().listen(3000)

console.log(\`🦊 Elysia is running at \${app.server?.hostname}:\${app.server?.port}\`)
`
    expect(mergeSource('', generated)).toBe(generated)
  })

  it('emits generated expr:* when existing has only imports (no statement body)', () => {
    const existing = `import { Elysia } from 'elysia'
`
    const generated = `import { Elysia } from 'elysia'

const app = new Elysia().listen(3000)

console.log(\`hello\`)
`
    expect(mergeSource(existing, generated)).toBe(
      `import { Elysia } from 'elysia'

const app = new Elysia().listen(3000)

console.log(\`hello\`)
`,
    )
  })

  it('keeps statements without a key (null key), like top-level if blocks, verbatim from existing', () => {
    const existing = `import { Elysia } from 'elysia'

const app = new Elysia().listen(3000)
if (process.env.DEBUG) {
  console.log('debug')
}
`
    const generated = `import { Elysia } from 'elysia'

const app = new Elysia().listen(3000)
`
    expect(mergeSource(existing, generated)).toBe(
      `import { Elysia } from 'elysia'

const app = new Elysia().listen(3000)
if (process.env.DEBUG) {
  console.log('debug')
}
`,
    )
  })

  it('drops generator console.log AND keeps user-edited variant when both differ in args', () => {
    const existing = `import { Elysia } from 'elysia'

const app = new Elysia().listen(3000)

console.log('hello from user')
`
    const generated = `import { Elysia } from 'elysia'

const app = new Elysia().listen(3000)

console.log('generator default')
`
    expect(mergeSource(existing, generated)).toBe(
      `import { Elysia } from 'elysia'

const app = new Elysia().listen(3000)

console.log('hello from user')
`,
    )
  })
})

describe('mergeSource — comments and formatting', () => {
  it('keeps the comments written above a statement, in both files', () => {
    const existing = `import { Elysia } from 'elysia'

// The port comes from the environment in production.
const port = Number(process.env.PORT ?? 3000)

/**
 * The assembled app.
 */
export const app = new Elysia().listen(port)
`
    const generated = `import { Elysia } from 'elysia'

export const app = new Elysia().listen(3000)
`
    expect(mergeSource(existing, generated)).toBe(
      `import { Elysia } from 'elysia'

// The port comes from the environment in production.
const port = Number(process.env.PORT ?? 3000)

/**
 * The assembled app.
 */
export const app = new Elysia().listen(port)
`,
    )
  })

  it('leaves a comment that trails a statement on its line', () => {
    const existing = `const a = 1 // one\nconst b = 2\n`
    expect(mergeSource(existing, `const a = 0\nconst b = 0\n`)).toBe(
      `const a = 1 // one\nconst b = 2\n`,
    )
  })

  it('keeps a comment on the first statement after the imports', () => {
    const generated = `import { Elysia } from 'elysia'

// oxlint-disable-next-line some-rule -- generated
export const app = new Elysia()
`
    expect(mergeSource('', generated)).toBe(generated)
  })

  it('keys a destructuring declaration by its pattern', () => {
    expect(mergeSource(`const { a, b } = env()\n`, `const { a, b } = defaults()\n`)).toBe(
      `const { a, b } = env()\n`,
    )
  })

  it('is a fixed point when the statements carry comments', () => {
    const existing = `// header
import { Elysia } from 'elysia'

/** doc */
export const app = new Elysia()

// trailing block
if (import.meta.main) {
  app.listen(3000)
}
`
    const generated = `import { Elysia } from 'elysia'

export const app = new Elysia()

if (import.meta.main) {
  app.listen(3000)
}
`
    const once = mergeSource(existing, generated)
    expect(mergeSource(once, generated)).toBe(once)
  })
})

describe('mergeSource — an existing file that does not parse', () => {
  // The parser recovers nothing past a syntax error, so the broken file's tree is empty and every
  // statement in it would look deleted: merging would write the generated code over the user's
  // half-finished edit. The file is left exactly as it is instead, until it parses again.
  it('returns the existing source untouched', () => {
    const existing = `import { Elysia } from 'elysia'

export const app = new Elysia().listen(3000
`
    expect(mergeSource(existing, `import { Elysia } from 'elysia'\n\nexport const app = 1\n`)).toBe(
      existing,
    )
  })

  it('still merges when the file parses again', () => {
    const existing = `import { Elysia } from 'elysia'

export const app = new Elysia().listen(3000)
`
    expect(mergeSource(existing, `import { Elysia } from 'elysia'\n\nexport const app = 1\n`)).toBe(
      existing,
    )
  })
})
