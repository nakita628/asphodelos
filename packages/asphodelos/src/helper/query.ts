import path from 'node:path'

import { Effect } from 'effect'

import { emit } from '../emit/index.js'
import type { OpenAPI, Operation } from '../openapi/index.js'
import { capitalize, filterDefined, methodPath, resourcePrefix } from '../utils/index.js'
import { edenChain } from './eden.js'
import {
  elysiaRouted,
  HTTP_METHODS,
  makePrefixKeyCodes,
  resolveOperation,
  treatyReachable,
} from './openapi.js'
import { isTreatyPath } from './path-params.js'
import { isOptionalBody } from './schema.js'

/**
 * The trailing argument a library's hooks take after their options: a `QueryClient` (an accessor
 * of one in Solid and Svelte). The hooks forward it, so a caller can target a client other than
 * the provided one. SWR and Angular take none.
 */
type HookTail = {
  readonly name: string
  readonly query: string
  readonly infinite: string
  readonly mutation: string
  readonly imports: readonly string[]
}

export type QueryHookConfig = {
  readonly label: string
  readonly packageName: string
  readonly hookPrefix: string
  readonly queryFn: string
  readonly mutationFn: string
  readonly infiniteQueryFn: string
  readonly immutableQueryFn?: string
  readonly isSWR?: boolean
  /** Solid, Svelte and Angular take the options as a thunk, `() => options`. */
  readonly useThunk?: boolean
  /** Solid aliases every option type to `Accessor<...>`; the caller's slot is the unwrapped object. */
  readonly unwrapOptionsAccessor?: boolean
  /** Vue: a path parameter may be a ref, the option types are `MaybeRef` unions, and there is no options helper. */
  readonly isVueQuery?: boolean
  readonly suspenseQueryFn?: string
  readonly suspenseInfiniteQueryFn?: string
  readonly queryOptionsType?: string
  readonly suspenseQueryOptionsType?: string
  readonly mutationOptionsType?: string
  readonly infiniteOptionsType?: string
  readonly suspenseInfiniteOptionsType?: string
  readonly hookTail?: HookTail
}

// The hook supplies these itself, so the caller's slot leaves them out — the shape
// openapi-react-query uses. The libraries type `queryKey` as required, which otherwise forces the
// caller to pass a key the hook then overwrites, and leaves `select` unable to bind TData.
const QUERY_OMIT_KEYS = `'queryKey' | 'queryFn'`
// Infinite hooks also supply both page-param functions, from `pagination`.
const INFINITE_OMIT_KEYS = `'queryKey' | 'queryFn' | 'initialPageParam' | 'getNextPageParam'`
// Mutation hooks supply `mutationFn` — the operation contract that types `data` — so the slot
// leaves it out. `mutationKey` stays: mutations are not cached, so the key is metadata rather than
// identity (`useIsMutating` / `setMutationDefaults` go by it), and the hook honours the caller's
// key over the factory's, the way the SWR mutation hook honours `swrKey`.
const MUTATION_OMIT_KEYS = `'mutationFn'`

// Vue's option types are unions — `MaybeRef<{...}>` (`Ref | ComputedRef | object`), plus a getter
// for mutations — and a plain `Omit` over a union keeps only the keys every member shares: none.
// The hook spreads the value, which only works on the plain object anyway, so `Extract` keeps that
// member. For queries it is the only one with the required `queryKey`. Mutation options are all
// optional, so the probe is a weak type: a `Ref` (only `value`) and a getter (no properties) share
// nothing with it and drop out, while the plain object matches.
const VUE_QUERY_MEMBER = `{ queryKey: unknown }`
const VUE_MUTATION_MEMBER = `{ mutationFn?: unknown }`

/** The caller's options slot: the library type, unwrapped for Solid, narrowed for Vue, minus the keys the hook supplies. */
function slotType(config: QueryHookConfig, optionsType: string, keys: string, vueMember?: string) {
  const objectType = config.isVueQuery
    ? `Extract<${optionsType}, ${vueMember ?? VUE_QUERY_MEMBER}>`
    : config.unwrapOptionsAccessor
      ? `ReturnType<${optionsType}>`
      : optionsType
  return `Omit<${objectType}, ${keys}>`
}

function tailOf(config: QueryHookConfig, kind: 'query' | 'infinite' | 'mutation') {
  const tail = config.hookTail
  return tail
    ? { sig: `, ${tail.name}?: ${tail[kind]}`, arg: `, ${tail.name}` }
    : { sig: '', arg: '' }
}

/**
 * One operation as the hooks see it, read off the Eden treaty client: how its path parameters are
 * passed, what its request options are, what it answers with, and how a request is written.
 */
type Target = {
  /** The path parameters, in order: `params`, `params2`, … with their types. */
  readonly params: readonly { readonly name: string; readonly type: string }[]
  /** The request options the operation takes: query, headers, fetch. */
  readonly optionsType: string
  /** Whether a required query or header makes the options mandatory. */
  readonly requiredOptions: boolean
  /** Whether the options take part in the cache key (the operation has query parameters). */
  readonly hasKeyArgs: boolean
  /** The members of the options that never belong in a cache key. */
  readonly keyDrops: readonly string[]
  readonly dataT: string
  readonly errorT: string
  /** For a mutation: the request body type, when the method carries one. */
  readonly bodyType?: string
  /** Whether the body is required in the mutation variables. */
  readonly bodyRequired: boolean
  /**
   * The statements of a `queryFn`, given the expressions for each path parameter and the options.
   * `signal` forwards the query function's abort signal to the request; SWR has none.
   */
  readonly queryBody: (
    paramExprs: readonly string[],
    optionsExpr: string,
    signal: boolean,
  ) => string
  /** The statements of a `mutationFn`, given the expressions for the path parameters, body and options. */
  readonly mutationBody: (
    paramExprs: readonly string[],
    bodyExpr: string,
    optionsExpr: string,
  ) => string
}

