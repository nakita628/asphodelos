import path from 'node:path'

import { Effect } from 'effect'

import { emit } from '../../emit/index.js'
import { GenerateError } from '../../error/index.js'
import { readFile } from '../../fsp/index.js'
import { appFile } from '../../generator/app/index.js'
import { controllerFile, schemaIdent } from '../../generator/controller/index.js'
import { modelFile } from '../../generator/model/index.js'
import { serviceFile } from '../../generator/service/index.js'
import {
  HTTP_METHODS,
  makeModuleSpec,
  moduleComponentRefs,
  moduleInlineSchemas,
  operationsByResource,
} from '../../helper/index.js'
import { isWide, mergeSource, moduleOf } from '../../merge/index.js'
import type { Roots, Surroundings } from '../../merge/index.js'
import type { OpenAPI } from '../../openapi/index.js'
import { readSurroundings } from './surroundings.js'

/**
 * Keeps whatever the user already wrote in `output` when regenerating over it. The other files of the
 * user are read only where there is a route or a module to add.
 */
function merged<E, R>(
  code: string,
  output: string,
  roots: Roots,
  surroundings: Effect.Effect<Surroundings, E, R>,
) {
  return Effect.gen(function* () {
    const existing = yield* readFile(output)
    if (existing === null) return code
    const file = path.relative(process.cwd(), output)
    const around = isWide(existing, code, file, roots) ? yield* surroundings : roots
    return mergeSource(existing, code, file, around)
  })
}

/** Whether a path or a webhook of the document declares an operation, routed or not. */
function declaresOperation(api: OpenAPI) {
  return [...Object.values(api.paths ?? {}), ...Object.values(api.webhooks ?? {})].some(
    (pathItem) =>
      typeof pathItem === 'object' &&
      pathItem !== null &&
      (pathItem.$ref !== undefined ||
        HTTP_METHODS.some((method) => pathItem[method] !== undefined)),
  )
}

export function elysia(
  api: OpenAPI,
  options: {
    output?: string
    prefix?: string
    port?: string
    integration?: boolean
    readonly?: boolean
    /** The import prefix standing for the app entry's directory, `@` for `@/`, when there is one. */
    pathAlias?: string
    components?: {
      readonly [k: string]: {
        readonly output: string
        readonly split?: boolean
        readonly import?: string
      }
    }
    componentsOutput?: string
    /** How the modules import the single-file components, when not relatively. */
    componentsImport?: string
  } = {},
) {
  return Effect.gen(function* () {
    const byResource = operationsByResource(api)
    const resources = [...byResource.keys()]
    // A document whose every operation is left out, each with its warning, still has an app: one
    // with no module, so the client, its types and the rest of the run stay what they are.
    if (resources.length === 0 && !declaresOperation(api)) {
      return yield* new GenerateError({ message: 'no operations found in OpenAPI document' })
    }

    const components = api.components ?? {}
    const componentSchemas = components.schemas ?? {}
    const componentNames = new Set(Object.keys(componentSchemas))

    const appOutput = options.output ?? 'src/index.ts'
    const appAbs = path.resolve(process.cwd(), appOutput)
    const baseDir = path.dirname(appAbs)
    const modulesDir = path.join(baseDir, 'modules')
    const schemasImportFromModule = (() => {
      const fromFile = path.join(modulesDir, '_', 'index.ts')
      if (options.componentsOutput) {
        if (options.componentsImport) return options.componentsImport
        const target = path.resolve(process.cwd(), options.componentsOutput)
        return makeModuleSpec(fromFile, { output: target, split: false })
      }
      const cfg = options.components?.schemas
      if (cfg?.import) return cfg.import
      if (cfg?.output) {
        const target = path.resolve(process.cwd(), cfg.output)
        return makeModuleSpec(fromFile, { output: target, split: cfg.split })
      }
      return options.pathAlias
        ? `${options.pathAlias}/components/schemas`
        : '../../components/schemas'
    })()

    const modules = resources.map((resource) => {
      const items = byResource.get(resource) ?? []
      const routes = items.map((i) => i.route)
      const inline = items.flatMap((i) => i.inlineSchemas)
      const refs = [
        ...moduleComponentRefs(routes, inline, componentNames, componentSchemas),
      ].toSorted()
      const dir = path.join(modulesDir, resource)
      return {
        dir,
        model: modelFile(
          resource,
          moduleInlineSchemas(inline),
          componentNames,
          schemasImportFromModule,
          options.readonly,
        ),
        service: serviceFile(resource),
        controller: controllerFile(resource, routes, refs, componentNames, schemasImportFromModule),
      }
    })

    // `@/` and the like stand for the directory of the app entry, and so does its path.
    const fronts = [options.pathAlias, '@', '~', '#', path.relative(process.cwd(), baseDir)]
    const controllers = modules.map(({ dir }) => path.join(dir, 'index.ts'))
    const roots = {
      aliases: new Map(fronts.flatMap((front) => (front ? [[`${front}/`, baseDir] as const] : []))),
      modules: new Map(
        modules.map(({ dir, controller }) => [moduleOf(path.join(dir, 'index.ts')), controller]),
      ),
      components: {
        from: schemasImportFromModule,
        names: new Set([...componentNames].map(schemaIdent)),
      },
    }
    const surroundings = yield* Effect.cached(readSurroundings(appAbs, controllers, roots))
    const appCode = yield* merged(
      appFile(resources, {
        prefix: options.prefix,
        integration: options.integration,
        port: options.port,
      }),
      appAbs,
      roots,
      surroundings,
    )

    function writeModule({ dir, model, service, controller }: (typeof modules)[number]) {
      return Effect.gen(function* () {
        const servicePath = path.join(dir, 'service.ts')
        const controllerPath = path.join(dir, 'index.ts')
        const [serviceCode, controllerCode] = yield* Effect.all(
          [
            merged(service, servicePath, roots, surroundings),
            merged(controller, controllerPath, roots, surroundings),
          ],
          { concurrency: 'unbounded' },
        )
        return [
          emit(model, dir, path.join(dir, 'model.ts')),
          emit(serviceCode, dir, servicePath),
          emit(controllerCode, dir, controllerPath),
        ]
      })
    }

    const moduleWrites = yield* Effect.all(modules.map(writeModule), { concurrency: 'unbounded' })
    yield* Effect.all([emit(appCode, baseDir, appAbs), ...moduleWrites.flat()], {
      concurrency: 'unbounded',
    })

    const outDir = `${path.posix.dirname(appOutput)}/`
    return resources.length === 0
      ? `Generated the app with no module, every operation being left out → ${outDir}`
      : `Generated ${resources.length} module(s) (${resources.join(', ')}) → ${outDir}`
  })
}
