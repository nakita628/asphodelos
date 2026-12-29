import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { Effect, Result } from 'effect'

import { parseConfig } from '../config/index.js'
import { fileSystemLayer } from '../fsp/index.js'
import type { OpenAPI } from '../openapi/index.js'
import { makeJob } from './index.js'

/**
 * `makeJob` is the wiring between a config file and the generators: which field becomes which
 * argument, and which output path each job writes to. Asserting on `{ name, output, split }`
 * proves the table's shape but never runs a single `run`, so a swapped argument — `split` for
 * `exportTypes`, a prefix that never reaches the generator — would not show up.
 *
 * These cases invoke every job the table can produce and check what landed on disk.
 *
 * Jobs resolve their paths against `process.cwd()`, so each case runs inside its own directory.
 */
const PKG_ROOT = path.resolve(import.meta.dir, '../..')

const workdirs: string[] = []

afterAll(() => {
  for (const dir of workdirs) rmSync(dir, { recursive: true, force: true })
})

const OPENAPI = {
  openapi: '3.1.0',
  info: { title: 'Jobs API', version: '1.0.0' },
  paths: {
    '/items': {
      get: {
        operationId: 'listItems',
        responses: {
          '200': {
            description: 'OK',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Item' } } },
          },
        },
      },
    },
  },
  components: {
    schemas: { Item: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } },
    responses: { NotFound: { description: 'missing' } },
    parameters: {
      Page: { name: 'page', in: 'query', schema: { type: 'integer' } },
    },
    examples: { Sample: { value: { id: '1' } } },
    requestBodies: {
      ItemBody: {
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Item' } } },
      },
    },
    headers: { RateLimit: { schema: { type: 'integer' } } },
    securitySchemes: { ApiKey: { type: 'apiKey', name: 'x-api-key', in: 'header' } },
    links: { Self: { operationId: 'listItems' } },
    callbacks: { OnItem: { '{$request.body#/url}': { post: { responses: {} } } } },
    pathItems: { Shared: { get: { responses: {} } } },
    mediaTypes: {
      Json: { schema: { $ref: '#/components/schemas/Item' } },
    },
  },
} as unknown as OpenAPI

/**
 * Decodes a config and runs every job it produces, inside a fresh directory — one `seed` may
 * first fill with what a project would already hold, and `cwd` names the subdirectory the
 * generator runs from, for a layout of several packages.
 */
async function runJobs(
  config: { [key: string]: unknown },
  seed?: (dir: string) => void,
  cwd = '.',
  openAPI = OPENAPI,
) {
  const dir = mkdtempSync(path.join(PKG_ROOT, 'tmp-jobs-'))
  workdirs.push(dir)
  seed?.(dir)
  const previous = process.cwd()
  mkdirSync(path.join(dir, cwd), { recursive: true })
  process.chdir(path.join(dir, cwd))
  try {
    const decoded = Effect.runSync(parseConfig({ input: 'openapi.yaml', ...config }))
    const jobs = makeJob(openAPI, decoded)
    // Every job runs to its end before a failure is reported: the jobs write relative to the
    // working directory, and one still writing after it is restored would land in the package.
    const results = await Effect.runPromise(
      Effect.all(
        jobs.map((job) => job.run(job.output)),
        { concurrency: 'unbounded', mode: 'result' },
      ).pipe(Effect.provide(fileSystemLayer)),
    )
    const failed = results.find((result) => Result.isFailure(result))
    if (failed) throw failed.failure
    const logs = results.map((result) => Result.getOrThrow(result))
    return {
      dir,
      logs,
      names: jobs.map((job) => job.name),
      read: (relative: string) => readFileSync(path.join(dir, relative), 'utf8'),
      exists: (relative: string) => existsSync(path.join(dir, relative)),
    }
  } finally {
    process.chdir(previous)
  }
}

/** Lays out one package per name under `dir`, each with an empty `package.json`. */
function packages(dir: string, names: readonly string[]) {
  for (const name of names) {
    mkdirSync(path.join(dir, name), { recursive: true })
    writeFileSync(path.join(dir, name, 'package.json'), '{}\n')
  }
}

