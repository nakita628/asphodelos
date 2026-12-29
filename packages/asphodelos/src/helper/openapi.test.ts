import { describe, expect, it, spyOn } from 'bun:test'

import type { OpenAPI, Operation } from '../openapi/index.js'
import {
  elysiaRouted,
  expandStatusRanges,
  HTTP_METHODS,
  inheritPathItemParameters,
  makeOperationId,
  makeRoute,
  operationsByResource,
  resolveOperationId,
  resourceName,
  treatyReachable,
  withoutExtensionKeys,
} from './openapi.js'
import { routedPaths } from './path-params.js'

describe('resolveOperationId', () => {
  it('uses a non-empty string operationId verbatim', () => {
    expect(resolveOperationId({ operationId: 'getThing' }, 'get', '/things')).toBe('getThing')
  })

  it('synthesizes an id when operationId is absent', () => {
    expect(resolveOperationId({}, 'get', '/things')).toBe('getThings')
  })

  it('synthesizes an id when a YAML keyword parsed operationId to a non-string', () => {
    expect(resolveOperationId({ operationId: true }, 'get', '/things')).toBe('getThings')
    expect(resolveOperationId({ operationId: 0 }, 'post', '/things')).toBe('postThings')
  })

  it('synthesizes an id when operationId is an empty string', () => {
    expect(resolveOperationId({ operationId: '' }, 'get', '/things')).toBe('getThings')
  })
})

describe('makeOperationId', () => {
  it('joins method + camelCased path segments', () => {
    expect(makeOperationId('get', '/pet/findByStatus')).toBe('getPetFindByStatus')
  })

  it('encodes path parameters as `By-<name>`', () => {
    expect(makeOperationId('get', '/pet/{petId}')).toBe('getPetByPetId')
  })

  it('handles multiple path parameters', () => {
    expect(makeOperationId('get', '/store/{storeId}/order/{orderId}')).toBe(
      'getStoreByStoreIdOrderByOrderId',
    )
  })

  it('handles a root path with no segments → bare method', () => {
    expect(makeOperationId('get', '/')).toBe('get')
  })

  it('handles consecutive slashes by skipping empty segments', () => {
    expect(makeOperationId('get', '/pet//findByStatus')).toBe('getPetFindByStatus')
  })

  it('preserves method case (lowercase by convention but pass-through)', () => {
    expect(makeOperationId('post', '/pet')).toBe('postPet')
    expect(makeOperationId('delete', '/pet/{petId}')).toBe('deletePetByPetId')
  })

  it('camel-cases hyphenated segments', () => {
    expect(makeOperationId('get', '/api-v1/health-check')).toBe('getApiV1HealthCheck')
  })

  it('idempotent on already-camelCased segments', () => {
    expect(makeOperationId('get', '/findPetsByStatus')).toBe('getFindPetsByStatus')
  })
})

describe('resourceName', () => {
  it('uses the first meaningful segment for a flat collection', () => {
    expect(resourceName('/users')).toBe('users')
  })

  it('keeps the parent resource for an item path', () => {
    expect(resourceName('/users/{id}')).toBe('users')
  })

  it('groups nested sub-resources under the parent', () => {
    expect(resourceName('/users/{id}/orders')).toBe('users')
  })

  it('uses the OpenAPI path verbatim, including api and version prefixes', () => {
    expect(resourceName('/api/v1/users')).toBe('api')
    expect(resourceName('/v1/orders')).toBe('v1')
  })

  it('camelCases multi-word segments via tagName', () => {
    expect(resourceName('/user-profiles')).toBe('userProfiles')
    expect(resourceName('/user_sessions/{id}')).toBe('userSessions')
  })

  it('does not normalize singular vs plural', () => {
    expect(resourceName('/user')).toBe('user')
    expect(resourceName('/users')).toBe('users')
  })

  it('falls back to root for empty or parameter-only paths', () => {
    expect(resourceName('/')).toBe('root')
    expect(resourceName('')).toBe('root')
    expect(resourceName('/{id}')).toBe('root')
  })

  it('handles action-style endpoints as their own resources', () => {
    expect(resourceName('/login')).toBe('login')
    expect(resourceName('/healthz')).toBe('healthz')
  })
})