function isBodyMethod(method: string) {
  return method === 'post' || method === 'put' || method === 'patch' || method === 'delete'
}

function edenTarget(
  fullPath: string,
  method: string,
  operation: Operation,
  client: string,
  components: OpenAPI['components'],
): Target {
  const { requestBody } = operation
  const { callExpr, methodHostTypeExpr, paramArgs } = edenChain(fullPath, client, method)
  const argsType = `Parameters<${methodHostTypeExpr}>`
  // Eden treaty types every method except get/head as `(body, options)`: the first argument is the
  // request body, the second the query/header options.
  const withBody = isBodyMethod(method)
  const optionsType = withBody ? `${argsType}[1]` : `${argsType}[0]`
  // Eden's `Awaited<ReturnType<M>>` is a discriminated union: the success branch is
  // `{ data: SuccessData; error: null }`, the error branch `{ data: null; error: Err }`. The success
  // branch is picked by `error: null` — `Exclude<data, null>` would drop a legitimately nullable
  // response — and the error by excluding the `null` that only the success branch carries.
  const response = `Awaited<ReturnType<${methodHostTypeExpr}>>`
  // A required query or header makes Eden's options argument required as well, so the hooks
  // cannot type it as optional without collapsing the required member.
  const requiredOptions = (operation.parameters ?? []).some(
    (p) => 'in' in p && (p.in === 'query' || p.in === 'header') && p.required === true,
  )
  const call = (exprs: readonly string[]) =>
    paramArgs.reduce(
      (acc, param, index) => acc.replace(`(${param.name})`, `(${exprs[index] ?? param.name})`),
      callExpr,
    )
  const access = requiredOptions ? '.' : '?.'
  return {
    params: paramArgs.map((p) => ({ name: p.name, type: p.typeExpr })),
    optionsType,
    requiredOptions,
    hasKeyArgs: (operation.parameters ?? []).some((p) => ('in' in p ? p.in === 'query' : true)),
    keyDrops: ['headers', 'fetch', 'throwHttpError'],
    dataT: `Extract<${response}, { error: null }>['data']`,
    errorT: `Exclude<${response}['error'], null>`,
    ...(withBody ? { bodyType: `${argsType}[0]` } : {}),
    // Eden types the body of a method without a schema as an optional `unknown`, so the variables
    // leave it optional too and a DELETE is triggered with `{}`. So is one that may be left out.
    bodyRequired: requestBody !== undefined && !isOptionalBody(requestBody, components),
    queryBody: (exprs, options, signal) =>
      `const{data,error}=await ${call(exprs)}(${signal ? `{...${options},fetch:{...${options}${access}fetch,signal}}` : options});if(error)throw error;return data`,
    mutationBody: (exprs, body, options) =>
      `const{data,error}=await ${call(exprs)}(${withBody ? `${body},${options}` : options});if(error)throw error;return data`,
  }
}

/** The names of one query operation's hooks and helpers. */
type Names = {
  readonly hook: string
  readonly suspense: string
  readonly immutable: string
  readonly infinite: string
  readonly suspenseInfinite: string
  readonly key: string
  readonly options: string
  readonly infiniteKey: string
  readonly infiniteOptions: string
}

// GET is the resource's default read, so its names carry only the path (`useUsers`,
// `getUsersQueryKey`). HEAD keeps its method (`useHeadUsers`) so it can sit next to the GET on the
// same path, the way the mutation names do (`usePostUsers`). SWR names keep the method throughout
// (`useGetUsers`, `getGetUsersKey`). The suffix keeps them unique in their file (`useUsers2`).
function queryNames(
  config: QueryHookConfig,
  method: string,
  pathStr: string,
  suffix: string,
): Names {
  const name = `${capitalize(methodPath(method === 'get' ? '' : method, pathStr))}${suffix}`
  const full = `${capitalize(methodPath(method, pathStr))}${suffix}`
  if (config.isSWR) {
    return {
      hook: `${config.hookPrefix}${full}`,
      suspense: '',
      immutable: `${config.hookPrefix}Immutable${full}`,
      infinite: `${config.hookPrefix}Infinite${full}`,
      suspenseInfinite: '',
      key: `get${full}Key`,
      options: '',
      infiniteKey: `get${full}InfiniteKey`,
      infiniteOptions: '',
    }
  }
  return {
    hook: `${config.hookPrefix}${name}`,
    suspense: `${config.hookPrefix}Suspense${name}`,
    immutable: '',
    infinite: `${config.hookPrefix}Infinite${name}`,
    suspenseInfinite: `${config.hookPrefix}SuspenseInfinite${name}`,
    key: `get${name}QueryKey`,
    options: `get${name}QueryOptions`,
    infiniteKey: `get${name}InfiniteQueryKey`,
    infiniteOptions: `get${name}InfiniteQueryOptions`,
  }
}