describe('makeJob — every job actually runs', () => {
  it('elysia: writes the app and its modules at the configured output', async () => {
    const run = await runJobs({ output: 'src/app.ts' })
    // The document declares components, so per-type jobs come along; `elysia` is always first.
    expect(run.names[0]).toBe('elysia')
    expect(run.exists('src/app.ts')).toBe(true)
    expect(run.exists('src/modules/items/index.ts')).toBe(true)
  })

  it('elysia: threads prefix, port and integration into the generated app', async () => {
    const run = await runJobs({
      output: 'src/index.ts',
      prefix: '/api',
      port: '4000',
      integration: true,
    })
    const app = run.read('src/index.ts')
    expect(app).toContain("prefix: '/api'")
    // `integration: true` is what drops the `.listen()` block, so the port must not appear.
    expect(app).not.toContain('4000')
  })

  it('elysia: port reaches the app entry when it is not an integration build', async () => {
    const run = await runJobs({ output: 'src/index.ts', port: '4000' })
    expect(run.read('src/index.ts')).toContain('4000')
  })

  it('components (single output): bundles every section into one file', async () => {
    const run = await runJobs({ components: { output: 'src/components.ts' } })
    // A single `output` replaces the per-type jobs entirely.
    expect(run.names).toStrictEqual(['elysia', 'components'])
    const bundled = run.read('src/components.ts')
    expect(bundled).toContain('ItemSchema')
    expect(bundled).toContain('RateLimitHeader')
    expect(run.exists('src/components/schemas.ts')).toBe(false)
  })

  it('components (per type): routes each section to its own file', async () => {
    const run = await runJobs({ components: { schemas: { output: 'src/schemas.ts' } } })
    expect(run.names).toContain('schemas')
    expect(run.read('src/schemas.ts')).toContain('ItemSchema')
  })

  it('components: every section the document declares gets a job that writes', async () => {
    const run = await runJobs({})
    const sections = [
      'schemas',
      'responses',
      'parameters',
      'examples',
      'requestBodies',
      'headers',
      'securitySchemes',
      'links',
      'callbacks',
      'pathItems',
      'mediaTypes',
    ]
    expect(run.names).toStrictEqual(['elysia', ...sections])
    for (const section of sections) {
      expect(run.exists(`src/components/${section}.ts`)).toBe(true)
    }
  })

  it('components: exportTypes reaches the generator, and split is not confused with it', async () => {
    const withTypes = await runJobs({
      components: { schemas: { output: 'src/schemas.ts', exportTypes: true } },
    })
    expect(withTypes.read('src/schemas.ts')).toContain('export type Item')

    const withoutTypes = await runJobs({
      components: { schemas: { output: 'src/schemas.ts' } },
    })
    expect(withoutTypes.read('src/schemas.ts')).not.toContain('export type Item')
  })

  it('components: split writes one file per entry plus a barrel', async () => {
    const run = await runJobs({
      components: { schemas: { split: true, output: 'src/schemas' } },
    })
    expect(run.names).toContain('schemas')
    expect(run.exists('src/schemas/item.ts')).toBe(true)
    expect(run.exists('src/schemas/index.ts')).toBe(true)
  })

  it('eden: writes per-operation wrappers importing the generated client', async () => {
    const run = await runJobs({
      client: { output: 'src/client.ts', baseUrl: { env: 'API_URL', source: 'process.env' } },
      eden: { output: 'src/api/eden.ts' },
    })
    expect(run.names).toContain('eden')
    const eden = run.read('src/api/eden.ts')
    expect(eden).toContain("import { client } from '../client'")
    expect(eden).toContain('listItems')
  })

  // The client imports the app entry for its type and is created with the environment's address,
  // asserted to be set: nothing in the file says where the server is.
  it('client: writes a treaty client typed by the app entry, created with the environment', async () => {
    const run = await runJobs({
      client: { output: 'src/lib/client.ts', baseUrl: { env: 'API_URL', source: 'process.env' } },
    })
    expect(run.names).toContain('client')
    const code = run.read('src/lib/client.ts')
    expect(code).toContain("import type { app } from '../index'")
    expect(code).toContain('export const client = treaty<typeof app>(process.env.API_URL!)')
  })

  // A file that names no import reads the generated client, from wherever it is written. Beside
  // the app entry the client has no barrel — the `index.ts` there is the entry.
  it('client: eden and the hooks import the generated client when they name no import', async () => {
    const run = await runJobs({
      client: { output: 'src/client.ts', baseUrl: { env: 'API_URL', source: 'process.env' } },
      eden: { output: 'src/api/eden.ts' },
      swr: { output: 'src/swr.ts' },
    })
    expect(run.read('src/api/eden.ts')).toContain("import { client } from '../client'")
    expect(run.read('src/swr.ts')).toContain("import { client } from './client'")
    expect(run.read('src/index.ts')).not.toContain('export * from')
  })

  // A client in a directory of its own is re-exported by the `index.ts` beside it, and the files
  // elsewhere import that directory; a file beside the client imports the client itself.
  it('client: a barrel beside the client re-exports it, and the other files import the directory', async () => {
    const run = await runJobs({
      client: { output: 'src/lib/client.ts', baseUrl: { env: 'API_URL', source: 'process.env' } },
      eden: { output: 'src/lib/eden.ts' },
      swr: { output: 'src/hooks/swr.ts' },
    })
    expect(run.read('src/lib/index.ts')).toBe("export * from './client'\n")
    expect(run.read('src/lib/eden.ts')).toContain("import { client } from './client'")
    expect(run.read('src/hooks/swr.ts')).toContain("import { client } from '../lib'")
  })

  // The barrel is written through the formatter like every generated file, so what was there is
  // kept as the formatter spells it.
  it('client: a barrel that is there already keeps its exports and gains the client once', async () => {
    const run = await runJobs(
      {
        client: { output: 'src/lib/client.ts', baseUrl: { env: 'API_URL', source: 'process.env' } },
      },
      (dir) => {
        mkdirSync(path.join(dir, 'src/lib'), { recursive: true })
        writeFileSync(path.join(dir, 'src/lib/index.ts'), "export * from './env';\n")
      },
    )
    expect(run.read('src/lib/index.ts')).toBe("export * from './env'\nexport * from './client'\n")
    const again = await runJobs(
      {
        client: { output: 'src/lib/client.ts', baseUrl: { env: 'API_URL', source: 'process.env' } },
      },
      (dir) => {
        mkdirSync(path.join(dir, 'src/lib'), { recursive: true })
        writeFileSync(path.join(dir, 'src/lib/index.ts'), 'export * from "./client"\n')
      },
    )
    expect(again.read('src/lib/index.ts')).toBe('export * from "./client"\n')
  })

  // The `index.ts` beside the client is left alone when another generator writes it.
  it('client: no barrel where another generator writes the index.ts beside the client', async () => {
    const run = await runJobs({
      client: { output: 'src/lib/client.ts', baseUrl: { env: 'API_URL', source: 'process.env' } },
      eden: { output: 'src/lib/index.ts' },
      swr: { output: 'src/swr.ts' },
    })
    expect(run.read('src/lib/index.ts')).not.toContain('export * from')
    expect(run.read('src/swr.ts')).toContain("import { client } from './lib/client'")
  })

  // Across packages — the nearest `package.json` says which one a file is in — the client imports
  // the app by the name the top-level `package` gives the app, and the files elsewhere import the
  // client by its own; a file in the client's own package still imports it relatively.
  it("client: another package imports the client by its package name, and the client the app by the app's", async () => {
    const run = await runJobs(
      {
        output: 'src/index.ts',
        package: '@packages/server',
        client: {
          output: '../client/src/lib/client.ts',
          baseUrl: { env: 'API_URL', source: 'process.env' },
          package: '@packages/client',
        },
        eden: { output: '../client/src/lib/eden.ts' },
        'tanstack-query': { output: '../react/src/api/hooks.ts' },
        swr: { output: 'src/hooks/swr.ts' },
      },
      (dir) => {
        packages(dir, ['apps/elysia', 'apps/client', 'apps/react'])
      },
      'apps/elysia',
    )
    expect(run.read('apps/client/src/lib/client.ts')).toContain(
      "import type { app } from '@packages/server'",
    )
    expect(run.read('apps/client/src/lib/eden.ts')).toContain("import { client } from './client'")
    expect(run.read('apps/react/src/api/hooks.ts')).toContain(
      "import { client } from '@packages/client'",
    )
    expect(run.read('apps/elysia/src/hooks/swr.ts')).toContain(
      "import { client } from '@packages/client'",
    )
  })

  // A crossing with no name to import by is refused, never written as a path into another package.
  it('client: a package boundary with no name to cross it by is refused', async () => {
    const layout = (dir: string) => {
      packages(dir, ['apps/elysia', 'apps/client', 'apps/react'])
    }
    const failure = async (config: { [key: string]: unknown }) => {
      try {
        await runJobs(config, layout, 'apps/elysia')
        return 'generated'
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    }
    expect(
      await failure({
        client: {
          output: '../client/src/lib/client.ts',
          baseUrl: { env: 'API_URL', source: 'process.env' },
          package: '@packages/client',
        },
      }),
    ).toContain(
      'client.output is in another package than the app entry: name the package the app is published as, the top-level package, for the client to import it by.',
    )
    expect(
      await failure({
        package: '@packages/server',
        client: {
          output: '../client/src/lib/client.ts',
          baseUrl: { env: 'API_URL', source: 'process.env' },
        },
        'tanstack-query': { output: '../react/src/api/hooks.ts' },
      }),
    ).toContain(
      'tanstack-query.output is in another package than the client: name the package the client is published as, client.package, for the file to import it by.',
    )
  })

  // A component kind in a package of its own is imported by its package name from the modules and
  // from the other kinds; a kind in the same package stays relative.
  it('components: a kind in another package is imported by its package name', async () => {
    const run = await runJobs(
      {
        output: 'src/index.ts',
        components: {
          schemas: { output: '../schemas/src/schemas.ts', package: '@packages/schemas' },
          mediaTypes: { output: 'src/components/mediaTypes.ts' },
        },
      },
      (dir) => {
        packages(dir, ['apps/elysia', 'apps/schemas'])
      },
      'apps/elysia',
    )
    expect(run.read('apps/elysia/src/modules/items/index.ts')).toContain("from '@packages/schemas'")
    expect(run.read('apps/elysia/src/components/mediaTypes.ts')).toContain(
      "from '@packages/schemas'",
    )
  })

  // Which kinds a file imports depends on the document, so a kind with no package name cannot be
  // refused ahead of generation; it is imported relatively, as before.
  it('components: a kind in another package with no package name is imported relatively', async () => {
    const run = await runJobs(
      {
        output: 'src/index.ts',
        components: { schemas: { output: '../schemas/src/schemas.ts' } },
      },
      (dir) => {
        packages(dir, ['apps/elysia', 'apps/schemas'])
      },
      'apps/elysia',
    )
    expect(run.read('apps/elysia/src/modules/items/index.ts')).toContain(
      "from '../../../../schemas/src/schemas'",
    )
  })

  it('components: the single file in another package is imported by its package name', async () => {
    const run = await runJobs(
      {
        output: 'src/index.ts',
        components: { output: '../schemas/src/index.ts', package: '@packages/schemas' },
      },
      (dir) => {
        packages(dir, ['apps/elysia', 'apps/schemas'])
      },
      'apps/elysia',
    )
    expect(run.read('apps/elysia/src/modules/items/index.ts')).toContain("from '@packages/schemas'")
  })

  // Component kinds the config places under the app entry's directory go through the alias too,
  // from the modules and from each other.
  it('pathAlias: component kinds under the app directory are imported through it', async () => {
    const run = await runJobs({
      output: 'src/index.ts',
      pathAlias: '@/',
      components: {
        schemas: { output: 'src/components/schemas', split: true },
        mediaTypes: { output: 'src/components/mediaTypes.ts' },
      },
    })
    expect(run.read('src/modules/items/index.ts')).toContain("from '@/components/schemas'")
    expect(run.read('src/components/mediaTypes.ts')).toContain("from '@/components/schemas'")
  })

  // `@/` stands for the app entry's directory; every import between generated files under it
  // goes through the alias, the module's import of the schemas included. A file outside that
  // directory is imported relatively, since the alias does not reach it.
  it('pathAlias: the generated files under the app directory import each other through it', async () => {
    const run = await runJobs({
      output: 'src/index.ts',
      pathAlias: '@/',
      client: { output: 'src/lib/client.ts', baseUrl: { env: 'API_URL', source: 'process.env' } },
      'tanstack-query': { output: 'src/hooks.ts' },
      swr: { output: 'web/swr.ts' },
    })
    expect(run.read('src/lib/client.ts')).toContain("import type { app } from '@/index'")
    expect(run.read('src/hooks.ts')).toContain("import { client } from '@/lib'")
    expect(run.read('web/swr.ts')).toContain("import { client } from '@/lib'")
    expect(run.read('src/modules/items/index.ts')).toContain("from '@/components/schemas'")
  })

  it('pathAlias: a client outside the app directory is imported relatively', async () => {
    const run = await runJobs({
      output: 'server/index.ts',
      pathAlias: '~/',
      client: { output: 'web/lib/client.ts', baseUrl: { env: 'API_URL', source: 'process.env' } },
      swr: { output: 'web/swr.ts' },
    })
    expect(run.read('web/lib/client.ts')).toContain("import type { app } from '~/index'")
    expect(run.read('web/swr.ts')).toContain("import { client } from './lib'")
  })

  it('types: writes the self-contained App type', async () => {
    const run = await runJobs({ types: { output: 'src/types.ts' } })
    expect(run.names).toContain('types')
    expect(run.read('src/types.ts')).toContain('export type App')
  })

  it('mock: writes a faker-backed server at the configured output', async () => {
    const run = await runJobs({ mock: { output: 'src/mock.ts' }, port: '5000' })
    expect(run.names).toContain('mock')
    const mock = run.read('src/mock.ts')
    expect(mock).toContain('faker')
    expect(mock).toContain('5000')
  })

  it('hook libraries: each configured client gets its own job and file', async () => {
    const libraries = [
      'swr',
      'tanstack-query',
      'preact-query',
      'vue-query',
      'svelte-query',
      'solid-query',
      'angular-query',
    ] as const
    const config = Object.fromEntries(
      libraries.map((library) => [library, { output: `src/${library}.ts` }]),
    )
    const run = await runJobs({
      client: { output: 'src/client.ts', baseUrl: { env: 'API_URL', source: 'process.env' } },
      ...config,
    })
    for (const library of libraries) {
      expect(run.names).toContain(library)
      // Every library's file imports the generated client beside it, under its one export name.
      expect(run.read(`src/${library}.ts`)).toContain("import { client } from './client'")
    }
  })

  it('hook libraries: a directory output is written as its index.ts', async () => {
    const run = await runJobs({
      client: { output: 'src/client.ts', baseUrl: { env: 'API_URL', source: 'process.env' } },
      swr: { output: 'src/swr' },
    })
    expect(run.exists('src/swr/index.ts')).toBe(true)
    expect(run.read('src/swr/index.ts')).toContain('useGetItems')
  })

  it('every job answers with the log line the CLI prints', async () => {
    const run = await runJobs({
      output: 'src/index.ts',
      types: { output: 'src/types.ts' },
      mock: { output: 'src/mock.ts' },
    })
    expect(run.logs.length).toBe(run.names.length)
    for (const line of run.logs) expect(line).toContain('Generated')
  })
})

// Elysia reads a parameter from a colon to the end of its segment, so two paths that differ after
// one put two names at one place, and an app with both routes does not start. Nor does one with a
// single such path whose text a URL escapes.
describe('makeJob — the paths Elysia cannot route', () => {
  const responses = { '204': { description: 'OK' } }
  const METHODS = {
    openapi: '3.1.0',
    info: { title: 'Custom methods', version: '1' },
    paths: {
      '/documents': { get: { operationId: 'listDocuments', responses } },
      '/documents:batchGet': { get: { operationId: 'batchGetDocuments', responses } },
      '/documents:search': { $ref: '#/components/pathItems/Search' },
      '/documents:batchWrite': { post: { operationId: 'batchWriteDocuments', responses } },
      '/beans:type=Cache': { get: { operationId: 'getCache', responses } },
    },
    webhooks: {
      'document:created': { post: { operationId: 'documentCreated', responses } },
      'document:deleted': { post: { operationId: 'documentDeleted', responses } },
      'beans:type=Cache': { put: { operationId: 'cacheChanged', responses } },
      archived: { post: { operationId: 'archived', responses } },
    },
    components: {
      pathItems: { Search: { get: { operationId: 'searchDocuments', responses } } },
    },
  } as unknown as OpenAPI

  it('leaves them out of every generated file, and the app starts with the others', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const run = await runJobs(
        {
          output: 'src/index.ts',
          types: { output: 'src/types.ts' },
          mock: { output: 'src/mock.ts' },
          client: { output: 'src/client.ts', baseUrl: { env: 'API_URL', source: 'process.env' } },
          eden: { output: 'src/eden.ts' },
          swr: { output: 'src/swr.ts' },
        },
        undefined,
        '.',
        METHODS,
      )
      for (const file of ['src/index.ts', 'src/mock.ts']) {
        const { app }: { readonly app: { handle: (request: Request) => Promise<Response> } } =
          await import(path.join(run.dir, file))
        const statusOf = async (method: string, url: string) =>
          (await app.handle(new Request(`http://localhost${url}`, { method }))).status
        expect(await statusOf('GET', '/documents:search')).toBe(404)
        expect(await statusOf('GET', '/documents')).not.toBe(404)
        expect(await statusOf('POST', '/documents:batchWrite')).not.toBe(404)
      }
      for (const file of ['src/types.ts', 'src/eden.ts', 'src/swr.ts']) {
        expect(run.read(file)).toContain('documents:batchWrite')
        expect(run.read(file)).not.toContain('documents:batchGet')
        expect(run.read(file)).not.toContain('documents:search')
        expect(run.read(file)).not.toContain('beans')
      }
      expect(run.read('src/modules/webhooks/index.ts')).toContain("'/webhooks/archived'")
      expect(run.read('src/modules/webhooks/index.ts')).not.toContain('document:')
      expect(run.read('src/modules/webhooks/index.ts')).not.toContain('beans')
      const read = (name: string) =>
        `has '${name}' after a colon, which Elysia reads as a parameter`
      const escaped = `${read('type=Cache')}, and cannot route as a URL escapes it`
      const beside = (name: string, other: string) =>
        `${read(name)}, and cannot route beside '${other}'`
      const warned = [
        ['/beans:type=Cache', escaped],
        ['/webhooks/beans:type=Cache', escaped],
        ['/documents:batchGet', beside('batchGet', '/documents:search')],
        ['/documents:search', beside('search', '/documents:batchGet')],
        ['/webhooks/document:created', beside('created', '/webhooks/document:deleted')],
        ['/webhooks/document:deleted', beside('deleted', '/webhooks/document:created')],
      ].map(
        ([left, reason]) =>
          `[asphodelos] path '${left}' ${reason}; it is left out of the app, its types, the mock, the Eden wrappers and the hooks`,
      )
      // Once each, by whichever of the generators asks first.
      expect(warn.mock.calls).toHaveLength(warned.length)
      expect(new Set(warn.mock.calls.map(([message]) => message))).toStrictEqual(new Set(warned))
    } finally {
      warn.mockRestore()
    }
  })

  it('still writes the app of a document whose every path is left out', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const run = await runJobs({ output: 'src/index.ts' }, undefined, '.', {
        openapi: '3.1.0',
        info: { title: 'Custom methods only', version: '1' },
        paths: {
          '/reports:batchGet': { get: { responses } },
          '/reports:search': { get: { responses } },
        },
      })
      expect(run.logs).toContain(
        'Generated the app with no module, every operation being left out → src/',
      )
      expect(warn.mock.calls).toHaveLength(2)
    } finally {
      warn.mockRestore()
    }
  })
})