describe('operationsByResource', () => {
  it('groups tagless operations by REST resource derived from path', () => {
    const api = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/users': { get: { responses: { '200': { description: 'ok' } } } },
        '/users/{id}': { get: { responses: { '200': { description: 'ok' } } } },
        '/orders': { get: { responses: { '200': { description: 'ok' } } } },
      },
    } as OpenAPI
    const result = operationsByResource(api)
    expect([...result.keys()]).toStrictEqual(['users', 'orders'])
    expect(result.get('users')?.length).toBe(2)
    expect(result.get('orders')?.length).toBe(1)
  })

  it('warns about an ignored header definition once, with the first operation that declares it', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    const headers = (...names: readonly string[]) =>
      names.map((name) => ({ name, in: 'header' as const, required: true }))
    const responses = { '204': { description: 'ok' } }
    try {
      operationsByResource({
        openapi: '3.1.0',
        info: { title: 'T', version: '0' },
        paths: {
          '/a': { get: { parameters: headers('Authorization', 'X-Region'), responses } },
          '/b': { post: { parameters: headers('authorization', 'Accept'), responses } },
        },
      })
      expect(warn.mock.calls.map(([message]: readonly unknown[]) => message)).toStrictEqual([
        "[asphodelos] the 'Authorization' header parameter (first on GET /a) is ignored, as OpenAPI specifies: it is neither validated nor typed. Read the header from request.headers",
        "[asphodelos] the 'Accept' header parameter (first on POST /b) is ignored, as OpenAPI specifies: it is neither validated nor typed. Read the header from request.headers",
      ])
    } finally {
      warn.mockRestore()
    }
  })

  it('leaves out a path key with a query string after a path parameter', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const result = operationsByResource({
        openapi: '3.1.0',
        info: { title: 'T', version: '0' },
        paths: {
          '/jobs/{id}': {
            get: { operationId: 'getJob', responses: { '204': { description: 'ok' } } },
          },
          '/jobs/{id}?beta=true': {
            get: { operationId: 'getJobBeta', responses: { '204': { description: 'ok' } } },
          },
          '/jobs/{id}/cancel': {
            post: { operationId: 'cancelJob', responses: { '204': { description: 'ok' } } },
          },
        },
      })
      expect(result.get('jobs')?.map(({ route }) => route.path)).toStrictEqual([
        '/jobs/{id}',
        '/jobs/{id}/cancel',
      ])
    } finally {
      warn.mockRestore()
    }
  })

  // Twilio's shape: Elysia reads `/:Sid.json` as the parameter `Sid.json`, which rejects every
  // request and, beside `/:AccountSid/Calls.json`, keeps the app from starting.
  it('leaves out a path key with static text after a path parameter in its segment', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const result = operationsByResource({
        openapi: '3.1.0',
        info: { title: 'T', version: '0' },
        paths: {
          '/Accounts/{Sid}.json': {
            get: { operationId: 'fetchAccount', responses: { '200': { description: 'ok' } } },
          },
          '/Accounts/{AccountSid}/Calls.json': {
            get: { operationId: 'listCalls', responses: { '200': { description: 'ok' } } },
          },
          '/v{version}/items': {
            get: { operationId: 'listItems', responses: { '200': { description: 'ok' } } },
          },
        },
      })
      expect([...result.values()].flat().map(({ route }) => route.path)).toStrictEqual([
        '/Accounts/{AccountSid}/Calls.json',
        '/v{version}/items',
      ])
    } finally {
      warn.mockRestore()
    }
  })

  // Elysia cannot route `:user id`, which a URL escapes, so the name has to be that of the other path.
  it('names a place by a path that is left out for a colon too', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    const get = { get: { responses: { '204': { description: 'ok' } } } }
    const paths = { '/crews/{user id}': get, '/crews/{userId}/documents:{method}': get }
    const api = { openapi: '3.1.0', info: { title: 'T', version: '0' }, paths }
    try {
      const routed = [...operationsByResource(api).values()].flat().map(({ route }) => route.path)
      expect(routed).toStrictEqual(['/crews/{userId}'])
      expect(routedPaths(paths, elysiaRouted(api)).map(({ path }) => path)).toStrictEqual(routed)
    } finally {
      warn.mockRestore()
    }
  })

  it('keeps canonicalizing the parameter names beside a left-out path key', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    const response = { responses: { '204': { description: 'ok' } } }
    try {
      const result = operationsByResource({
        openapi: '3.1.0',
        info: { title: 'T', version: '0' },
        paths: {
          '/jobs/{id}': { get: response },
          '/jobs/{id}?expand={field}': { get: response },
          '/jobs/{job_id}/cancel': { post: response },
        },
      })
      expect(result.get('jobs')?.map(({ route }) => route.path)).toStrictEqual([
        '/jobs/{job_id}',
        '/jobs/{job_id}/cancel',
      ])
    } finally {
      warn.mockRestore()
    }
  })

  it('keeps nested sub-resources under the parent (URL hierarchy root)', () => {
    const api = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/users/{id}/orders': { get: { responses: { '200': { description: 'ok' } } } },
        '/users/{id}/posts': { get: { responses: { '200': { description: 'ok' } } } },
      },
    } as OpenAPI
    const result = operationsByResource(api)
    expect([...result.keys()]).toStrictEqual(['users'])
    expect(result.get('users')?.length).toBe(2)
  })

  it('uses the OpenAPI path verbatim, including api and version prefixes', () => {
    const api = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/api/v1/users': { get: { responses: { '200': { description: 'ok' } } } },
        '/api/v2/users/{id}': { get: { responses: { '200': { description: 'ok' } } } },
        '/v1/orders': { post: { responses: { '201': { description: 'created' } } } },
      },
    } as OpenAPI
    const result = operationsByResource(api)
    expect([...result.keys()].toSorted()).toStrictEqual(['api', 'v1'])
    expect(result.get('api')?.length).toBe(2)
    expect(result.get('v1')?.length).toBe(1)
  })

  it('preserves OpenAPI tags on routes without using them for grouping', () => {
    const api = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/users': {
          get: { tags: ['Auth', 'Public'], responses: { '200': { description: 'ok' } } },
        },
        '/orders': { get: { tags: ['Auth'], responses: { '200': { description: 'ok' } } } },
      },
    } as OpenAPI
    const result = operationsByResource(api)
    expect([...result.keys()].toSorted()).toStrictEqual(['orders', 'users'])
    expect(result.get('users')?.[0]?.route.tags).toStrictEqual(['Auth', 'Public'])
    expect(result.get('orders')?.[0]?.route.tags).toStrictEqual(['Auth'])
  })

  it('emits empty tags array when the operation declares none', () => {
    const api = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/users': { get: { responses: { '200': { description: 'ok' } } } },
      },
    } as OpenAPI
    const result = operationsByResource(api)
    expect(result.get('users')?.[0]?.route.tags).toStrictEqual([])
  })

  it('falls back to root for parameter-only paths', () => {
    const api = {
      openapi: '3.1.0',
      info: { title: 'T', version: '0' },
      paths: {
        '/{id}': { get: { responses: { '200': { description: 'ok' } } } },
      },
    } as OpenAPI
    const result = operationsByResource(api)
    expect([...result.keys()]).toStrictEqual(['root'])
  })
})