/**
 * How the path parameters are spelled: plain values, thunks (the hooks of Solid, Svelte and
 * Angular), or refs (Vue). The key getters and factories take plain values — refs in Vue, so a
 * key can follow one — and the hooks pass theirs on to them.
 */
type Spelling = {
  /** The parameter list for the path parameters. */
  readonly paramSig: (target: Target) => readonly string[]
  /** The expressions that read each path parameter's value inside a body. */
  readonly paramRead: (target: Target) => readonly string[]
  /** The expressions a hook passes its path parameters on with, to a key getter or factory. */
  readonly paramPass: (target: Target) => readonly string[]
}

const PLAIN: Spelling = {
  paramSig: (target) => target.params.map((p) => `${p.name}: ${p.type}`),
  paramRead: (target) => target.params.map((p) => p.name),
  paramPass: (target) => target.params.map((p) => p.name),
}
const THUNK: Spelling = {
  paramSig: (target) => target.params.map((p) => `${p.name}: () => ${p.type}`),
  paramRead: (target) => target.params.map((p) => `${p.name}()`),
  paramPass: (target) => target.params.map((p) => `${p.name}()`),
}
const REF: Spelling = {
  paramSig: (target) => target.params.map((p) => `${p.name}: MaybeRefOrGetter<${p.type}>`),
  paramRead: (target) => target.params.map((p) => `toValue(${p.name})`),
  paramPass: (target) => target.params.map((p) => p.name),
}

/** How the key getters and factories of a library spell the path parameters. */
function baseSpelling(config: QueryHookConfig): Spelling {
  return config.isVueQuery ? REF : PLAIN
}

/** How the hooks of a library spell the path parameters. */
function hookSpelling(config: QueryHookConfig): Spelling {
  if (config.useThunk) return THUNK
  return baseSpelling(config)
}

/**
 * The cache key getter of a query: `['<prefix>', '<path>', ...params, keyArgs?]`, where `keyArgs`
 * is the options without the members that never identify a resource (headers, fetch). The
 * structured key lets a caller invalidate by prefix, by endpoint or by one request. An infinite
 * query puts `'infinite'` after the path, so its prefix matches infinite lists only.
 *
 * @see https://tanstack.com/query/latest/docs/framework/react/guides/query-keys
 */
function keyGetterCode(
  name: string,
  target: Target,
  spelling: Spelling,
  prefix: string,
  fullPath: string,
  marker?: string,
) {
  const sig = [
    ...spelling.paramSig(target),
    ...(target.hasKeyArgs
      ? [`options${target.requiredOptions ? '' : '?'}: ${target.optionsType}`]
      : []),
  ]
  const drops = target.keyDrops.map((key, index) => `${key}:_${String.fromCodePoint(97 + index)}`)
  const keyArgs = target.hasKeyArgs ? `const{${drops.join(',')},...keyArgs}=options??{};` : ''
  const tuple = [
    `'${prefix}'`,
    `'${fullPath}'`,
    ...(marker ? [`'${marker}'`] : []),
    ...spelling.paramRead(target),
    ...(target.hasKeyArgs ? ['keyArgs'] : []),
  ].join(', ')
  return `export function ${name}(${sig.join(', ')}){${keyArgs}return[${tuple}]as const}`
}

function keyCall(name: string, target: Target, spelling: Spelling, optionsExpr: string) {
  const args = [...spelling.paramPass(target), ...(target.hasKeyArgs ? [optionsExpr] : [])]
  return `${name}(${args.join(', ')})`
}

// Vue hooks take a path parameter as `MaybeRefOrGetter`, so the key has to follow it: a plain
// getter call unwraps once at setup and freezes the key, and a changed `Ref` would never refetch.
// `computed` keeps it live — Vue Query unwraps `MaybeRefDeep` keys itself. The key getters stay
// plain arrays, which is what invalidation and cache lookups want.
function vueKey(target: Target, call: string) {
  return target.params.length > 0 ? `computed(()=>${call})` : call
}

/**
 * The hook's `options` parameter: the caller's slot beside the request options, optional unless
 * the request options are required. Thunk libraries take the whole object as `() => {...}`.
 */
function hookOptions(
  config: QueryHookConfig,
  target: Target,
  slotName: 'query' | 'mutation',
  slot: string,
  withClientOptions = true,
) {
  const required = target.requiredOptions && withClientOptions
  const members = [
    `${slotName}?: ${slot}`,
    ...(withClientOptions
      ? [`options${target.requiredOptions ? '' : '?'}: ${target.optionsType}`]
      : []),
  ]
  const type = `{ ${members.join('; ')} }`
  return {
    sig: `options${required ? '' : '?'}: ${config.useThunk ? `() => ${type}` : type}`,
    // How the body reads its options: a thunk is called, a plain object is used as it is.
    read: config.useThunk
      ? required
        ? 'options()'
        : 'options?.()??{}'
      : required
        ? 'options'
        : 'options??{}',
  }
}