// Keys that differ only in case share a pascal-cased name, and every generator names a schema by
// its key. The second key is renamed once, over the whole document, so they all name it alike.
// Treaty types a key named `subscribe` as its WebSocket, and a key spelled like a method the path
// above answers as that method, so no chain of properties reaches a route at or under such a
// segment. The app routes it; the Eden wrappers and the hooks leave it out, with one warning per key
// for every job of the run.
describe('makeJob — the paths Eden treaty cannot reach', () => {
  const ok = {
    '200': {
      description: 'OK',
      content: {
        'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } } } },
      },
    },
  } as const
  const SHADOWED = {
    openapi: '3.0.0',
    info: { title: 'Shadowed', version: '1.0.0' },
    paths: {
      '/financial_connections/accounts/{account}/subscribe': {
        post: { operationId: 'subscribeAccount', responses: ok },
      },
      '/outbound_payments/{id}': { post: { operationId: 'updatePayment', responses: ok } },
      '/outbound_payments/{id}/post': { post: { operationId: 'postPayment', responses: ok } },
      '/mining/burns': { get: { operationId: 'listBurns', responses: ok } },
      '/mining/burns/get/{uuid}': { get: { operationId: 'getBurn', responses: ok } },
      '/apps/secrets/delete': { post: { operationId: 'deleteSecret', responses: ok } },
    },
  } as unknown as OpenAPI

  it('routes them in the app and leaves them out of the Eden wrappers and the hooks', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const run = await runJobs(
        {
          output: 'src/index.ts',
          client: { output: 'src/client.ts', baseUrl: { env: 'API_URL', source: 'process.env' } },
          eden: { output: 'src/eden.ts' },
          swr: { output: 'src/swr.ts' },
          'tanstack-query': { output: 'src/tanstack-query.ts' },
        },
        undefined,
        '.',
        SHADOWED,
      )
      expect(run.read('src/modules/financialConnections/index.ts')).toContain(
        "'/financial_connections/accounts/:account/subscribe'",
      )
      expect(run.read('src/modules/outboundPayments/index.ts')).toContain(
        "'/outbound_payments/:id/post'",
      )
      expect(run.read('src/modules/mining/index.ts')).toContain("'/mining/burns/get/:uuid'")
      const eden = run.read('src/eden.ts')
      expect(eden).toContain('export async function updatePayment(')
      expect(eden).toContain('export async function listBurns(')
      // A segment spelled like a method its parent does not answer is a property like any other.
      expect(eden).toContain('export async function deleteSecret(')
      expect(eden).not.toContain('subscribeAccount')
      expect(eden).not.toContain('postPayment')
      expect(eden).not.toContain('getBurn')
      for (const hooks of [run.read('src/swr.ts'), run.read('src/tanstack-query.ts')]) {
        expect(hooks).not.toContain('subscribe')
        expect(hooks).not.toContain('.post.post(')
        expect(hooks).not.toContain("['get']>")
        expect(hooks).not.toContain('getFinancialConnectionsKey')
        expect(hooks).toContain('client.apps.secrets.delete.post(')
      }
      expect(warn.mock.calls.map(([message]) => message)).toStrictEqual([
        "[asphodelos] path '/financial_connections/accounts/{account}/subscribe' has a segment named 'subscribe', which Eden treaty reads as its WebSocket; it is left out of the Eden wrappers and the hooks",
        "[asphodelos] path '/outbound_payments/{id}/post' has a segment named 'post' under a path that answers POST, which Eden treaty reads as that method; it is left out of the Eden wrappers and the hooks",
        "[asphodelos] path '/mining/burns/get/{uuid}' has a segment named 'get' under a path that answers GET, which Eden treaty reads as that method; it is left out of the Eden wrappers and the hooks",
      ])
    } finally {
      warn.mockRestore()
    }
  })
})