// Treaty types a key named `subscribe` as its WebSocket, and a key spelled like a method the path
// above answers as that method: a route at or under such a segment has no chain of properties to
// it. The keys are this file's own, as each is warned about once per process.
describe('treatyReachable', () => {
  const ok = { responses: { '200': { description: 'OK' } } } as const
  const reachableIn = (paths: OpenAPI['paths'], basePath = '', extra: Partial<OpenAPI> = {}) => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const reachable = treatyReachable(
        { openapi: '3.1.0', info: { title: 'Treaty', version: '1' }, paths, ...extra },
        basePath,
      )
      const keys = Object.keys(paths ?? {})
      return {
        left: keys.filter((key) => !reachable(key)),
        again: keys.filter((key) => !reachable(key)),
        warnings: warn.mock.calls.map(([message]) => message),
      }
    } finally {
      warn.mockRestore()
    }
  }

  it("leaves out a key with a 'subscribe' segment, wherever it is, warning once per key", () => {
    const { left, again, warnings } = reachableIn({
      '/treaty-ws/{account}/subscribe': { post: ok },
      '/treaty-ws/subscribe/{id}/items': { get: ok },
      '/treaty-ws/subscriber': { get: ok },
      '/treaty-ws/{subscribe}': { get: ok },
      '/treaty-ws/Subscribe': { get: ok },
    })
    expect(left).toStrictEqual([
      '/treaty-ws/{account}/subscribe',
      '/treaty-ws/subscribe/{id}/items',
    ])
    expect(again).toStrictEqual(left)
    expect(warnings).toStrictEqual([
      "[asphodelos] path '/treaty-ws/{account}/subscribe' has a segment named 'subscribe', which Eden treaty reads as its WebSocket; it is left out of the Eden wrappers and the hooks",
      "[asphodelos] path '/treaty-ws/subscribe/{id}/items' has a segment named 'subscribe', which Eden treaty reads as its WebSocket; it is left out of the Eden wrappers and the hooks",
    ])
  })

  it('leaves out a key at or under a segment spelled like a method its parent answers', () => {
    const { left, warnings } = reachableIn({
      '/treaty-things/{id}': { post: ok, get: ok },
      '/treaty-things/{thing}/post': { post: ok },
      '/treaty-things/{id}/post/comments': { get: ok },
      '/treaty-things/{id}/get/{uuid}': { get: ok },
      '/treaty-things/{id}/delete': { post: ok },
      '/treaty-things/{id}/Post': { post: ok },
      '/treaty-things/{post}/items': { get: ok },
      '/treaty-trailing/': { patch: ok },
      '/treaty-trailing/patch': { get: ok },
    })
    expect(left).toStrictEqual([
      '/treaty-things/{thing}/post',
      '/treaty-things/{id}/post/comments',
      '/treaty-things/{id}/get/{uuid}',
      '/treaty-trailing/patch',
    ])
    expect(warnings).toContain(
      "[asphodelos] path '/treaty-things/{thing}/post' has a segment named 'post' under a path that answers POST, which Eden treaty reads as that method; it is left out of the Eden wrappers and the hooks",
    )
  })

  it("reads the root, the app's prefix, a path item's $ref and the webhooks as the app routes them", () => {
    const atRoot = reachableIn({ '/': { get: ok }, '/get': { get: ok }, '/head': { get: ok } })
    expect(atRoot.left).toStrictEqual(['/get'])
    const prefixed = reachableIn(
      { '/': { options: ok }, '/options/all': { get: ok } },
      '/treaty-api',
    )
    expect(prefixed.left).toStrictEqual(['/options/all'])
    const referenced = reachableIn(
      {
        '/treaty-ref': { $ref: '#/components/pathItems/Put' },
        '/treaty-ref/put': { get: ok },
        '/treaty-hooks/newPet/post': { get: ok },
      },
      '',
      {
        components: { pathItems: { Put: { put: ok } } },
        webhooks: { newPet: { post: ok } },
      },
    )
    expect(referenced.left).toStrictEqual(['/treaty-ref/put'])
    const webhook = reachableIn({ '/webhooks/treatyPet/post': { get: ok } }, '', {
      webhooks: { treatyPet: { post: ok } },
    })
    expect(webhook.left).toStrictEqual(['/webhooks/treatyPet/post'])
  })

  // A key the app leaves out registers no route, so it shadows nothing.
  it('reads a key the app does not route as answering nothing', () => {
    const { left } = reachableIn({
      '/treaty-skip/{id}?beta=true': { post: ok },
      '/treaty-skip/{id}/post': { get: ok },
    })
    expect(left).toStrictEqual([])
  })
})