/**
 * A GET: key getter, `queryOptions` factory, hook and suspense hook.
 *
 * The request is written once, in the factory, and the hooks spread it with the caller's
 * options: `{ ...getXQueryOptions<TData, TError>(params, clientOptions), ...query }`. The factory
 * carries the hooks' `<TData, TError>` so that spread type-checks — `queryOptions()` bakes both
 * into its result. Vue is the exception: its `MaybeRef` option types do not take the branded
 * factory, so its factory is a plain object and its hooks write the key and the request inline.
 */
function queryCode(
  config: QueryHookConfig,
  names: Names,
  target: Target,
  prefix: string,
  fullPath: string,
) {
  const base = baseSpelling(config)
  const hooks = hookSpelling(config)
  const keyCode = keyGetterCode(names.key, target, base, prefix, fullPath)
  const keyType = `ReturnType<typeof ${names.key}>`
  const reads = base.paramRead(target)
  const factorySig = [
    ...base.paramSig(target),
    `options${target.requiredOptions ? '' : '?'}: ${target.optionsType}`,
  ].join(', ')
  const generics = `<TData = ${target.dataT}, TError = ${target.errorT}>`
  const tail = tailOf(config, 'query')
  if (config.isVueQuery) {
    const factory = `export function ${names.options}(${factorySig}){return{queryKey:${vueKey(target, keyCall(names.key, target, base, 'options'))},queryFn:async({signal}:QueryFunctionContext)=>{${target.queryBody(reads, 'options', true)}}}}`
    const slot = slotType(
      config,
      `${config.queryOptionsType}<${target.dataT}, TError, TData, ${target.dataT}, ${keyType}>`,
      QUERY_OMIT_KEYS,
    )
    const options = hookOptions(config, target, 'query', slot)
    const hook = `export function ${names.hook}${generics}(${[...base.paramSig(target), options.sig].join(', ')}${tail.sig}){const{query:queryOptions,options:clientOptions}=${options.read};return ${config.queryFn}({...queryOptions,queryKey:${vueKey(target, keyCall(names.key, target, base, 'clientOptions'))},queryFn:async({signal})=>{${target.queryBody(reads, 'clientOptions', true)}}}${tail.arg})}`
    return [keyCode, factory, hook]
  }
  const factory = `export function ${names.options}${generics}(${factorySig}){return queryOptions<${target.dataT},TError,TData,${keyType}>({queryKey:${keyCall(names.key, target, base, 'options')},queryFn:async({signal})=>{${target.queryBody(reads, 'options', true)}}})}`
  const factoryCall = `${names.options}<TData,TError>(${[...hooks.paramPass(target), 'clientOptions'].join(', ')})`
  const hookOf = (hookName: string, queryFn: string, optionsType: string) => {
    const slot = slotType(
      config,
      `${optionsType}<${target.dataT}, TError, TData, ${keyType}>`,
      QUERY_OMIT_KEYS,
    )
    const options = hookOptions(config, target, 'query', slot)
    const sig = [...hooks.paramSig(target), options.sig].join(', ')
    if (config.useThunk) {
      return `export function ${hookName}${generics}(${sig}${tail.sig}){return ${queryFn}(()=>{const{query,options:clientOptions}=${options.read};return{...${factoryCall},...query}}${tail.arg})}`
    }
    return `export function ${hookName}${generics}(${sig}${tail.sig}){const{query:queryOptions,options:clientOptions}=${options.read};return ${queryFn}({...${factoryCall},...queryOptions}${tail.arg})}`
  }
  const parts = [
    keyCode,
    factory,
    hookOf(names.hook, config.queryFn, config.queryOptionsType ?? ''),
  ]
  if (config.suspenseQueryFn && config.suspenseQueryOptionsType) {
    parts.push(hookOf(names.suspense, config.suspenseQueryFn, config.suspenseQueryOptionsType))
  }
  return parts
}

/**
 * A paginated GET (`x-pagination: true`): infinite key getter, `infiniteQueryOptions` factory,
 * infinite hook and suspense infinite hook.
 *
 * `pagination` carries the three page-param concerns TanStack v5 requires that the flag cannot
 * supply: where paging starts, how to read the next page param from a page, and how a page param
 * maps onto the request options (`getRequestArgs`). The factory carries the hooks' generics and
 * the hooks spread it. Vue Query's helper types `initialPageParam` as `MaybeRefDeep<TPageParam>`,
 * which a generic parameter never satisfies, so Vue gets a plain factory and inline hooks, with the
 * page-param functions traveling in the caller's `query` slot.
 */
