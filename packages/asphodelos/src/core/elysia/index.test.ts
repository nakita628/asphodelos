import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { Effect } from 'effect'

import { fileSystemLayer } from '../../fsp/index.js'
import type { OpenAPI } from '../../openapi/index.js'
import { parseOpenAPI } from '../../openapi/index.js'
import { elysia } from './index.js'

// Integration coverage for `elysia()` writing `src/index.ts`. Statement-level
// merge contracts (var:/type:/expr:* drop on user deletion, etc.) live in
// `src/merge/index.test.ts`; these tests only exercise behaviors that span
// generator + merge + file I/O end-to-end.

const TAGLESS_OPENAPI = {
  openapi: '3.1.0',
  info: { title: 'Tagless API', version: '0.0.1' },
  paths: {
    '/users': {
      get: { operationId: 'listUsers', responses: { '200': { description: 'ok' } } },
      post: { operationId: 'createUser', responses: { '201': { description: 'created' } } },
    },
    '/users/{id}': {
      get: {
        operationId: 'getUser',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'ok' } },
      },
    },
    '/users/{id}/orders': {
      get: {
        operationId: 'listUserOrders',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'ok' } },
      },
    },
    '/orders': {
      get: { operationId: 'listOrders', responses: { '200': { description: 'ok' } } },
    },
    '/orders/{id}': {
      get: {
        operationId: 'getOrder',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'ok' } },
      },
    },
    '/healthz': {
      get: { operationId: 'healthCheck', responses: { '200': { description: 'ok' } } },
    },
  },
} as const