describe('makeRoute', () => {
  it('preserves the method literal for every HTTP_METHODS entry', () => {
    const minimal: Operation = { responses: {} }
    for (const method of HTTP_METHODS) {
      expect(makeRoute(method, '/x', minimal).route.method).toBe(method)
    }
  })

  // The app looks a model up by its name, among the components first.
  it('names no inline schema as a component', () => {
    const operation: Operation = {
      operationId: 'create',
      requestBody: {
        required: false,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/createBody' } } },
      },
      responses: {},
    }
    const { route, inlineSchemas } = makeRoute('post', '/things', operation, {
      schemas: { createBody: { type: 'object', properties: {} } },
    })
    expect(route.bodyRef).toBe('createBodyModel')
    expect(inlineSchemas.map(({ name }) => name)).toStrictEqual(['createBodyModel'])
  })

  it('synthesizes inline schema names as <operationId><Kind>', () => {
    const operation: Operation = {
      operationId: 'getThing',
      parameters: [
        { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
        { name: 'q', in: 'query', schema: { type: 'string' } },
        { name: 'X-Token', in: 'header', schema: { type: 'string' } },
        { name: 'sid', in: 'cookie', schema: { type: 'string' } },
      ],
      requestBody: {
        content: { 'application/json': { schema: { type: 'object' } } },
      },
      responses: {
        '200': {
          description: 'ok',
          content: { 'application/json': { schema: { type: 'object' } } },
        },
      },
    }
    const { route, inlineSchemas } = makeRoute('post', '/things', operation)
    expect(route.paramsRef).toBe('getThingParams')
    expect(route.queryRef).toBe('getThingQuery')
    expect(route.headersRef).toBe('getThingHeaders')
    expect(route.cookieRef).toBe('getThingCookie')
    expect(route.bodyRef).toBe('getThingBody')
    expect(inlineSchemas.map((s) => s.name)).toStrictEqual([
      'getThingParams',
      'getThingQuery',
      'getThingHeaders',
      'getThingCookie',
      'getThingBody',
      'getThingResponse200',
    ])
  })

  it('sanitizes a hyphenated operationId for synth identifiers while keeping route.operationId verbatim', () => {
    const operation: Operation = {
      operationId: 'get-current-users-profile',
      parameters: [{ name: 'q', in: 'query', schema: { type: 'string' } }],
      responses: {
        '401': {
          description: 'no',
          content: { 'application/json': { schema: { type: 'object' } } },
        },
      },
    }
    const { route, inlineSchemas } = makeRoute('get', '/me', operation)
    expect(route.operationId).toBe('get-current-users-profile')
    expect(route.queryRef).toBe('getCurrentUsersProfileQuery')
    expect(inlineSchemas.map((s) => s.name)).toStrictEqual([
      'getCurrentUsersProfileQuery',
      'getCurrentUsersProfileResponse401',
    ])
  })

  it('orders inlineSchemas as params → query → headers → cookie → body → responses', () => {
    const operation: Operation = {
      operationId: 'op',
      parameters: [
        { name: 'p', in: 'path', required: true, schema: { type: 'string' } },
        { name: 'q', in: 'query', schema: { type: 'string' } },
      ],
      requestBody: { content: { 'application/json': { schema: { type: 'object' } } } },
      responses: {
        '200': {
          description: 'ok',
          content: { 'application/json': { schema: { type: 'object' } } },
        },
      },
    }
    const { inlineSchemas } = makeRoute('post', '/op', operation)
    expect(inlineSchemas.map((s) => s.name)).toStrictEqual([
      'opParams',
      'opQuery',
      'opBody',
      'opResponse200',
    ])
  })

  it('produces ref / inline (synthesized to ref) / void schema kinds for responses', () => {
    const operation: Operation = {
      operationId: 'op',
      responses: {
        '200': {
          description: 'ok',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } },
        },
        '201': {
          description: 'Created',
          content: { 'application/json': { schema: { type: 'object' } } },
        },
        '204': { description: 'No Content' },
      },
    }
    const { route } = makeRoute('get', '/x', operation)
    expect(route.responses).toStrictEqual([
      { status: '200', schema: { kind: 'ref', name: 'Pet' } },
      { status: '201', schema: { kind: 'ref', name: 'opResponse201' } },
      { status: '204', schema: { kind: 'void' } },
    ])
  })

  it('prefers bodyRef from $ref over inline body synthesis', () => {
    const withRef: Operation = {
      operationId: 'op',
      requestBody: {
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } },
      },
      responses: {},
    }
    expect(makeRoute('post', '/x', withRef).route.bodyRef).toBe('Pet')

    const withInline: Operation = {
      operationId: 'op',
      requestBody: { content: { 'application/json': { schema: { type: 'object' } } } },
      responses: {},
    }
    expect(makeRoute('post', '/x', withInline).route.bodyRef).toBe('opBody')

    const withoutBody: Operation = { operationId: 'op', responses: {} }
    expect(makeRoute('post', '/x', withoutBody).route.bodyRef).toBeUndefined()
  })
})