function infiniteCode(
  config: QueryHookConfig,
  names: Names,
  target: Target,
  prefix: string,
  fullPath: string,
) {
  const base = baseSpelling(config)
  const hooks = hookSpelling(config)
  const keyCode = keyGetterCode(names.infiniteKey, target, base, prefix, fullPath, 'infinite')
  const keyType = `ReturnType<typeof ${names.infiniteKey}>`
  const reads = base.paramRead(target)
  const optionsSig = `options${target.requiredOptions ? '' : '?'}: ${target.optionsType}`
  const tail = tailOf(config, 'infinite')
  const requestArgs = `getRequestArgs: (options: ${target.optionsType}, pageParam: unknown) => ${target.optionsType}`
  // `TPageParam` comes first so the `TData` default can name it: `data.pageParams` is then typed
  // by `initialPageParam` rather than `unknown`. A direct call still infers it from `pagination`.
  const generics = `<TPageParam = unknown, TData = InfiniteData<${target.dataT}, TPageParam>, TError = ${target.errorT}>`
  const pageBody = (options: string) =>
    `const page=pagination.getRequestArgs(${options},pageParam);${target.queryBody(reads, 'page', true)}`
  if (config.isVueQuery) {
    const factorySig = [...base.paramSig(target), `pagination: { ${requestArgs} }`, optionsSig]
    const factory = `export function ${names.infiniteOptions}<TPageParam = unknown>(${factorySig.join(', ')}){return{queryKey:${vueKey(target, keyCall(names.infiniteKey, target, base, 'options'))},queryFn:async({pageParam,signal}:QueryFunctionContext<${keyType},TPageParam>)=>{${pageBody('options')}}}}`
    // The page-param functions have no other way in, so the `query` slot is required here.
    const slot = slotType(
      config,
      `${config.infiniteOptionsType}<${target.dataT}, TError, TData, ${keyType}, TPageParam>`,
      QUERY_OMIT_KEYS,
    )
    const sig = [
      ...base.paramSig(target),
      `pagination: { ${requestArgs} }`,
      `options: { query: ${slot}; ${optionsSig} }`,
    ].join(', ')
    const hook = `export function ${names.infinite}${generics}(${sig}${tail.sig}){const{query:queryOptions,options:clientOptions}=options;return ${config.infiniteQueryFn}({...queryOptions,queryKey:${vueKey(target, keyCall(names.infiniteKey, target, base, 'clientOptions'))},queryFn:async({pageParam,signal}:QueryFunctionContext<${keyType},TPageParam>)=>{${pageBody('clientOptions')}}}${tail.arg})}`
    return [keyCode, factory, hook]
  }
  const pagination = `pagination: { initialPageParam: TPageParam; getNextPageParam: (lastPage: ${target.dataT}, allPages: ${target.dataT}[], lastPageParam: TPageParam, allPageParams: TPageParam[]) => TPageParam | undefined | null; ${requestArgs} }`
  const factorySig = [...base.paramSig(target), pagination, optionsSig].join(', ')
  const factory = `export function ${names.infiniteOptions}${generics}(${factorySig}){return infiniteQueryOptions<${target.dataT},TError,TData,${keyType},TPageParam>({queryKey:${keyCall(names.infiniteKey, target, base, 'options')},queryFn:async({pageParam,signal}:QueryFunctionContext<${keyType},TPageParam>)=>{${pageBody('options')}},initialPageParam:pagination.initialPageParam,getNextPageParam:pagination.getNextPageParam})}`
  const factoryCall = `${names.infiniteOptions}<TPageParam,TData,TError>(${[...hooks.paramPass(target), 'pagination', 'clientOptions'].join(', ')})`
  const hookOf = (hookName: string, queryFn: string, optionsType: string) => {
    const slot = slotType(
      config,
      `${optionsType}<${target.dataT}, TError, TData, ${keyType}, TPageParam>`,
      INFINITE_OMIT_KEYS,
    )
    const options = hookOptions(config, target, 'query', slot)
    const sig = [...hooks.paramSig(target), pagination, options.sig].join(', ')
    if (config.useThunk) {
      return `export function ${hookName}${generics}(${sig}${tail.sig}){return ${queryFn}(()=>{const{query,options:clientOptions}=${options.read};return{...${factoryCall},...query}}${tail.arg})}`
    }
    return `export function ${hookName}${generics}(${sig}${tail.sig}){const{query:queryOptions,options:clientOptions}=${options.read};return ${queryFn}({...${factoryCall},...queryOptions}${tail.arg})}`
  }
  const parts = [
    keyCode,
    factory,
    hookOf(names.infinite, config.infiniteQueryFn, config.infiniteOptionsType ?? ''),
  ]
  if (config.suspenseInfiniteQueryFn && config.suspenseInfiniteOptionsType) {
    parts.push(
      hookOf(
        names.suspenseInfinite,
        config.suspenseInfiniteQueryFn,
        config.suspenseInfiniteOptionsType,
      ),
    )
  }
  return parts
}

/** The variables a mutation takes: the body, when the method carries one, beside the request options. */
function variablesType(target: Target) {
  const options = `options${target.requiredOptions ? '' : '?'}: ${target.optionsType}`
  return target.bodyType
    ? `{ body${target.bodyRequired ? '' : '?'}: ${target.bodyType}; ${options} }`
    : `{ ${options} }`
}

/**
 * A mutation: key getter, `mutationOptions` factory and hook.
 *
 * The variables are `{ body, options }` for a method that carries a body and `{ options }` for the
 * rest, so the request is spelled out at the call to `mutate`. The hook spreads the caller's
 * options first and the factory after it, so the operation contract wins — `Omit` only rejects a
 * fresh object literal — and then restores the caller's `mutationKey`.
 */