describe('makeJob — schema keys that differ only in case', () => {
  const COLLIDING = {
    openapi: '3.1.0',
    info: { title: 'Collide', version: '1.0.0' },
    paths: {
      '/accounts': {
        get: {
          operationId: 'getAccount',
          responses: {
            '200': {
              description: 'OK',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/User' } } },
            },
          },
        },
      },
      '/users': {
        get: {
          operationId: 'getUser',
          responses: {
            '200': {
              description: 'OK',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/user' } } },
            },
            '404': { $ref: '#/components/responses/Missing' },
          },
        },
      },
    },
    components: {
      schemas: {
        User: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
        user: { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } },
      },
      responses: {
        Missing: {
          description: 'missing',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/user' } } },
        },
      },
    },
  } as unknown as OpenAPI

  it('every generator names the second key by its suffixed name', async () => {
    const run = await runJobs(
      {
        output: 'src/index.ts',
        types: { output: 'src/types.ts' },
        mock: { output: 'src/mock.ts' },
      },
      undefined,
      '.',
      COLLIDING,
    )
    const schemas = run.read('src/components/schemas.ts')
    expect(schemas).toContain('export const UserSchema = t.Object({ name: t.String() })')
    expect(schemas).toContain('export const User2Schema = t.Object({ id: t.Integer(')
    // A route that answers with `user` registers and names the model written for it …
    const users = run.read('src/modules/users/index.ts')
    expect(users).toContain("import { User2Schema } from '../../components/schemas'")
    expect(users).toContain('.model({ User2: User2Schema })')
    expect(users).toContain("response: { 200: 'User2', 404: 'User2' }")
    // … and one that answers with `User` keeps the plain one.
    const accounts = run.read('src/modules/accounts/index.ts')
    expect(accounts).toContain('.model({ User: UserSchema })')
    expect(accounts).toContain("response: { 200: 'User' }")
    // The other component sections, the types and the mock follow.
    expect(run.read('src/components/responses.ts')).toContain(
      'export const MissingResponseSchema = User2Schema',
    )
    const types = run.read('src/types.ts')
    expect(types).toContain('type User = { name: string }')
    expect(types).toContain('type User2 = { id: number }')
    expect(types).toContain('200: User2')
    const mock = run.read('src/mock.ts')
    expect(mock).toContain('function mockUser2() {')
    expect(mock).toContain('return mockUser2()')
  })
})