// Paths, responses and callbacks may carry specification extensions beside their entries; an `x-`
// key there is not a path, a status or a callback expression, whatever it holds.
describe('withoutExtensionKeys', () => {
  const ok = { description: 'ok' }

  it('drops the extension keys of paths, whatever they hold', () => {
    const openAPI = {
      paths: {
        'x-null': null,
        'x-number': 1,
        'x-array': [],
        'x-object': { get: { responses: { default: ok } } },
        '/thing': { get: { responses: { default: ok } } },
        '/empty': null,
      },
    } as unknown as OpenAPI
    expect(withoutExtensionKeys(openAPI).paths).toStrictEqual({
      '/thing': { get: { responses: { default: ok } } },
      '/empty': null,
    })
  })

  it('drops the extension keys of every operation’s responses, the path item’s other fields kept', () => {
    const openAPI = {
      paths: {
        '/thing': {
          parameters: [{ name: 'q', in: 'query' }],
          'x-on-the-path-item': true,
          post: {
            'x-on-the-operation': true,
            responses: { '200': ok, 'x-null': null, 'x-object': { description: '' }, default: ok },
          },
          trace: { responses: { 'x-null': null, '200': ok } },
          additionalOperations: { COPY: { responses: { 'x-null': null, '201': ok } } },
        },
      },
    } as unknown as OpenAPI
    // The extensions of the path item and of the operation are theirs, not entries of a map.
    const read = {
      '/thing': {
        parameters: [{ name: 'q', in: 'query' }],
        'x-on-the-path-item': true,
        post: { 'x-on-the-operation': true, responses: { '200': ok, default: ok } },
        trace: { responses: { '200': ok } },
        additionalOperations: { COPY: { responses: { '201': ok } } },
      },
    } as unknown as OpenAPI['paths']
    expect(withoutExtensionKeys(openAPI).paths).toStrictEqual(read)
  })

  it('drops the extension keys of callbacks, in an operation and in components', () => {
    const callback = {
      'x-null': null,
      '{$request.body#/url}': { post: { responses: { 'x-null': null, '200': ok } } },
    }
    const read = { '{$request.body#/url}': { post: { responses: { '200': ok } } } }
    const openAPI = {
      paths: {
        '/subscribe': {
          post: {
            responses: { '201': ok },
            callbacks: { onEvent: callback, linked: { $ref: '#/components/callbacks/OnEvent' } },
          },
        },
      },
      components: { callbacks: { OnEvent: callback } },
    } as unknown as OpenAPI
    const result = withoutExtensionKeys(openAPI)
    expect(result.paths?.['/subscribe']?.post?.callbacks).toStrictEqual({
      onEvent: read,
      linked: { $ref: '#/components/callbacks/OnEvent' },
    })
    expect(result.components?.callbacks).toStrictEqual({ OnEvent: read })
  })

  it('reads the operations of webhooks and component path items, and keeps every key they are named by', () => {
    const item = { post: { responses: { 'x-null': null, '200': ok } } }
    const openAPI = {
      webhooks: { 'x-named-like-an-extension': item },
      components: {
        pathItems: { 'x-shared': item },
        schemas: { 'x-schema': { type: 'string' } },
      },
    } as unknown as OpenAPI
    const result = withoutExtensionKeys(openAPI)
    const read = { post: { responses: { '200': ok } } }
    expect(result.webhooks).toStrictEqual({ 'x-named-like-an-extension': read })
    expect(result.components?.pathItems).toStrictEqual({ 'x-shared': read })
    expect(result.components?.schemas).toStrictEqual({ 'x-schema': { type: 'string' } })
  })

  it('leaves a document without paths, webhooks or components as it is', () => {
    const openAPI = { openapi: '3.1.0', info: { title: 't', version: '1' } } as OpenAPI
    expect(withoutExtensionKeys(openAPI)).toStrictEqual(openAPI)
  })
})