function mutationCode(
  config: QueryHookConfig,
  method: string,
  pathStr: string,
  target: Target,
  prefix: string,
  fullPath: string,
  suffix: string,
) {
  const base = baseSpelling(config)
  const hooks = hookSpelling(config)
  const name = `${capitalize(methodPath(method, pathStr))}${suffix}`
  const hookName = `${config.hookPrefix}${name}`
  const keyName = `get${name}MutationKey`
  const factoryName = `get${name}MutationOptions`
  const keyCode = `export function ${keyName}(){return['${prefix}', '${fullPath}', '${method.toUpperCase()}']as const}`
  const variables = variablesType(target)
  const destructure = target.bodyType ? '{body,options}' : '{options}'
  const bodyExpr = target.bodyType ? 'body' : 'undefined'
  const generics = `<TError = ${target.errorT}, TOnMutateResult = unknown>`
  const factory = `export function ${factoryName}${generics}(${base.paramSig(target).join(', ')}){return mutationOptions<${target.dataT},TError,${variables},TOnMutateResult>({mutationKey:${keyName}(),mutationFn:async(${destructure})=>{${target.mutationBody(base.paramRead(target), bodyExpr, 'options')}}})}`
  const factoryCall = `${factoryName}<TError,TOnMutateResult>(${hooks.paramPass(target).join(', ')})`
  const slot = slotType(
    config,
    `${config.mutationOptionsType}<${target.dataT}, TError, ${variables}, TOnMutateResult>`,
    MUTATION_OMIT_KEYS,
    VUE_MUTATION_MEMBER,
  )
  const options = hookOptions(config, target, 'mutation', slot, false)
  const tail = tailOf(config, 'mutation')
  const sig = [...hooks.paramSig(target), options.sig].join(', ')
  const merge = `{...mutation,...mutationDefaults,mutationKey:mutation?.mutationKey??mutationDefaults.mutationKey}`
  if (config.useThunk) {
    return [
      keyCode,
      factory,
      `export function ${hookName}${generics}(${sig}${tail.sig}){return ${config.mutationFn}(()=>{const{mutation}=${options.read};const mutationDefaults=${factoryCall};return ${merge}}${tail.arg})}`,
    ]
  }
  return [
    keyCode,
    factory,
    `export function ${hookName}${generics}(${sig}${tail.sig}){const{mutation}=${options.read};const mutationDefaults=${factoryCall};return ${config.mutationFn}(${merge}${tail.arg})}`,
  ]
}

/**
 * SWR: `useSWR` and `useSWRImmutable` hooks for a GET, and `useSWRInfinite` for a paginated one.
 * A hook takes `{ swr, options }`: `swr` is the SWR configuration plus `swrKey`, which replaces
 * the generated key, and `enabled`, which turns the key into `null` — how SWR is told not to
 * fetch. The hook answers with the key it used beside SWR's own result.
 */
function swrQueryCode(
  config: QueryHookConfig,
  names: Names,
  target: Target,
  prefix: string,
  fullPath: string,
  paginated: boolean,
) {
  const keyCode = keyGetterCode(names.key, target, PLAIN, prefix, fullPath)
  const params = PLAIN.paramSig(target)
  const reads = PLAIN.paramRead(target)
  const mark = target.requiredOptions ? '' : '?'
  const swrOptions = `SWRConfiguration<${target.dataT}, TError> & { swrKey?: Key; enabled?: boolean }`
  const sig = [
    ...params,
    `options${mark}: { swr?: ${swrOptions}; options${mark}: ${target.optionsType} }`,
  ]
  const read = mark === '' ? 'options' : 'options??{}'
  const hookOf = (hookName: string, swrFn: string) =>
    `export function ${hookName}<TError = ${target.errorT}>(${sig.join(', ')}){const{swr:swrOptions,options:clientOptions}=${read};const{swrKey:customKey,enabled,...restSwrOptions}=swrOptions??{};const swrKey=enabled!==false?(customKey===undefined?${keyCall(names.key, target, PLAIN, 'clientOptions')}:customKey):null;return{swrKey,...${swrFn}<${target.dataT},TError>(swrKey,async()=>{${target.queryBody(reads, 'clientOptions', false)}},restSwrOptions)}}`
  const parts = [keyCode, hookOf(names.hook, config.queryFn)]
  if (config.immutableQueryFn) parts.push(hookOf(names.immutable, config.immutableQueryFn))
  if (!paginated) return parts
  const infiniteKeyCode = keyGetterCode(
    names.infiniteKey,
    target,
    PLAIN,
    prefix,
    fullPath,
    'infinite',
  )
  const loaderKey = `readonly [...ReturnType<typeof ${names.infiniteKey}>, number]`
  const infiniteSwr = `SWRInfiniteConfiguration<${target.dataT}, TError> & { swrKey?: (index: number, previousPageData: ${target.dataT} | null) => ${loaderKey} | null; enabled?: boolean }`
  const infiniteSig = [
    ...params,
    `options: { swr?: ${infiniteSwr}; options${mark}: ${target.optionsType}; pagination: { getRequestArgs: (options: ${target.optionsType}, index: number) => ${target.optionsType} } }`,
  ]
  // The page index comes after the prefix, the path, 'infinite', the params and the key args.
  const leading = 3 + target.params.length + (target.hasKeyArgs ? 1 : 0)
  const infinite = `export function ${names.infinite}<TError = ${target.errorT}>(${infiniteSig.join(', ')}){const{swr:swrOptions,options:clientOptions,pagination}=options;const{swrKey:customKeyLoader,enabled,...restSwrOptions}=swrOptions??{};const keyLoader=enabled!==false?(customKeyLoader??((index:number)=>[...${keyCall(names.infiniteKey, target, PLAIN, 'clientOptions')},index]as const)):()=>null;return useSWRInfinite(keyLoader,async([${','.repeat(leading)}index]:${loaderKey})=>{const page=pagination.getRequestArgs(clientOptions,index);${target.queryBody(reads, 'page', false)}},restSwrOptions)}`
  parts.push(infiniteKeyCode, infinite)
  return parts
}