// Every section of `components` names its consts by the pascal-cased key, so `Id` and `id` both
// exported `IdParamsSchema`, as in a telephony API's document. The second key of any section is
// renamed once, over the whole document, like a schema's; a security scheme in every requirement
// that names it as well.
describe('makeJob — component keys that differ only in case', () => {
  const COLLIDING = {
    openapi: '3.0.0',
    info: { title: 'Telephony', version: '2.0.0' },
    security: [{ BearerAuth: [] }],
    paths: {
      '/numbers/{id}': {
        get: {
          operationId: 'getNumber',
          security: [{ bearerAuth: [] }],
          parameters: [{ $ref: '#/components/parameters/id' }],
          responses: { '200': { description: 'OK' }, '401': { description: 'Unauthorized' } },
        },
      },
      '/porting/{id}': {
        get: {
          operationId: 'getPorting',
          parameters: [{ $ref: '#/components/parameters/Id' }],
          responses: { '200': { description: 'OK' } },
        },
      },
    },
    components: {
      parameters: {
        Id: { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        id: {
          name: 'id',
          in: 'path',
          required: true,
          schema: { type: 'string', example: '1293384261075731499' },
        },
      },
      securitySchemes: {
        BearerAuth: { type: 'http', scheme: 'bearer' },
        bearerAuth: { type: 'http', scheme: 'bearer' },
      },
    },
  } as unknown as OpenAPI

  it('exports the second key by its suffixed name, and every generator follows', async () => {
    const run = await runJobs(
      { output: 'src/index.ts', mock: { output: 'src/mock.ts' } },
      undefined,
      '.',
      COLLIDING,
    )
    const parameters = run.read('src/components/parameters.ts')
    expect(parameters).toContain("export const IdParamsSchema = t.String({ format: 'uuid' })")
    expect(parameters).toContain(
      "export const Id2ParamsSchema = t.String({ example: '1293384261075731499' })",
    )
    const schemes = run.read('src/components/securitySchemes.ts')
    expect(schemes).toContain('export const BearerAuthSecurityScheme = ')
    expect(schemes).toContain('export const BearerAuth2SecurityScheme = ')
    // The requirement that named `bearerAuth` names the scheme written for it …
    expect(run.read('src/modules/numbers/index.ts')).toContain('security: [{ BearerAuth2: [] }]')
    // … and the mock still finds it, to answer 401 without a credential.
    expect(run.read('src/mock.ts')).toContain('if (!c.headers.authorization) return c.status(401)')
  })

  it('writes each key of a split section to a file of its own', async () => {
    const run = await runJobs(
      { output: 'src/index.ts', components: { parameters: { output: 'src/params', split: true } } },
      undefined,
      '.',
      COLLIDING,
    )
    expect(run.read('src/params/id.ts')).toContain('export const IdParamsSchema = ')
    expect(run.read('src/params/id2.ts')).toContain('export const Id2ParamsSchema = ')
    expect(run.read('src/params/index.ts')).toBe("export * from './id'\nexport * from './id2'\n")
  })
})

// Paths and responses may carry specification extensions beside their entries. Every generator
// walks those maps entry by entry, so an extension is dropped once, before any of them reads it:
// it is neither routed as a path nor answered as a status.
describe('makeJob — the extension keys of paths and responses', () => {
  const EXTENDED = {
    openapi: '3.0.0',
    info: { title: 'Thing API', version: '0.0.0' },
    paths: {
      'x-an-extension-null': null,
      'x-an-extension-primitive': 1,
      'x-an-extension-object': {
        get: { responses: { default: { description: 'this is an extension, not a path' } } },
      },
      '/thing': {
        get: {
          operationId: 'getThing',
          responses: {
            '200': {
              description: 'OK',
              content: { 'application/json': { schema: { type: 'string' } } },
            },
            'x-an-extension-null': null,
            'x-an-extension-object': { description: '' },
          },
        },
      },
    },
  } as unknown as OpenAPI

  it('every generator reads the paths and the responses without them', async () => {
    const run = await runJobs(
      {
        output: 'src/index.ts',
        types: { output: 'src/types.ts' },
        mock: { output: 'src/mock.ts' },
        client: { output: 'src/lib/client.ts', baseUrl: { env: 'API_URL' } },
        eden: { output: 'src/eden.ts' },
        swr: { output: 'src/swr.ts' },
      },
      undefined,
      '.',
      EXTENDED,
    )
    expect(run.exists('src/modules/thing/index.ts')).toBe(true)
    expect(run.exists('src/modules/xAnExtensionObject')).toBe(false)
    const thing = run.read('src/modules/thing/index.ts')
    expect(thing).toContain(".get('/thing'")
    expect(thing).toContain('response: { 200: ThingModel.getThingResponse200 }')
    for (const file of [
      'src/index.ts',
      'src/types.ts',
      'src/mock.ts',
      'src/eden.ts',
      'src/swr.ts',
    ]) {
      expect(run.read(file)).not.toContain('x-an-extension')
    }
    expect(run.read('src/eden.ts')).toContain('export async function getThing(')
  })
})

// A path item declares parameters for every operation under it. The app routes them, so every other
// generator reads them too: the hooks, which require the options a required query or header makes
// Eden require; the app's type, which a client of it is typed by; the mock, which answers 404 for a
// path parameter's sentinel.
describe('makeJob — the parameters a path item declares for its operations', () => {
  const INHERITED = {
    openapi: '3.0.3',
    info: { title: 'Inherited', version: '1.0.0' },
    paths: {
      '/user/file-actions/copy': {
        parameters: [
          { in: 'query', name: 'path', required: true, schema: { type: 'string' } },
          { $ref: '#/components/parameters/tenant' },
        ],
        post: {
          operationId: 'copyFile',
          responses: { '204': { description: 'Copied' } },
        },
      },
      '/assets/{id}': {
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'integer' } }],
        get: {
          operationId: 'getAsset',
          responses: {
            '200': {
              description: 'OK',
              content: { 'application/json': { schema: { type: 'string' } } },
            },
            '404': { description: 'Not Found' },
          },
        },
      },
    },
    components: {
      parameters: {
        tenant: { in: 'header', name: 'x-tenant', required: true, schema: { type: 'string' } },
      },
    },
  } as unknown as OpenAPI

  it('every generator reads them, as the app routes them', async () => {
    const run = await runJobs(
      {
        output: 'src/index.ts',
        types: { output: 'src/types.ts' },
        mock: { output: 'src/mock.ts' },
        client: { output: 'src/client.ts', baseUrl: { env: 'API_URL', source: 'process.env' } },
        swr: { output: 'src/swr.ts' },
        'tanstack-query': { output: 'src/tanstack-query.ts' },
      },
      undefined,
      '.',
      INHERITED,
    )
    const copy = "Parameters<(typeof client.user)['file-actions']['copy']['post']>[1]"
    // The mutation's variables require the options, the query and the header Eden requires …
    expect(run.read('src/swr.ts')).toContain(`options: ${copy}`)
    expect(run.read('src/swr.ts')).not.toContain(`options?: ${copy}`)
    expect(run.read('src/tanstack-query.ts')).toContain(`options: ${copy}`)
    expect(run.read('src/tanstack-query.ts')).not.toContain(`options?: ${copy}`)
    // … the app's type carries them …
    const types = run.read('src/types.ts')
    expect(types).toContain('query: { path: string }')
    expect(types).toContain("headers: { 'x-tenant': string }")
    expect(types).toContain('params: { id: number }')
    // … and the mock answers 404 for the path parameter declared beside the operation.
    expect(run.read('src/mock.ts')).toContain(
      "if (prefer.key === undefined && c.params['id'] === '2147483647') return c.status(404)",
    )
  })
})

