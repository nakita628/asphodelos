# Asphodelos

![img](https://raw.githubusercontent.com/nakita628/asphodelos/refs/heads/main/assets/icon/asphodelos.png)

**[Asphodelos](https://www.npmjs.com/package/asphodelos)** generates type-safe [Elysia](https://elysiajs.com/) code from [OpenAPI](https://www.openapis.org/) / [TypeSpec](https://typespec.io/) specifications.

- OpenAPI schemas to [TypeBox](https://github.com/sinclairzx81/typebox) schemas (via Elysia's `t`)
- Elysia routes with per-route validation
- App entry point + per-resource modules (controller / service / model)
- TypeBox component bundles (schemas, responses, parameters, …)
- Eden Treaty wrappers and a self-contained `App` type
- Client library hooks (SWR, TanStack Query, Preact Query, Solid Query, Vue Query, Svelte Query, Angular Query)
- A mock server

Asphodelos targets the [Bun](https://bun.sh/) runtime.

## Quick Start

### Installation

```bash
bun add -D asphodelos
```

### Configuration File

The CLI runs the config file in the working directory. Create `asphodelos.config.ts`:

```ts
import { defineConfig } from 'asphodelos'

export default defineConfig({
  input: 'openapi.yaml',
  output: 'src/index.ts', // default
})
```

`input` takes a `.yaml` / `.yml` / `.json` OpenAPI document, a `.tsp` TypeSpec entry, or an
`http(s)` URL that serves an OpenAPI document. A TypeSpec program has one `@service`, as each is a
document of its own: one with more stops the run, so keep the models that two services share in a
file without a `@service`. An error of the OpenAPI emitter stops it as well, such as a `@route` with
a query string, which would be left out.

```bash
bunx asphodelos
```

### CLI Reference

`asphodelos --help`:

```text
DESCRIPTION
  Asphodelos is a code generator from OpenAPI to Elysia

USAGE
  asphodelos [flags]

FLAGS
  --config, -c file    Config file to run (default: ./asphodelos.config.ts)
  --watch, -w          Rerun the config on every change to its documents or itself

GLOBAL FLAGS
  --help, -h                                                          Show help information
  --version, -v                                                       Show version information
  --wizard                                                            Start wizard mode for a command
  --completions <bash|zsh|fish|powershell|sh|pwsh>                    Print shell completion script (choices: bash, zsh, fish, powershell, sh, pwsh)
  --log-level <all|trace|debug|info|warn|warning|error|fatal|none>    Sets the minimum log level (choices: all, trace, debug, info, warn, warning, error, fatal, none)

EXAMPLES
  # Run every generator declared in ./asphodelos.config.ts
  asphodelos

  # Run a config file from another location
  asphodelos --config config/api.config.ts

  # Rerun on every change to the input documents or the config
  asphodelos --watch
```

The CLI runs the config file, `asphodelos.config.ts` in the working directory or the one
`--config` names, and nothing else: every input and output is declared there.

### Watch Mode

```bash
bunx asphodelos --watch
```

Reruns the config on every change to the input documents or to the config itself, and keeps
watching when a run fails. The whole directory of the input document is watched, so TypeSpec
imports and `$ref` files beside it trigger a rerun too — and so do the files a `$ref` or an import
reaches outside that directory. An input directory that is removed and recreated, or that does not
exist yet, is picked up when it appears.

### Example

input:

```yaml
openapi: 3.1.0
info:
  title: Asphodelos API
  version: '1.0.0'
paths:
  /elysia:
    get:
      summary: Welcome
      operationId: welcome
      responses:
        '200':
          description: OK
          content:
            application/json:
              schema:
                type: object
                required: [message]
                properties:
                  message:
                    type: string
```

output:

```text
src/
├── index.ts
└── modules/
    └── elysia/
        ├── index.ts    // controller
        ├── service.ts  // abstract class for business logic
        └── model.ts    // TypeBox models
```

```ts
// src/index.ts
import { Elysia } from 'elysia'

import { elysia } from './modules/elysia'

export const app = new Elysia().use(elysia)

if (import.meta.main) {
  app.listen(3000)
  console.log(`🦊 Elysia is running at ${app.server?.hostname}:${app.server?.port}`)
}
```

```ts
// src/modules/elysia/index.ts
import { Elysia } from 'elysia'

import { ElysiaModel } from './model'

export const elysia = new Elysia().get('/elysia', () => {}, {
  response: { 200: ElysiaModel.welcomeResponse200 },
  detail: { tags: [], summary: 'Welcome', operationId: 'welcome' },
})
```

```ts
// src/modules/elysia/model.ts
import { t, type UnwrapSchema } from 'elysia'

export const ElysiaModel = { welcomeResponse200: t.Object({ message: t.String() }) } as const

export type ElysiaModel = { [k in keyof typeof ElysiaModel]: UnwrapSchema<(typeof ElysiaModel)[k]> }
```

Handlers are empty stubs: TypeScript flags each one whose response is non-void until you
implement it. Importing `app` never starts a server.

```bash
bun add elysia
bun run src/index.ts
```

## Regeneration

The app entry and the `index.ts` and `service.ts` of each module are yours once they exist. Running
asphodelos again leaves them as you wrote them, comments and order included, and adds what they lack:

- a stub for each route that is new in the document, in front of the route that follows it there, so
  that a hook which you wrote in between holds for it too. Where one of its neighbors is in a
  `.guard()` or a `.group()` it goes there
- `.use()` of a module that is new in the document, beside its neighbors in the app entry
- the components that a new route names, the imports and the declarations of the generated file

What is added does not take the place of a handler of yours, nor open a module that you have behind a
guard. asphodelos follows the app entry through your files, by relative paths and by `@/`, the
directory of the app entry, and leaves a route or a module alone that is there already. It also leaves
these out, with a warning that says why:

- what may be there, as the code does not tell: a path or a prefix is no plain text, a handler is
  mounted, a file cannot be read
- a module whose neighbors you mount in another file, as a guard there may be meant for it
- a module that was there before and that you do not mount

A route that you take out comes back as a stub while the document has it. A new one is added to its
controller even where its neighbors are in another file, or where a route for any path in the app
entry, `.get('/*', …)`, has answered it so far. A warning says so then. A package that you mount is
not looked into.

A route that is there follows the document too, in its checks (`params`, `query`, `headers`, `cookie`,
`body` and `response`) and in the names of the parameters in its path. Only what asphodelos writes
there changes: a part of the model such as `ItemsModel.listQuery`, the name of a component and
`t.Void()`. A check of your own stays, such as `query: t.Object({ … })` or the name of a model of
yours, and so do the handler, the hooks and the `detail` of a route. A check that you take out comes
back. These get a warning:

- a route whose handler or hooks may read a parameter by its old name
- a route without options, `.get('/items', list)`. It gets no checks, as Elysia lets a hook that is
  behind such a route hold for it, and with options it may be open. `{ detail: {} }` is enough
- a route where a new check would change the request for your code. That is one in place of a guard's,
  and a `body` where a handler or a hook reads that of the `request` itself. It is a `query`, `headers`
  or `cookie` too where one reads those, as Elysia leaves only what the check declares. asphodelos
  follows a function of yours into the file that has it. Code that it cannot follow counts as reading
  all, and a package that you use as reading `headers` and `cookie`. Write such a check by hand
- a route whose options or path are written elsewhere, or that cannot have the new name of a
  parameter, as another route or a check of yours has the old one
- a route in another file of yours whose checks or names are not those of the document
- a route that would name a component which its app has not: another model of yours has the name, or
  the app is made by a function and registers it nowhere in the file

A component that the document no longer has goes from `.model({ … })` too, and a warning names the
routes and guards that still name it. A route that it no longer has stays: remove it by hand.

`model.ts` and the outputs of the other options are written again on every run.

## Vite Plugin

Watches your OpenAPI spec and `asphodelos.config.ts` for changes, then auto-regenerates code on save.

Requires `asphodelos.config.ts` in your project root.

```ts
// vite.config.ts
import { asphodelosVite } from 'asphodelos/vite-plugin'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [asphodelosVite()],
})
```

- **What it watches**: `asphodelos.config.ts`, every `.yaml` / `.yml` / `.json` / `.tsp` in the directory
  of `input` — a `$ref` or a TypeSpec import can reach a sibling file — and every file the document
  reads from outside that directory.
- **When it regenerates**: a config save always regenerates. A document save regenerates only when
  the documents' contents changed, or a generated file has gone missing; a save with nothing new in
  it is skipped.
- **When the browser reloads**: only when a generated file actually changed.
- **Cleanup**: an output that the config or the document no longer produces is removed. The app
  entry and `modules/` are never removed, because they hold your code.
- A config that fails to load is reported and the previous one stays in effect; the next save
  retries, so a typo never needs a restart. Every run is queued, so two never overlap.

## Eden Treaty Integration

### Type-Only Distribution

Emit a self-contained `export type App` so [Eden](https://elysiajs.com/eden/treaty/overview.html)
clients can call `treaty<App>(...)` without importing the runtime app.

```ts
export default defineConfig({
  input: 'openapi.yaml',
  types: { output: 'src/types.ts' },
})
```

### Generated Client

Generate the Treaty client itself, typed by the app entry. Its address comes from the
environment: `baseUrl` names the variable, and the generated file asserts it is set.

```ts
export default defineConfig({
  input: 'openapi.yaml',
  output: 'src/index.ts',
  client: { output: 'src/lib/client.ts', baseUrl: { env: 'VITE_API_URL' } },
})
```

```ts
// src/lib/client.ts
import { treaty } from '@elysiajs/eden'

import type { app } from '../index'

export const client = treaty<typeof app>(import.meta.env.VITE_API_URL!)
```

`source: 'process.env'` reads `process.env` instead, for code Node.js or Bun runs:

```ts
client: { output: 'src/lib/client.ts', baseUrl: { env: 'API_URL', source: 'process.env' } }
// export const client = treaty<typeof app>(process.env.API_URL!)
```

A URL a module exports is read as written — `value` is the export followed by what is read from
it, a string, and the module answers for it being there:

```ts
client: { output: 'src/lib/client.ts', baseUrl: { import: '@/env', value: 'env.API_URL' } }
// import { env } from '@/env'
// export const client = treaty<typeof app>(env.API_URL)
```

`sameOrigin: true` is for an app a host framework such as TanStack Start or Next.js serves beside
its pages. In a browser the client sends to the page's own origin, so there is no CORS to
configure; the variable is read only without a window, for a server render or a loader. Needs the
DOM lib.

```ts
client: { output: 'src/lib/client.ts', baseUrl: { env: 'API_URL', source: 'process.env' }, sameOrigin: true }
// export const client = treaty<typeof app>(
//   typeof window === 'undefined' ? process.env.API_URL! : window.location.origin,
// )
```

The origin is handed to treaty as it is: treaty adds `http://` for a local host or `https://`
otherwise when there is no scheme, and drops a trailing `/`.

The `index.ts` beside the client re-exports it, so it is imported as `./lib` — by `eden`, by the
hooks, and by your own code:

```ts
import { client } from './lib'

const { data, error } = await client.users({ id: '1' }).get()
```

The app is imported for its type only, so a browser bundle never pulls the server in. The project
needs `@elysiajs/eden`, with `elysia` resolving to one copy.

A path key with a query string right after a path parameter, such as `/jobs/{id}?beta=true`, is
left out of the app, its types, the mock, the Eden wrappers and the hooks, with a warning: Elysia
reads `:id?` as an optional parameter, which would hide the routes beside it (`/jobs/{id}/cancel`)
from the client. So is a path key with static text after a path parameter in its segment, such as
`/Accounts/{Sid}.json`: Elysia reads `:Sid.json` as the parameter `Sid.json`, so the route would
reject every request, and beside `/Accounts/{AccountSid}/Calls.json` the app would not start. A
module generated before keeps its handlers on regeneration, so remove such a route from it by hand.
A document whose every operation is left out, such as one of Google's custom methods only
(`/v1/{name}:generateAccessToken`), still gets its app, with no module, and the rest of the run.

Elysia reads a parameter from a colon to the end of its segment in static text as well. One path
such as `/documents:search` is routed, and its params model allows only this text, so a request to
`/documents:purge` gets a 422. Several for one HTTP method, `/documents:batchGet` and
`/documents:search`, would keep the app from starting, so all of them are left out in the same way.
So is one whose text after the colon a URL escapes, such as `/beans:type=Cache`, which Elysia cannot
route at all, and one with a path parameter further on, such as `/documents:batch/{id}`, whose value
Bun's router hands over by the wrong name. In `/users/:id` the segment is a parameter as a whole,
which takes any value.

Elysia refuses every request whose path has a parameter that the params model lacks, so a path
parameter that the document does not declare is a string in the model.

Static text before a path parameter in its segment, as in `/v{version}/items`, is routed by the app,
but the key is left out of the Eden wrappers and the hooks, with a warning: treaty calls a segment
as a parameter only when it starts with `:`, so the call would send the literal `/v:version/items`.
So is a path at or under a segment that treaty reads as something else: `subscribe`, its WebSocket,
as in `/accounts/{account}/subscribe`, or a method the path above answers, as `post` in
`/things/{id}/post` beside `POST /things/{id}`. No chain of properties reaches such a route. A
segment spelled like a method the path above does not answer is a property like any other.

### Imports Between Generated Files

Nothing is configured per file: how one generated file imports another follows from where the two
are written.

- In the same package, relatively — `./lib`, `../components/schemas`.
- Under the app entry's directory with `pathAlias: '@/'`, through the alias — `@/lib`,
  `@/components/schemas`.
- In different packages (each with its own `package.json`), by the name the output is published
  as: the top-level `package` for the app entry, `client.package` for the client, and `package` on
  each component section (`components.schemas.package`, `components.responses.package`, …), or on
  `components` in single-file mode. A relative path never crosses a package.

```ts
// apps/elysia/asphodelos.config.ts — the app, the client and the hooks in three packages
export default defineConfig({
  input: 'openapi.yaml',
  output: 'src/index.ts',
  package: '@packages/elysia', // the client imports `app` from here
  client: {
    output: '../eden/src/client.ts',
    baseUrl: { env: 'VITE_API_URL' },
    package: '@packages/eden', // the hooks import it from here
  },
  'tanstack-query': { output: '../react/src/api/hooks.ts' },
})
```

`@packages/elysia` exports `app` from its entry, `@packages/eden` exports the `index.ts` beside the client,
and `elysia` resolves to one copy across the workspace.

### Wrapper Functions

Generate one wrapper per operation over the generated client.

```ts
export default defineConfig({
  input: 'openapi.yaml',
  client: { output: 'src/lib/client.ts', baseUrl: { env: 'VITE_API_URL' } },
  eden: { output: 'src/eden.ts' },
})
```

## Client Library Integrations

Supported: SWR, TanStack Query, Preact Query, Solid Query, Vue Query, Svelte Query, Angular Query.

```ts
export default defineConfig({
  input: 'openapi.yaml',
  client: { output: 'src/lib/client.ts', baseUrl: { env: 'VITE_API_URL' } },
  'tanstack-query': { output: './src/tanstack-query.ts' },
})
```

The hooks are written into one file and import the generated client, so a `client` block comes
with them. Every hook calls that client and nothing else: its data, its error and its request
options are treaty's, and a response is parsed, and rejected, the way treaty does it. A path
segment with a `.` is a property of the client, `client['widget.json']`. A path key with static
text beside a path parameter, such as `/accounts/{sid}.json` or `/v{version}/items`, has no hook,
as described under the client above.

Every operation is named by its method and path: a GET on `/users/{id}` becomes `useUsersId`, with
`getUsersIdQueryKey` and `getUsersIdQueryOptions` beside it; a POST on `/users` becomes
`usePostUsers`, with `getPostUsersMutationKey` and `getPostUsersMutationOptions`. Two operations
whose names would be spelled alike, such as `/groups/{id}/epics` and `/groups/{id}/-/epics`, or a
name the file imports (a GET on `/query` is `useQuery`), are told apart as schema keys are: the
first keeps its names, and the next takes the first free suffix, `useGroupsIdEpics2` with
`getGroupsIdEpics2QueryKey`. Path parameters come first, then one `options` object, then the
library's own trailing argument (a `QueryClient`, or an accessor of one in Solid and Svelte; SWR
and Angular Query take none):

```ts
const user = useUsersId(
  { id: '1' },
  {
    query: { staleTime: 1_000 }, // the library's options, minus the key and the query function
    options: { headers: { 'x-trace': 'a' } }, // the client's request options
  },
)

const create = usePostUsers({ mutation: { onSuccess: () => invalidate() } })
create.mutate({ body: { name: 'Alice' } })
```

A required query or header, the operation's own or one its path item declares for every operation
under it, makes the request options required, in the hook as in treaty. A query's `options` are
part of its key, headers excluded; a mutation honors a `mutationKey` of your own over the generated
one. SWR hooks take `{ swr, options }` instead, where `swr` adds
`swrKey` (replaces the generated key) and `enabled` (a `false` turns the key into `null`), and
return the key they used beside SWR's result.

Angular Query hooks import `@tanstack/angular-query`, which needs Angular 20.1 or later. Projects
on the deprecated `@tanstack/angular-query-experimental` install `@tanstack/angular-query` in its
place before regenerating. The hooks take no `{ injector }` argument: outside an injection context,
wrap the call in Angular's `runInInjectionContext(injector, () => injectUsersId(...))`.

### Infinite Query (`x-pagination`)

Set `x-pagination: true` on a GET operation to generate infinite query hooks.

```yaml
paths:
  /items:
    get:
      x-pagination: true
```

The paging rules go in a `pagination` argument, ahead of the options:

```ts
const items = useInfiniteItems(
  {
    initialPageParam: 0,
    getNextPageParam: (lastPage) => lastPage.nextPage,
    getRequestArgs: (options, pageParam) => ({
      ...options,
      query: { ...options.query, page: Number(pageParam) },
    }),
  },
  { options: { query: { page: 0 } } },
)
```

Vue Query takes only `getRequestArgs` there, with `initialPageParam` / `getNextPageParam` in
`options.query`. SWR takes `pagination.getRequestArgs(options, index)` inside its options object,
and a `swr.swrKey` loader that returns `null` stops the paging.

## Mock Server Generation

Generates a standalone Elysia server that answers every operation with a
[`@faker-js/faker`](https://fakerjs.dev/) mock of its success response. Secured operations that
declare a `401` answer it when the credential is missing, and path parameters answer a declared
`404` for a sentinel value the schema accepts but no record is likely to carry.

```ts
export default defineConfig({
  input: 'openapi.yaml',
  mock: {
    output: 'src/mock.ts',
    delay: { min: 50, max: 200 },
    locale: 'ja',
  },
})
```

Like [Prism](https://stoplight.io/open-source/prism), a request can pick any response or named
example the document declares with the `Prefer` header (or the `__code` / `__example` query):

```bash
curl -H 'Prefer: code=404' http://localhost:3000/orders/1          # the 404 response
curl -H 'Prefer: example=pending' http://localhost:3000/orders/1   # a named example
curl -H 'Prefer: code=404, example=gone' http://localhost:3000/orders/1
curl 'http://localhost:3000/orders/1?__code=503'
```

A code falls back to its `4XX` range, then `default`. A code or example the operation does not
declare answers `500` with an `application/problem+json` body saying what is missing.

## Full Config Reference

Every generator is opted in by adding its section. `defineConfig` types the config — a value of
the wrong shape, an option that was removed, or hooks without the `client` block are refused as
you type — and the CLI checks the rest when it runs:

- A key the config does not know is an error, not a typo that is dropped.
- Every generator needs its own `output`. Two generators writing to one path is an error.
- `components.output` (one file) and the per-type `components.*` sections are mutually exclusive.
- A component section with `split: true` writes one file per entry plus an `index.ts` barrel into a
  directory; otherwise `output` is a single `.ts` file (a directory stands for its `index.ts`).
  A schema whose filename is the barrel's (`Index`), one Windows reserves (`Con`) or another
  schema's in another case is written to the first free `<name><n>.ts` (`index2.ts`) instead.
- Schema keys that differ only in case (`User`, `user`) would share a const: the first keeps
  `UserSchema`, the next is written as `User2Schema` — in `user2.ts` when split — and every
  generator names it so: a `$ref` to it, its model, its type (`User2`) and its mock. The keys of
  every other section are told apart the same way (`Id`, `id` are `IdParamsSchema`,
  `Id2ParamsSchema`), and a security scheme is renamed in every requirement that names it.
- A split directory belongs to the generator: every run empties its `.ts` files before refilling
  it, so an entry that leaves the document does not leave an orphaned file behind. Subdirectories,
  other files and the single-file outputs of other generators are left alone.
- Imports between generated files are worked out from where they are written; see
  [Imports Between Generated Files](#imports-between-generated-files). `package` names are
  module specifiers.
- `prefix` must start with `/`, and have a `:` only where a segment starts, as in `/:tenant`.
- `eden` and the hooks import the generated client, so they need the `client` block.
- The hooks (`swr`, `tanstack-query`, …) are always one file; `split` is no longer an option
  there, and neither is the `test` generator, `eden.docs`, or `import` and `client` on a section.

```ts
import { defineConfig } from 'asphodelos'

export default defineConfig({
  input: 'openapi.yaml',

  output: 'src/index.ts', // app entry; its directory holds modules/ and components/
  prefix: '/api/v3', // new Elysia({ prefix })
  port: '3000',
  integration: false, // true: no .listen(), a host framework owns the server
  // pathAlias: '@/', // import prefix for the app entry's directory: `@/index`, `@/lib`
  // package: '@packages/elysia', // the app's package name, for a client in another package
  readonly: false, // wrap top-level schemas in t.Readonly(...)
  // format: {}, // oxfmt FormatConfig

  // `exportTypes` adds `Static<typeof XSchema>` aliases. Every section, and `components` in
  // single-file mode, takes a `package`: the name other packages import it by when it is written
  // into a package of its own.
  components: {
    // output: 'src/components.ts', // single-file mode
    // package: '@packages/components',

    schemas: {
      output: 'src/components/schemas',
      split: true,
      exportTypes: true,
      // package: '@packages/schemas',
    },
    responses: {
      output: 'src/components/responses',
      split: true,
      exportTypes: true,
      // package: '@packages/responses',
    },
    parameters: {
      output: 'src/components/parameters',
      split: true,
      exportTypes: true,
      // package: '@packages/parameters',
    },
    requestBodies: {
      output: 'src/components/requestBodies',
      split: true,
      exportTypes: true,
      // package: '@packages/requestBodies',
    },
    headers: {
      output: 'src/components/headers',
      split: true,
      exportTypes: true,
      // package: '@packages/headers',
    },
    mediaTypes: {
      output: 'src/components/mediaTypes',
      split: true,
      exportTypes: true,
      // package: '@packages/mediaTypes',
    },
    examples: {
      output: 'src/components/examples',
      split: true,
      // package: '@packages/examples',
    },
    securitySchemes: {
      output: 'src/components/securitySchemes',
      split: true,
      // package: '@packages/securitySchemes',
    },
    links: {
      output: 'src/components/links',
      split: true,
      // package: '@packages/links',
    },
    callbacks: {
      output: 'src/components/callbacks',
      split: true,
      // package: '@packages/callbacks',
    },
    pathItems: {
      output: 'src/components/pathItems',
      split: true,
      // package: '@packages/pathItems',
    },
  },

  types: {
    output: 'src/types.ts',
  },

  client: {
    output: 'src/lib/client.ts', // re-exported by src/lib/index.ts
    // package: '@packages/eden', // what other packages import the client by
    baseUrl: { env: 'VITE_API_URL', source: 'import.meta.env' }, // import.meta.env.VITE_API_URL!
    // baseUrl: { import: '@/env', value: 'env.API_URL' }, // a value a module exports
    sameOrigin: false, // true: a browser uses window.location.origin, baseUrl is for the rest
  },

  // eden and the hooks import the generated client, so the `client` block above comes with them.
  eden: {
    output: 'src/eden.ts',
  },

  mock: {
    output: 'src/mock.ts',
    useExamples: true, // true: response examples | 'all': also schema/property examples | false
    locale: 'en', // @faker-js/faker/locale/<locale>
    // seed: 42, // optional: same body per route on every request (snapshot-friendly)
    delay: false, // ms, { min, max }, or false
    arrayMin: 1, // array length when the schema sets no minItems / maxItems
    arrayMax: 5,
  },

  swr: {
    output: 'src/swr.ts',
  },
  'tanstack-query': {
    output: 'src/tanstack-query.ts',
  },
  'preact-query': {
    output: 'src/preact-query.ts',
  },
  'solid-query': {
    output: 'src/solid-query.ts',
  },
  'vue-query': {
    output: 'src/vue-query.ts',
  },
  'svelte-query': {
    output: 'src/svelte-query.ts',
  },
  'angular-query': {
    output: 'src/angular-query.ts',
  },
})
```

## Vendor Extensions (x-\*)

An `x-` key among the paths, among an operation's responses or among a callback's expressions is
an extension, not an entry, and is skipped whatever it holds: it is not routed as a path, nor
answered as a status.

### Custom Validation Error Messages

Attach a custom error message with `x-<jsonSchemaKeyword>-message`, one extension per keyword.

```yaml
name:
  type: string
  minLength: 3
  maxLength: 20
  x-error-message: 'name must be a string'
  x-minLength-message: 'name must be at least 3 characters'
  x-maxLength-message: 'name must be at most 20 characters'
```

| Group       | Extensions                                                                                                                                                                                                                                                                                                  |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Common      | `x-error-message`, `x-required-message`†, `x-const-message`, `x-enum-message`                                                                                                                                                                                                                               |
| Numeric     | `x-minimum-message`, `x-maximum-message`, `x-exclusiveMinimum-message`, `x-exclusiveMaximum-message`, `x-multipleOf-message`                                                                                                                                                                                |
| String      | `x-minLength-message`, `x-maxLength-message`, `x-pattern-message`, `x-length-message`                                                                                                                                                                                                                       |
| Array       | `x-minItems-message`, `x-maxItems-message`, `x-uniqueItems-message`, `x-contains-message`, `x-minContains-message`, `x-maxContains-message`, `x-prefixItems-message`, `x-items-message`                                                                                                                     |
| Object      | `x-minProperties-message`, `x-maxProperties-message`, `x-additionalProperties-message`†, `x-propertyNames-message`, `x-patternProperties-message`†, `x-dependentRequired-message`, `x-dependentSchemas-message`, `x-properties-message`†, `x-unevaluatedProperties-message`†, `x-unevaluatedItems-message`† |
| Composition | `x-allOf-message`‡, `x-anyOf-message`, `x-oneOf-message`, `x-not-message`, `x-implication-message`                                                                                                                                                                                                          |
| Conditional | `x-if-message`†, `x-then-message`†, `x-else-message`†                                                                                                                                                                                                                                                       |

- † Kept on the schema, but Elysia 1.4 cannot route a 422 to it.
- ‡ Best-effort: a sibling error is usually reported first.

### Behavior Extensions

| Extension                                    | Effect                                                             |
| -------------------------------------------- | ------------------------------------------------------------------ |
| `x-trim`                                     | `t.Transform` that trims the string                                |
| `x-toLowerCase` / `x-lowercase`              | `t.Transform` that lower-cases the string                          |
| `x-toUpperCase` / `x-uppercase`              | `t.Transform` that upper-cases the string                          |
| `x-normalize`                                | `t.Transform` with `normalize('NFC' \| 'NFD' \| 'NFKC' \| 'NFKD')` |
| `x-startsWith` / `x-endsWith` / `x-includes` | Folded into `pattern`                                              |
| `x-emailRegex`                               | Replaces `pattern` on `format: email`                              |
| `x-readonly`                                 | `t.Readonly(...)`                                                  |
| `x-brand`                                    | `t.Unsafe<T & { readonly __brand: 'Name' }>(...)` on primitives    |
| `x-transform`                                | Replaces the schema with a raw `t.Transform(...)` expression       |

String transforms run **after** validation, so write `minLength` / `pattern` against the value as
it arrives, not as it looks after trimming or case-folding.

```yaml
UpdatedAt:
  type: string
  format: date-time
  x-transform: >-
    t.Transform(t.String()).Decode((v) => new Date(v)).Encode((v) => v.toISOString())
```

> **⚠️ Security:** `x-transform` is emitted verbatim and runs when the generated module is
> imported. Only generate from specs you author or fully trust.

`Decode` runs on requests and `Encode` on responses (only when the response declares a schema).
Keep query / path / header transforms on a `string` base. Eden types the decoded value, but the
wire carries the encoded one.

`x-uuidVersion`, `x-urlHostname`, `x-urlProtocol`, `x-urlNormalize`, `x-isoPrecision`,
`x-isoOffset`, `x-isoLocal`, `x-macDelimiter`, `x-jwtAlg`, `x-hashAlg` and `x-hashEnc` are
round-tripped through OpenAPI but emit no code.

### Coercion Formats

| `format`         | Generates           |
| ---------------- | ------------------- |
| `numeric`        | `t.Numeric()`       |
| `boolean-string` | `t.BooleanString()` |

Elysia already coerces query / path / header / cookie values and JSON bodies, so these only make
the intent explicit in a body. Do not add them to parameters.

A `multipart/form-data` or `application/x-www-form-urlencoded` body carries every field as text,
so a `number` or `boolean` declared in one is generated as `t.Numeric()` / `t.BooleanString()`
without being asked, and an array as `t.ArrayQuery()`, which reads a field sent once as well as
one repeated; `integer` fields are read from text by `t.Integer()` as they are. A form body that
references a component schema takes a copy of that schema, read from text the same way; the
component itself stays typed for the JSON bodies that share it.

A body declared with `required: false` may be left out, and the handler then gets `undefined`. One that
is sent is checked as the schema says: `{}` is refused where a property is required. Elysia reads no
body with a media type that it does not know, so one of those counts as left out. A JSON object that has
defaults and requires nothing else is made of them, so its handler gets `{ size: 10 }` instead, and that
of a multipart form without a file may get `{}`. A body without the flag has to be sent, although
OpenAPI takes it as optional too.

The media type of a request body is compared without its parameters and its case: one declared as
`application/json; charset=utf-8` is read as `application/json`. One declared only in versions,
`application/json;version=1` and `application/json;version=2`, can be either. A client has to send
the type in lower case, as Elysia reads no other.

Wherever a value arrives as text — a query, path, header or cookie parameter, or a form field — a
`number` or `boolean` `enum` or `const` accepts the spelling of each member beside the member and
reads it into the literal (`?level=2` reaches the handler as `2`, typed `1 | 2 | 3`), and a nullable
`integer`, `number` or `boolean` reads the word `null` as `null`. A nullable `string` keeps the word
as text. An array header or cookie is one comma-separated value, read by `t.ArrayQuery()`.

A parameter declared with `content` instead of `schema` takes the schema of its one document; an
`application/json` document is read as one JSON value (`t.ObjectString()` / `t.ArrayString()`). A
`pipeDelimited` or `spaceDelimited` query array is split on its separator, and a repeated name is
read too; the elements are decoded with TypeBox's `Value` (`@sinclair/typebox`, a peer dependency
of Elysia), which the model file then imports. `deepObject` and an exploded object parameter are
read only as one JSON-encoded value.

Where a parameter or a form field references a component that is not an object (`$ref` to a
`boolean`, a numeric `enum`, an array, …), the generated schema uses a copy of the component, read
from text the same way; the component itself stays typed for the JSON bodies that share it.

### Keywords Beside a Reference

The keywords written with a reference hold for the value together with the component, as JSON Schema
2019-09 and OpenAPI 3.1 read them. They are read the same way in every document, and wherever they
are written: beside the `$ref`, beside an `allOf`, or in a member of one.

```yaml
count: { $ref: '#/components/schemas/Count', maximum: 5 } # Count is an integer from 0 to 10
```

```ts
count: t.Integer({ minimum: 0, maximum: 5 })
```

The generated schema is a copy of the component with the keywords in it: the stricter of two
bounds, the members two enums share, the properties of both and the ones either requires. The
models, the types and the mock all read the result.

The objects an `allOf` lists become one object in the same way, whether they are components or
written in place:

```yaml
Dog:
  allOf:
    - $ref: '#/components/schemas/Pet'
    - type: object
      properties: { bark: { type: string } }
```

```ts
export const DogSchema = t.Object({ name: t.String(), bark: t.Optional(t.String()) })
```

Elysia does not read `t.Intersect([PetSchema, …])` as one object: it can refuse the properties one
member declares because another does not, and it converts no date that two of them declare. What
describes a component (its title, description, examples and `x-error-message`) stays with the
component when another schema adds properties to it. Keys that the object does not declare are
removed, as from any object, also where it is nested in another one. An object that extends a map
takes the keys of the map, but its static type names only the declared properties, as that of any
object with `additionalProperties` does.

A `oneOf` or an `anyOf` among the members stays in an intersection with the rest,
`t.Intersect([BaseSchema, t.Union([OpenedSchema, ClosedSchema])], { elysiaMeta: 'Intersect' })`.
Where the objects in it declare different properties, the meta type keeps Elysia from closing each
of them at the top of a body or a response, as one would refuse the properties of another. Such a
value keeps the keys that no member declares, which Elysia removes from an object, and a date that
only some of the branches declare stays a string. With `normalize: 'typebox'`, and in a response
with `aot: false`, TypeBox cleans the value instead, and keeps of the union only what the first
branch to accept the value declares. Elysia reads no such value from the text of a query or a header
parameter, so a request that sends one gets a 422.

A `type` alone beside a `$ref` only repeats the component's and is not read. An
`additionalProperties` there is said of the properties that neither the component nor the keywords
declare.

Keywords that cannot be generated as one schema with the component are left out with a warning:
another string format, a pattern or a length with a date, new properties for a component with
`additionalProperties: false`, any keyword with a component that is a `oneOf` or an `anyOf`, those
beside a reference that a component makes to itself, and those that need a copy inside three others.

### String Formats

Elysia validates `date`, `time`, `date-time`, `duration`, `uri`, `url`, `email`, `hostname`,
`ipv4`, `ipv6`, `uuid`, `byte` and the JSON-pointer formats itself. These others are checked with
a `pattern`, the regular expression Zod checks them with (combined with the schema's own `pattern`
when it has one):

`uuidv1`–`uuidv8`, `guid`, `hex`, `base64`, `base64url`, `nanoid`, `cuid2`, `ulid`, `ksuid`, `xid`,
`cidrv4`, `cidrv6`, `mac`, `e164`, `emoji`, `httpUrl`.

`password` is a UI hint and is dropped. Any other format — `creditCard`, `iban` and `currencyCode`
need a checksum or a list — is left off the schema with a warning, so the string is not validated
against it.

A `pattern` that needs the `u` flag, such as one with `\p{…}`, `\P{…}` or `\u{…}`, is generated as
`t.Intersect([t.String(), t.Unsafe<string>({ ...t.RegExp(new RegExp('…', 'u')), … })])`, as TypeBox
compiles the `pattern` of a `t.String` without it. Its static type is still `string`, but Elysia's
`sanitize` option reaches only a plain `t.String`, so it leaves such a value as it is. A pattern that
JavaScript does not compile, such as one with Java's `\p{Print}`, is left off with a warning.

Elysia removes undeclared keys before validating (`normalize`, on by default). An object keeps them
where the document allows them by `additionalProperties`, `true` or a schema, and where it declares
no property at all, as `{ type: object }`. Elysia copies such an object with all that it has, so
return plain data there: the `toJSON` of a class instance is not called, and what that hides would be
in the reply. In a `oneOf` or an `anyOf` such an object takes what another branch declares too, and a
date of that branch stays text. An `additionalProperties: false` object never sees an extra key and
drops it instead of rejecting it, and so does an object that is a `const` or a member of an `enum`.
Create the app with `new Elysia({ normalize: false })` to have such a key rejected.

A `oneOf` is generated as `t.Union`, as an `anyOf` is, so a value is not refused for matching more
than one of its branches. A check for exactly one would refuse valid values: by default the
undeclared keys that set two objects apart are gone before it runs, and `t.Integer()` reads a string
of digits that `t.String()` takes too.

In a parameter or a form field, a number that is out of the bounds of one branch is read by the next
one that accepts it: for `oneOf: [{ type: integer, maximum: 10 }, { type: string }]`, `7` is a number
and `42` a string. Where a branch is a list, an object or a date, such a number is still refused.

The schema `false`, which fits no value, is generated as `t.Never(…)`: a body, a parameter, a property
or an item that has it is refused. `true` is `t.Unknown()`.

A list with `prefixItems` is a `t.Tuple` where it has just one element for each of them: where
`minItems` with `maxItems` or `items: false` says so, and where nothing is said of its length and of
other elements, as the tools that mean a tuple often leave that out. Elysia cuts a longer list to that
length, as it removes the keys that an object does not declare. Any other list, such as one that goes
on with its `items`, is read in a `t.Transform` that checks each element by its place. Its static type
is a list of all that the elements can be: `(number | string | boolean)[]`. An undeclared key of an
element is removed there whatever `normalize` is, and an answer has to be plain data.

Elysia looks for a transform in the properties of an object, in the items of a list and in a union, and
chooses the branch of a union without it. So such a list stays a tuple, and a warning says so, in a
parameter or a form, in a map or another tuple, in a union with another list or object, in an `allOf`
that is an intersection, in a `not`, a `contains` or a dependent schema, and in a cycle of components
without a center. It does too where an element is a union of objects or has an `x-transform`. A
component that is in one of those places is a tuple everywhere.

A property that an object requires has to be there, also one that it does not declare, which takes
the schema of its `additionalProperties` or of a `patternProperties` that matches it. Where nothing
says what the value is, it is generated as `t.Not(t.Undefined(), …)`, any value but none, as a
`t.Unknown()` passes without one. A name that an object requires and forbids, often a typo in the
document, is named in a warning, as no value fits the object.

A `patternProperties` holds for the declared and the required properties that it matches, where both
are of a text, a number or a boolean: the two are written as one schema. Any other property stays as
it is declared, and a warning names the pattern that is left out for it. The values of other keys are
not held to a pattern.

`propertyNames`, `dependentRequired` and `dependentSchemas` are checked by a `t.Transform` around the
object as a request is read, with the text of the `x-…-message` or one of their own. A name is a text,
so an `enum` of numbers takes them as they are spelled. These are left out with a warning, as a valid
request would be refused there:

- the checks of an object in an intersection, and of one in a union where another object may fit
- a `not` with such a check in it, and a check inside of another one
- what depends on a property that gets its default from a component, as Elysia fills it in before
- what a `dependentSchemas` says of a property that is a date, an object or a list or has a default, as
  Elysia has read it by then

A property that has its own default asks for nothing. A response is not held to these checks, and
neither is an object in a map or in a tuple where nothing else in the body is converted, as Elysia looks
for no transform there.

A `multipleOf` is checked where a binary number holds it: a whole number, or a fraction of halves such
as `0.25`. One such as `0.01` is left out with a warning. TypeBox compares the remainder with zero,
which it is not even for `0.3` and `0.1`, so it would refuse valid numbers. A `not` with such a step in
it is left out as a whole, and so is the `maxContains` beside a `contains` with one. An `enum` beside it
is still held to it.

`minLength` and `maxLength` count UTF-16 code units, as TypeBox does. JSON Schema counts characters: `🍄`
is one, and has a length of 2 here. Where that matters, write the bounds as a `pattern`, which counts
characters where it has a `\u{…}` or a `\p{…}`: `^[\u{0}-\u{10FFFF}]{1,20}$`.

An `enum` is generated without the members that a keyword beside it refuses: of `enum: [1, 2, 3]` with
`multipleOf: 2` only the `2` is left. A warning names the others, and says so where none is left and
any value is refused. The `type` and the `format` are no such keywords. Documents have `type: string`
beside `enum: [1, 2]`, or a `null` type beside an `enum` without `null`, and mean what both say.

A `not` is generated as `t.Not(…, { someOf: [], elysiaMeta: 'Not' })`: without the empty `someOf`
Elysia reads the `not` as a list and throws, and without the meta type it closes the objects in it.
What is written beside a `not` is not checked, but for an `enum` or a `const`, which is generated
alone, without the members that the `not` refuses and without an `x-not-message`. As members of one
`allOf` both are, and an object there keeps its undeclared keys. Beside an integer, a date or a list
the `not` is left out with a warning, and in a parameter or a form field beside anything but a string.

Elysia takes one parameter name for a place in the paths. Where the document has several, as in
`/users/{id}` and `/users/{userId}/posts`, the app, its types and the mock use one for all of them:
the longest identifier, `params.userId`, unless a path has it further in as well.

A header parameter is keyed by its lower-case name (`X-Request-Id` becomes `x-request-id`), which
is how Elysia hands headers to the handler.
A header parameter named `Accept`, `Content-Type` or `Authorization` is ignored, as OpenAPI
specifies: the media types and the security schemes describe those headers. It is neither validated
nor typed, and generation warns about it. Read such a header from the request
(`request.headers.get('authorization')`): once an operation declares another header, Elysia keeps
only the declared ones in `headers`.

A response is checked by the schema of its JSON. A `*/*` or `application/*` names no other type, so
its schema counts as that of JSON. A response of texts alone (`text/plain`, `text/csv`) with
`type: string` is checked as a string. For a file, XML, JSON without a schema and what else the
document does not tell, any value passes (`t.Unknown()`). One without `content` is `t.Void()`. Where
a response has JSON beside another type, return the other as a `Response`, which Elysia does not
check.

A response range such as `2XX` with content is declared for every status Elysia names in it
that carries a body (`200`–`208` without `204` and `205` for `2XX`), since Elysia validates a
response by its exact status. A status the operation declares itself keeps its own schema, and
`422` stays Elysia's validation error.

### Unsupported Extensions

`x-refine`, `x-superRefine`, `x-prefault` (use `default`), `x-decode` / `x-encode` (use
`x-transform`), `x-cookie-secrets`, `x-unionEnum`, `x-composite` and `x-form` are not supported.

## Contributing

We welcome feedback and contributions!

- Open an issue at [GitHub Issues](https://github.com/nakita628/asphodelos/issues)
- Submit a pull request with your improvements

Lint and tests run from the repository root:

```bash
bun run check          # format check, lint, type check, tests, then the client suite
bun run fix            # autofix formatting, oxlint, markdownlint and textlint
bun run lint           # oxlint, knip, markdownlint, textlint, cspell, secretlint, actionlint
bun run knip           # unused files, dependencies and exports, then the same over shipped code only
bun run test           # unit tests
bun run test:clients   # build, then compile and run the generated hooks under test/
bun run test:pack      # build, pack, and install the tarball with npm into an empty project
```

## License

Distributed under the MIT License. See [LICENSE](https://github.com/nakita628/asphodelos?tab=MIT-1-ov-file) for more information.