/** SWR: a `useSWRMutation` hook, taking `{ mutation }` with `swrKey` replacing the generated key. */
function swrMutationCode(
  config: QueryHookConfig,
  method: string,
  pathStr: string,
  target: Target,
  prefix: string,
  fullPath: string,
  suffix: string,
) {
  const name = `${capitalize(methodPath(method, pathStr))}${suffix}`
  const hookName = `${config.hookPrefix}${name}`
  const keyName = `get${name}Key`
  const keyCode = `export function ${keyName}(){return['${prefix}', '${fullPath}', '${method.toUpperCase()}']as const}`
  const variables = variablesType(target)
  const mutationOptions = `SWRMutationConfiguration<${target.dataT}, TError, Key, ${variables}> & { swrKey?: Key; throwOnError?: boolean }`
  const sig = [...PLAIN.paramSig(target), `options?: { mutation?: ${mutationOptions} }`]
  const bodyExpr = target.bodyType ? 'arg.body' : 'undefined'
  const hook = `export function ${hookName}<TError = ${target.errorT}>(${sig.join(', ')}){const{mutation:mutationOptions}=options??{};const{swrKey:customKey,...restMutationOptions}=mutationOptions??{};const swrKey=customKey??${keyName}();return{swrKey,...useSWRMutation<${target.dataT},TError,Key,${variables}>(swrKey,async(_key:Key,{arg}:{arg:${variables}})=>{${target.mutationBody(PLAIN.paramRead(target), bodyExpr, 'arg.options')}},restMutationOptions)}}`
  return [keyCode, hook]
}

/**
 * Every hook and helper of one operation, in the order they are written, named with the suffix
 * that keeps the names unique in the file.
 */
function operationCode(
  config: QueryHookConfig,
  pathStr: string,
  fullPath: string,
  method: (typeof HTTP_METHODS)[number],
  operation: Operation,
  client: string,
  suffix: string,
  components: OpenAPI['components'],
) {
  const target = edenTarget(fullPath, method, operation, client, components)
  const prefix = resourcePrefix(fullPath)
  const isQuery = method === 'get' || method === 'head'
  const paginated = isQuery && operation['x-pagination'] === true
  const names = queryNames(config, method, pathStr, suffix)
  const code = config.isSWR
    ? isQuery
      ? swrQueryCode(config, names, target, prefix, fullPath, paginated)
      : swrMutationCode(config, method, pathStr, target, prefix, fullPath, suffix)
    : isQuery
      ? [
          ...queryCode(config, names, target, prefix, fullPath),
          ...(paginated ? infiniteCode(config, names, target, prefix, fullPath) : []),
        ]
      : mutationCode(config, method, pathStr, target, prefix, fullPath, suffix)
  return code.join('\n\n')
}

// The functions a piece of generated code declares, read off it as its imports are.
function declaredNames(code: string) {
  return [...code.matchAll(/\bexport function ([\w$]+)/gu)].flatMap(([, name]) =>
    name === undefined ? [] : [name],
  )
}

// The names a hooks file imports that one of its own could spell: the library's hooks (a GET on
// `/query` is `useQuery`) and the client.
function importedNames(config: QueryHookConfig, client: string) {
  return filterDefined([
    config.queryFn,
    config.suspenseQueryFn,
    config.infiniteQueryFn,
    config.suspenseInfiniteQueryFn,
    config.immutableQueryFn,
    config.mutationFn,
    client,
  ])
}

// A declaration written with the first suffix from `n` on that leaves every name it declares free.
function suffixedCode(
  write: (suffix: string) => string,
  n: number,
  blocked: ReadonlySet<string>,
): { readonly code: string; readonly n: number } {
  const code = write(String(n))
  return declaredNames(code).some((name) => blocked.has(name))
    ? suffixedCode(write, n + 1, blocked)
    : { code, n }
}

/**
 * Every declaration of a hooks file, written so that no two declare one name. A name is spelled from
 * the words of a path, so two operations can spell the same: paths that differ only in punctuation
 * (`/groups/{id}/epics` and `/groups/{id}/-/epics`, `/service-types` and `/service_types`), a GET
 * whose path starts with a method beside that method (`/post/users`, a POST on `/users`), or a
 * path that spells an import (`/query`). The first to spell a name keeps it; a later one is written
 * with the first suffix (`useGroupsIdEpics2`, `getGroupsIdEpics2QueryKey`) that leaves every name it
 * declares free, of the names the others spell plainly too, so one that already is the suffixed
 * name of another (`/users2`) keeps it, the way a schema key does.
 */
function uniqueCodes(
  writers: readonly ((suffix: string) => string)[],
  imported: readonly string[],
): readonly string[] {
  const plain = writers.map((write) => ({ write, code: write('') }))
  const reserved = new Set(plain.flatMap(({ code }) => declaredNames(code)))
  const used = new Set(imported)
  // The last suffix a plain name was written with: the ones below it were taken then and still are,
  // so a run of declarations that spell one name does not try them all again.
  const last = new Map<string, number>()
  return plain.map(({ write, code }) => {
    const names = declaredNames(code)
    const first = names[0] ?? ''
    const unique = names.some((name) => used.has(name))
      ? suffixedCode(write, (last.get(first) ?? 1) + 1, new Set([...used, ...reserved]))
      : { code, n: 0 }
    if (unique.n > 0) last.set(first, unique.n)
    for (const name of declaredNames(unique.code)) used.add(name)
    return unique.code
  })
}