describe('elysia — merges user edits into src/index.ts on regeneration', () => {
  const cwdBefore = process.cwd()
  let workdir: string
  let openapiPath: `${string}.json`

  beforeAll(async () => {
    const sanityDir = mkdtempSync(path.join(tmpdir(), 'asphodelos-sanity-'))
    const sanityPath = path.join(sanityDir, 'openapi.json') as `${string}.json`
    writeFileSync(sanityPath, JSON.stringify(TAGLESS_OPENAPI))
    await Effect.runPromise(parseOpenAPI(sanityPath).pipe(Effect.provide(fileSystemLayer)))
    rmSync(sanityDir, { recursive: true, force: true })
  })

  beforeEach(() => {
    workdir = mkdtempSync(path.join(tmpdir(), 'asphodelos-app-merge-'))
    process.chdir(workdir)
    openapiPath = path.join(workdir, 'openapi.json') as `${string}.json`
    writeFileSync(openapiPath, JSON.stringify(TAGLESS_OPENAPI))
  })

  afterEach(() => {
    process.chdir(cwdBefore)
    rmSync(workdir, { recursive: true, force: true })
  })

  afterAll(() => {
    process.chdir(cwdBefore)
  })

  it('writes the canonical app file on a clean working directory', async () => {
    const parsed = await Effect.runPromise(
      parseOpenAPI(openapiPath).pipe(Effect.provide(fileSystemLayer)),
    )
    await Effect.runPromise(elysia(parsed).pipe(Effect.provide(fileSystemLayer)))

    const appSrc = await readFile(path.join(workdir, 'src', 'index.ts'), 'utf8')
    expect(appSrc).toBe(
      `import { Elysia } from 'elysia'
import { users } from './modules/users'
import { orders } from './modules/orders'
import { healthz } from './modules/healthz'

export const app = new Elysia().use(users).use(orders).use(healthz)

if (import.meta.main) {
  app.listen(3000)
  console.log(\`🦊 Elysia is running at \${app.server?.hostname}:\${app.server?.port}\`)
}
`,
    )
  })

  it('is idempotent across consecutive runs on a clean directory', async () => {
    const parsed = await Effect.runPromise(
      parseOpenAPI(openapiPath).pipe(Effect.provide(fileSystemLayer)),
    )
    await Effect.runPromise(elysia(parsed).pipe(Effect.provide(fileSystemLayer)))
    const after1 = await readFile(path.join(workdir, 'src', 'index.ts'), 'utf8')
    await Effect.runPromise(elysia(parsed).pipe(Effect.provide(fileSystemLayer)))
    const after2 = await readFile(path.join(workdir, 'src', 'index.ts'), 'utf8')
    expect(after2).toBe(after1)
  })

  it('converges on user-edited files after one merge cycle', async () => {
    const parsed = await Effect.runPromise(
      parseOpenAPI(openapiPath).pipe(Effect.provide(fileSystemLayer)),
    )
    const srcDir = path.join(workdir, 'src')
    await mkdir(srcDir, { recursive: true })
    const seeded = `import { Elysia } from 'elysia'
import { swagger } from '@elysiajs/swagger'
import { users } from './modules/users'
import { orders } from './modules/orders'
import { healthz } from './modules/healthz'

const app = new Elysia().use(swagger()).use(users).use(orders).use(healthz).listen(8080)

export type App = typeof app
`
    await writeFile(path.join(srcDir, 'index.ts'), seeded, 'utf8')

    await Effect.runPromise(elysia(parsed).pipe(Effect.provide(fileSystemLayer)))
    const run1 = await readFile(path.join(srcDir, 'index.ts'), 'utf8')
    await Effect.runPromise(elysia(parsed).pipe(Effect.provide(fileSystemLayer)))
    const run2 = await readFile(path.join(srcDir, 'index.ts'), 'utf8')
    await Effect.runPromise(elysia(parsed).pipe(Effect.provide(fileSystemLayer)))
    const run3 = await readFile(path.join(srcDir, 'index.ts'), 'utf8')
    expect(run2).toBe(run1)
    expect(run3).toBe(run1)
  })

  it('survives five consecutive regenerations without drift', async () => {
    const parsed = await Effect.runPromise(
      parseOpenAPI(openapiPath).pipe(Effect.provide(fileSystemLayer)),
    )
    const srcDir = path.join(workdir, 'src')
    await mkdir(srcDir, { recursive: true })
    const seeded = `import { Elysia } from 'elysia'
import { swagger } from '@elysiajs/swagger'
import { users } from './modules/users'
import { orders } from './modules/orders'
import { healthz } from './modules/healthz'

const app = new Elysia().use(swagger()).use(users).use(orders).use(healthz).listen(3000)

export type App = typeof app
`
    await writeFile(path.join(srcDir, 'index.ts'), seeded, 'utf8')

    await Effect.runPromise(elysia(parsed).pipe(Effect.provide(fileSystemLayer)))
    const r1 = await readFile(path.join(srcDir, 'index.ts'), 'utf8')
    await Effect.runPromise(elysia(parsed).pipe(Effect.provide(fileSystemLayer)))
    const r2 = await readFile(path.join(srcDir, 'index.ts'), 'utf8')
    await Effect.runPromise(elysia(parsed).pipe(Effect.provide(fileSystemLayer)))
    const r3 = await readFile(path.join(srcDir, 'index.ts'), 'utf8')
    await Effect.runPromise(elysia(parsed).pipe(Effect.provide(fileSystemLayer)))
    const r4 = await readFile(path.join(srcDir, 'index.ts'), 'utf8')
    await Effect.runPromise(elysia(parsed).pipe(Effect.provide(fileSystemLayer)))
    const r5 = await readFile(path.join(srcDir, 'index.ts'), 'utf8')

    expect(r2).toBe(r1)
    expect(r3).toBe(r1)
    expect(r4).toBe(r1)
    expect(r5).toBe(r1)
  })

  // The single file of the components has their parameters too, which the user may register.
  it('takes no component out that is of another section than the schemas', async () => {
    const limit = { name: 'limit', in: 'query', schema: { type: 'integer' } } as const
    const document = { ...TAGLESS_OPENAPI, components: { parameters: { Limit: limit } } }
    const run = () =>
      Effect.runPromise(
        elysia(document as unknown as OpenAPI).pipe(Effect.provide(fileSystemLayer)),
      )
    await run()
    const file = path.join(workdir, 'src/modules/healthz/index.ts')
    const code = (await readFile(file, 'utf8'))
      .replace('\n\n', "\nimport { LimitParamsSchema } from '../../components/schemas'\n\n")
      .replace('new Elysia()', 'new Elysia().model({ LimitParams: LimitParamsSchema })')
    await writeFile(file, code)
    await run()
    const merged = await readFile(file, 'utf8')
    expect(merged).toContain("import { LimitParamsSchema } from '../../components/schemas'")
    expect(merged).toContain('LimitParams: LimitParamsSchema')
  })

  it('preserves user edits to the import.meta.main block (dropped console.log stays dropped)', async () => {
    const parsed = await Effect.runPromise(
      parseOpenAPI(openapiPath).pipe(Effect.provide(fileSystemLayer)),
    )
    await Effect.runPromise(elysia(parsed).pipe(Effect.provide(fileSystemLayer)))
    const appPath = path.join(workdir, 'src', 'index.ts')
    const initial = await readFile(appPath, 'utf8')
    expect(initial.includes('console.log')).toBe(true)

    // Remove the console.log line from inside the listen block, keeping the block.
    const trimmed = initial.replace(
      /\n {2}console\.log\(`🦊 Elysia is running at \$\{app\.server\?\.hostname\}:\$\{app\.server\?\.port\}`\)/u,
      '',
    )
    expect(trimmed.includes('console.log')).toBe(false)
    await writeFile(appPath, trimmed, 'utf8')

    await Effect.runPromise(elysia(parsed).pipe(Effect.provide(fileSystemLayer)))
    const afterRegeneration = await readFile(appPath, 'utf8')
    expect(afterRegeneration.includes('console.log')).toBe(false)
    expect(afterRegeneration.includes('if (import.meta.main)')).toBe(true)
  })
})