// Keywords written with a reference are joined with the component once, in the document, so no
// generator is left with a wider schema than the others.
describe('makeJob — the keywords written with a reference', () => {
  const NARROWED = {
    openapi: '3.1.0',
    info: { title: 'Narrowed', version: '1.0.0' },
    paths: {
      '/counts': {
        get: {
          operationId: 'getCount',
          parameters: [
            {
              in: 'query',
              name: 'limit',
              schema: { $ref: '#/components/schemas/Count', maximum: 20 },
            },
          ],
          responses: {
            '200': {
              description: 'OK',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['count', 'color'],
                    properties: {
                      count: { $ref: '#/components/schemas/Count', maximum: 5 },
                      color: { $ref: '#/components/schemas/Color', enum: ['red'] },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    components: {
      schemas: {
        Count: { type: 'integer', minimum: 0, maximum: 10 },
        Color: { type: 'string', enum: ['red', 'green'] },
      },
    },
  } as unknown as OpenAPI

  it('every generator reads them joined with the component', async () => {
    const run = await runJobs(
      {
        output: 'src/index.ts',
        types: { output: 'src/types.ts' },
        mock: { output: 'src/mock.ts' },
      },
      undefined,
      '.',
      NARROWED,
    )
    const model = run.read('src/modules/counts/model.ts')
    expect(model).toContain('count: t.Integer({ minimum: 0, maximum: 5 })')
    expect(model).toContain("color: t.Literal('red')")
    // A looser bound beside the reference does not widen the component's.
    expect(model).toContain('limit: t.Optional(t.Integer({ minimum: 0, maximum: 10 }))')
    expect(run.read('src/types.ts')).toContain("{ count: number; color: 'red' }")
    expect(run.read('src/mock.ts')).toContain('count: faker.number.int({ min: 0, max: 5 })')
  })
})