/**
 * The imports of a hooks file, read off the code it holds: a value and a type import from the
 * library, Vue's helpers when a ref is read, and the client. A name is imported only when the file
 * uses it, so a document with no mutation imports nothing a mutation would.
 */
function headerCode(config: QueryHookConfig, client: string, importPath: string, body: string) {
  // A value is used where it is called or given type arguments; the hooks' local variables
  // (`queryOptions`, `mutationOptions`) are not that.
  const calls = (name: string) => new RegExp(`\\b${name}\\s*[<(]`, 'u').test(body)
  const names = (name: string) => new RegExp(`\\b${name}\\b`, 'u').test(body)
  const lines: string[] = []
  if (config.isSWR) {
    if (calls('useSWR')) lines.push("import useSWR from 'swr'")
    if (calls('useSWRImmutable')) lines.push("import useSWRImmutable from 'swr/immutable'")
    const swrTypes = ['Key', 'SWRConfiguration'].filter(names)
    if (swrTypes.length > 0) lines.push(`import type { ${swrTypes.join(', ')} } from 'swr'`)
    if (calls('useSWRInfinite')) {
      lines.push(
        "import useSWRInfinite from 'swr/infinite'",
        "import type { SWRInfiniteConfiguration } from 'swr/infinite'",
      )
    }
    if (calls('useSWRMutation')) {
      lines.push(
        "import useSWRMutation from 'swr/mutation'",
        "import type { SWRMutationConfiguration } from 'swr/mutation'",
      )
    }
  } else {
    const values = [
      ...new Set(
        filterDefined([
          config.queryFn,
          config.suspenseQueryFn,
          config.infiniteQueryFn,
          config.suspenseInfiniteQueryFn,
          config.mutationFn,
          'queryOptions',
          'infiniteQueryOptions',
          'mutationOptions',
        ]),
      ),
    ].filter(calls)
    const types = [
      ...new Set(
        filterDefined([
          config.queryOptionsType,
          'QueryFunctionContext',
          config.suspenseQueryOptionsType,
          config.infiniteOptionsType,
          config.suspenseInfiniteOptionsType,
          'InfiniteData',
          config.mutationOptionsType,
          ...(config.hookTail?.imports ?? []),
        ]),
      ),
    ].filter(names)
    if (values.length > 0) {
      lines.push(`import { ${values.join(', ')} } from '${config.packageName}'`)
    }
    if (types.length > 0) {
      lines.push(`import type { ${types.join(', ')} } from '${config.packageName}'`)
    }
    const vue = ['computed', 'toValue'].filter(calls)
    if (vue.length > 0) lines.push(`import { ${vue.join(', ')} } from 'vue'`)
    if (names('MaybeRefOrGetter')) lines.push("import type { MaybeRefOrGetter } from 'vue'")
  }
  lines.push(`import { ${client} } from '${importPath}'`)
  return `${lines.join('\n')}\n\n`
}

/**
 * Generates one library's hooks: every request goes through the Eden treaty client, typed by it.
 * A path key Elysia cannot route ({@link elysiaRouted}) is not in the app, so the client cannot
 * reach it either, and it has no hook; nor has a key whose parameters treaty cannot fill
 * ({@link isTreatyPath}), such as `/v{version}/items`.
 */
export function makeQueryHooks(
  openAPI: OpenAPI,
  output: string,
  importPath: string,
  config: QueryHookConfig,
  client: string,
  basePath?: string,
) {
  return Effect.gen(function* () {
    const prefix = basePath && basePath !== '/' ? basePath : ''
    const isRouted = elysiaRouted(openAPI)
    const reachable = treatyReachable(openAPI, prefix)
    const operations = Object.entries(openAPI.paths ?? {}).flatMap(([pathStr, pathItem]) =>
      pathItem && isRouted(pathStr) && isTreatyPath(pathStr) && reachable(pathStr)
        ? HTTP_METHODS.flatMap((method) => {
            const rawOperation = pathItem[method]
            if (!rawOperation) return []
            // `$ref` parameters are resolved so `in` / `required` can be read: a `{ $ref }` param
            // otherwise reads as no required query and the hook types options as optional.
            const operation = resolveOperation(rawOperation, openAPI.components)
            return [
              (suffix: string) =>
                operationCode(
                  config,
                  pathStr,
                  `${prefix}${pathStr}`,
                  method,
                  operation,
                  client,
                  suffix,
                  openAPI.components,
                ),
            ]
          })
        : [],
    )
    if (operations.length === 0) return 'No operations found'
    const declarations = uniqueCodes(
      [...makePrefixKeyCodes(openAPI, prefix), ...operations],
      importedNames(config, client),
    )
    const body = `${declarations.join('\n\n')}\n`
    const header = headerCode(config, client, importPath, body)
    yield* emit(`${header}${body}`, path.dirname(output), output)
    return `Generated ${config.label} code written to ${output}`
  })
}