// A path Elysia cannot route is left out with a warning. A document whose every operation is left
// out that way still declares them, so it still gets its app — with no module — and the run goes
// on; only a document that declares no operation at all has nothing to generate.
describe('elysia — a document whose every operation is left out', () => {
  const cwdBefore = process.cwd()
  let workdir: string

  beforeEach(() => {
    workdir = mkdtempSync(path.join(tmpdir(), 'asphodelos-app-left-out-'))
    process.chdir(workdir)
  })

  afterEach(() => {
    process.chdir(cwdBefore)
    rmSync(workdir, { recursive: true, force: true })
  })

  const ok = { '200': { description: 'ok' } }
  const name = [{ name: 'name', in: 'path', required: true, schema: { type: 'string' } }]

  it('writes the app with no module, and answers with what happened', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const result = await Effect.runPromise(
        elysia({
          openapi: '3.0.0',
          info: { title: 'IAM Credentials', version: 'v1' },
          paths: {
            '/v1/{name}:generateAccessToken': { post: { parameters: name, responses: ok } },
            '/v1/{name}:signBlob': { post: { parameters: name, responses: ok } },
          },
        } as unknown as OpenAPI).pipe(Effect.provide(fileSystemLayer)),
      )
      expect(result).toBe('Generated the app with no module, every operation being left out → src/')
      expect(await readFile(path.join(workdir, 'src', 'index.ts'), 'utf8')).toBe(
        `import { Elysia } from 'elysia'

export const app = new Elysia()

if (import.meta.main) {
  app.listen(3000)
  console.log(\`🦊 Elysia is running at \${app.server?.hostname}:\${app.server?.port}\`)
}
`,
      )
      expect(warn.mock.calls.map(([message]) => String(message))).toStrictEqual([
        "[asphodelos] path '/v1/{name}:generateAccessToken' has static text after a path parameter in its segment, which Elysia reads as part of the parameter name; it is left out of the app, its types, the mock, the Eden wrappers and the hooks",
        "[asphodelos] path '/v1/{name}:signBlob' has static text after a path parameter in its segment, which Elysia reads as part of the parameter name; it is left out of the app, its types, the mock, the Eden wrappers and the hooks",
      ])
    } finally {
      warn.mockRestore()
    }
  })

  it('still fails a document that declares no operation', async () => {
    const error = await Effect.runPromise(
      elysia({
        openapi: '3.0.0',
        info: { title: 'Components only', version: '1' },
        paths: { '/empty': {} },
        components: { schemas: { A: { type: 'string' } } },
      } as unknown as OpenAPI).pipe(Effect.provide(fileSystemLayer), Effect.flip),
    )
    expect(error.message).toBe('no operations found in OpenAPI document')
  })
})