// A path item declares parameters for every operation under it; the app inherits them as it routes
// the operation, and the hooks, the app's type and the mock read the operation as written. Made
// once over the document, the inheritance has every generator read the same parameters.
describe('inheritPathItemParameters', () => {
  const tenant = { $ref: '#/components/parameters/tenant' } as const
  const components = {
    parameters: { tenant: { in: 'header', name: 'x-tenant', required: true, schema: {} } },
  } as const
  const dir = { in: 'query', name: 'dir', required: true, schema: { type: 'string' } } as const

  it("gives every operation the path item's parameters, ahead of its own, its own replacing one", () => {
    const own = { in: 'query', name: 'dir', schema: { type: 'integer' } } as const
    const limit = { in: 'query', name: 'limit', schema: { type: 'integer' } } as const
    const doc = {
      openapi: '3.0.3',
      info: { title: 'Inherit', version: '1' },
      paths: {
        '/files': {
          summary: 'files',
          parameters: [dir, tenant],
          get: { parameters: [limit], responses: {} },
          post: { parameters: [own], responses: {} },
          delete: { responses: {} },
        },
        '/plain': { get: { responses: {} } },
        '/empty': null,
      },
      components,
    } as unknown as OpenAPI
    const read = inheritPathItemParameters(doc)
    expect(read.paths).toStrictEqual({
      '/files': {
        summary: 'files',
        parameters: [dir, tenant],
        get: { parameters: [dir, tenant, limit], responses: {} },
        post: { parameters: [tenant, own], responses: {} },
        delete: { parameters: [dir, tenant], responses: {} },
      },
      '/plain': { get: { responses: {} } },
      '/empty': null,
    } as unknown as OpenAPI['paths'])
    // Read again, the operations already declare every parameter, and nothing changes.
    expect(inheritPathItemParameters(read)).toStrictEqual(read)
  })

  it('reads the path items of the webhooks and of components.pathItems too', () => {
    const doc = {
      openapi: '3.1.0',
      info: { title: 'Inherit', version: '1' },
      webhooks: { onCopy: { parameters: [tenant], post: { responses: {} } } },
      components: {
        ...components,
        pathItems: { Files: { parameters: [dir], get: { responses: {} } } },
      },
    } as unknown as OpenAPI
    const read = inheritPathItemParameters(doc)
    expect(read.webhooks?.onCopy?.post?.parameters).toStrictEqual([tenant])
    expect(read.components?.pathItems?.Files?.get?.parameters).toStrictEqual([dir])
    expect(read.components?.parameters).toBe(doc.components?.parameters)
  })

  it('returns a document whose path items declare no parameter as it is', () => {
    const doc = {
      openapi: '3.0.3',
      info: { title: 'Plain', version: '1' },
      paths: { '/a': { get: { parameters: [dir], responses: {} } }, '/b': { parameters: [] } },
    } as unknown as OpenAPI
    expect(inheritPathItemParameters(doc)).toBe(doc)
  })
})

describe('expandStatusRanges', () => {
  it('replaces a range with the statuses in it that carry a body, keeping a declared status', () => {
    expect(
      expandStatusRanges([
        { status: '201', schema: 'Created' },
        { status: '2XX', schema: 'Ok' },
      ]),
    ).toStrictEqual([
      { status: '201', schema: 'Created' },
      ...['200', '202', '203', '206', '207', '208'].map((status) => ({
        status,
        schema: 'Ok',
      })),
    ])
  })

  it('reads a lower-case range, and leaves default and plain statuses alone', () => {
    expect(
      expandStatusRanges([{ status: '5xx' }, { status: 'default' }, { status: '404' }]),
    ).toStrictEqual([
      ...['500', '501', '502', '503', '504', '505', '506', '507', '508', '510', '511'].map(
        (status) => ({ status }),
      ),
      { status: 'default' },
      { status: '404' },
    ])
  })

  it("never covers 422, which answers Elysia's own validation error", () => {
    expect(expandStatusRanges([{ status: '4XX' }]).map(({ status }) => status)).not.toContain('422')
  })

  it('adds nothing for a second spelling of the same range', () => {
    expect(
      expandStatusRanges([
        { status: '2XX', schema: 'Upper' },
        { status: '2xx', schema: 'Lower' },
      ]).map(({ schema }) => schema),
    ).toStrictEqual(Array.from({ length: 7 }, () => 'Upper'))
  })

  it('keeps a range that expandable turns down as it is', () => {
    expect(expandStatusRanges([{ status: '2XX' }], () => false)).toStrictEqual([{ status: '2XX' }])
  })
})
