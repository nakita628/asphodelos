import { describe, expect, it, spyOn } from 'bun:test'

import type { Operation } from '../openapi/index.js'
import {
  canonicalParamNames,
  colonProblems,
  elysiaPath,
  isElysiaRoutePath,
  isTreatyPath,
  normalizePath,
  readParams,
  renameOperationParams,
  routedPaths,
} from './path-params.js'

describe('canonicalParamNames', () => {
  it('returns no entries when every position spells its param consistently', () => {
    expect(canonicalParamNames(['/audiences/{id}', '/audiences/{id}/contacts/{email}']).size).toBe(
      0,
    )
  })

  it('picks the most specific (longest) spelling for a collided position', () => {
    const canon = canonicalParamNames(['/audiences/{id}', '/audiences/{audience_id}/contacts'])
    expect(canon.get('audiences/{}')).toBe('audience_id')
  })

  it('breaks length ties lexicographically', () => {
    const canon = canonicalParamNames(['/x/{bbb}', '/x/{aaa}/y'])
    expect(canon.get('x/{}')).toBe('aaa')
  })

  it('keys positions by their static prefix, not by depth', () => {
    const canon = canonicalParamNames(['/a/{id}/b/{email}', '/a/{user_id}/b/{contact_id}/c'])
    expect(Object.fromEntries(canon)).toStrictEqual({
      'a/{}': 'user_id',
      'a/{}/b/{}': 'contact_id',
    })
  })

  it('prefers an identifier to a longer spelling that is none', () => {
    const canon = canonicalParamNames(['/filter/{permission-id}', '/filter/{permissionId}/x'])
    expect(canon.get('filter/{}')).toBe('permissionId')
  })

  // Elysia throws where a path has one name twice.
  it.each<[string, readonly string[], readonly string[]]>([
    [
      'the longest name to the place further in that has it',
      ['/teams/{year}/{page}', '/teams/{page}'],
      ['/teams/{year}/{page}', '/teams/{year}'],
    ],
    [
      'an identifier to it as well',
      ['/folders/{folder-id}/{id}', '/folders/{id}'],
      ['/folders/{folder-id}/{id}', '/folders/{folder-id}'],
    ],
    [
      'only what a place further in is named with',
      ['/x/{id}/{user}', '/x/{user}', '/x/{id}/{user_name}/y'],
      ['/x/{user}/{user_name}', '/x/{user}', '/x/{user}/{user_name}/y'],
    ],
    [
      'a name to a place further in that has text before it, which is never renamed',
      ['/apps/{id}/v{version}', '/apps/{version}'],
      ['/apps/{id}/v{version}', '/apps/{id}'],
    ],
    [
      'every name it has, for one with a number',
      ['/flags/{env}/{flag}', '/flags/{flag}/targets/{env}'],
      ['/flags/{flag2}/{flag}', '/flags/{flag2}/targets/{env}'],
    ],
    [
      'a name with a number to a place before it that has text before it',
      ['/v{flag2}/{env}/{flag}', '/v{flag2}/{flag}/targets/{env}'],
      ['/v{flag2}/{flag3}/{flag}', '/v{flag2}/{flag3}/targets/{env}'],
    ],
  ])('leaves %s', (_, paths, routed) => {
    const canon = canonicalParamNames(paths)
    expect(paths.map((path) => normalizePath(path, canon).path)).toStrictEqual([...routed])
  })

  it('names a position whose spellings are no identifiers too', () => {
    const canon = canonicalParamNames(['/analyses/{project-id}', '/analyses/{analysis-id}/x'])
    expect(canon.get('analyses/{}')).toBe('analysis-id')
  })
})

describe('normalizePath', () => {
  it('rewrites a collided segment to its canonical name and reports the rename', () => {
    const canon = new Map([['audiences/{}', 'audience_id']])
    const result = normalizePath('/audiences/{id}', canon)
    expect(result.path).toBe('/audiences/{audience_id}')
    expect(Object.fromEntries(result.renames)).toStrictEqual({ id: 'audience_id' })
  })

  it('leaves a path untouched when its spelling is already canonical', () => {
    const canon = new Map([['audiences/{}', 'audience_id']])
    const result = normalizePath('/audiences/{audience_id}/contacts/{email}', canon)
    expect(result.path).toBe('/audiences/{audience_id}/contacts/{email}')
    expect(result.renames.size).toBe(0)
  })

  it('keeps the mark of an optional parameter, which is no part of its name', () => {
    expect(canonicalParamNames(['/posts/{id?}', '/posts/{id}/comments']).size).toBe(0)
    const canon = canonicalParamNames(['/posts/{id?}', '/posts/{post}/comments'])
    const result = normalizePath('/posts/{id?}', canon)
    expect(result.path).toBe('/posts/{post?}')
    expect(Object.fromEntries(result.renames)).toStrictEqual({ id: 'post' })
  })

  it('is a no-op when no canonical names apply', () => {
    const result = normalizePath('/users/{id}', new Map())
    expect(result.path).toBe('/users/{id}')
    expect(result.renames.size).toBe(0)
  })
})

describe('routedPaths', () => {
  it('spells every path as the app routes it, and leaves out what it does not', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const paths = { '/users/{id}': 1, '/users/{userId}/posts/': 2, '/users/{id}.json': 3 }
      const routed = routedPaths(paths, isElysiaRoutePath)
      expect(routed).toStrictEqual([
        { path: '/users/{userId}', renames: new Map([['id', 'userId']]), item: 1 },
        { path: '/users/{userId}/posts', renames: new Map(), item: 2 },
      ])
    } finally {
      warn.mockRestore()
    }
  })

  it('has no path for a document without any', () => {
    expect(routedPaths(undefined, isElysiaRoutePath)).toStrictEqual([])
  })
})

describe('renameOperationParams', () => {
  it('renames a path parameter to its canonical name', () => {
    const operation: Operation = {
      parameters: [{ name: 'id', in: 'path', required: true }],
      responses: {},
    }
    const renamed = renameOperationParams(operation, new Map([['id', 'audience_id']]))
    expect(renamed.parameters).toStrictEqual([{ name: 'audience_id', in: 'path', required: true }])
  })

  it('leaves non-path parameters and unmatched names alone', () => {
    const operation: Operation = {
      parameters: [
        { name: 'id', in: 'query', required: false },
        { name: 'other', in: 'path', required: true },
      ],
      responses: {},
    }
    const renamed = renameOperationParams(operation, new Map([['id', 'audience_id']]))
    expect(renamed.parameters).toStrictEqual([
      { name: 'id', in: 'query', required: false },
      { name: 'other', in: 'path', required: true },
    ])
  })

  it('returns the operation unchanged when there are no renames', () => {
    const operation: Operation = {
      parameters: [{ name: 'id', in: 'path', required: true }],
      responses: {},
    }
    expect(renameOperationParams(operation, new Map())).toBe(operation)
  })
})

describe('isElysiaRoutePath', () => {
  it('accepts a path key with no query string after a path parameter', () => {
    expect(isElysiaRoutePath('/jobs/{id}')).toBe(true)
    expect(isElysiaRoutePath('/jobs/{id}/cancel?beta=true')).toBe(true)
  })

  it('refuses a query string after a path parameter, warning once per key', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(isElysiaRoutePath('/tasks/{task_id}?beta=true')).toBe(false)
      expect(isElysiaRoutePath('/tasks/{task_id}?beta=true')).toBe(false)
      expect(warn.mock.calls).toStrictEqual([
        [
          "[asphodelos] path '/tasks/{task_id}?beta=true' has a query string after a path parameter, which Elysia reads as an optional parameter; it is left out of the app, its types, the mock, the Eden wrappers and the hooks",
        ],
      ])
    } finally {
      warn.mockRestore()
    }
  })

  // Elysia reads `:Sid.json` as the parameter `Sid.json`, so the params model rejects every request.
  // The keys are this test's own: a key is warned about once per process, and the test files share
  // one, so a key another file warns about first would not be warned about here.
  it('refuses static text after a path parameter in its segment, warning once per key', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(isElysiaRoutePath('/Conferences/{Sid}.json')).toBe(false)
      expect(isElysiaRoutePath('/Conferences/{Sid}.json')).toBe(false)
      expect(isElysiaRoutePath('/files/{name}{ext}')).toBe(false)
      expect(warn.mock.calls).toStrictEqual([
        [
          "[asphodelos] path '/Conferences/{Sid}.json' has static text after a path parameter in its segment, which Elysia reads as part of the parameter name; it is left out of the app, its types, the mock, the Eden wrappers and the hooks",
        ],
        [
          "[asphodelos] path '/files/{name}{ext}' has static text after a path parameter in its segment, which Elysia reads as part of the parameter name; it is left out of the app, its types, the mock, the Eden wrappers and the hooks",
        ],
      ])
    } finally {
      warn.mockRestore()
    }
  })

  // The app routes a parameter after static text, `/v:version`, as the document means it.
  it('accepts static text before a path parameter in its segment', () => {
    expect(isElysiaRoutePath('/v{version}/items')).toBe(true)
    expect(isElysiaRoutePath('/Accounts/{AccountSid}/Calls.json')).toBe(true)
  })
})

describe('readParams', () => {
  it.each<[string, readonly string[], readonly string[], boolean]>([
    ['/projects/{project}/documents:search', ['project'], ['search'], true],
    ['/logs:raw/files:v1.run', [], ['raw', 'v1.run'], true],
    // No name that the code Elysia compiles from the model can have.
    ['/logs:by:name/files:raw?beta/items:toString', [], [], true],
    ['/users/{id:int}/{page}', ['page'], [], true],
    ['/keys/{name}/versions:name', ['name'], [], true],
    ['/v{version}/users/:id', ['version', 'id'], [], false],
    ['/users/{id?}', [], [], true],
    ['/users/{user-id?}', [], [], true],
    ['/files/{bucket}/*', ['bucket'], [], true],
  ])('tells the parameters of %s from its static text', (key, names, texts, isOpen) => {
    expect(readParams(key)).toStrictEqual({ names: [...names], texts: [...texts], isOpen })
  })
})

// Elysia reads `/documents:search` as `/documents` with the parameter `search` after it, and takes one
// name for a place in the routes of a method.
describe('colonProblems', () => {
  const problems = (routes: { readonly [path: string]: readonly string[] }) => [
    ...colonProblems(Object.entries(routes).map(([path, methods]) => ({ path, methods }))),
  ]
  const beside = (name: string, other: string) =>
    `has '${name}' after a colon, which Elysia reads as a parameter, and cannot route beside '${other}'`

  it('names every path that differs from another after a colon, with that one', () => {
    expect(
      problems({
        '/documents': ['get'],
        '/documents:batchGet': ['get'],
        '/documents:search': ['get'],
        '/documents:find/{id}': ['get'],
        '/documents/{id}': ['get'],
      }),
    ).toStrictEqual([
      ['/documents:batchGet', beside('batchGet', '/documents:search')],
      ['/documents:search', beside('search', '/documents:batchGet')],
      ['/documents:find/{id}', beside('find', '/documents:batchGet')],
    ])
  })

  it.each<[string, { readonly [path: string]: readonly string[] }]>([
    ['one path', { '/documents:search': ['get'] }],
    ['two methods', { '/documents:search': ['get'], '/documents:batchWrite': ['post'] }],
    ['one text', { '/documents:search': ['get'], '/documents:search/pages': ['get'] }],
    ['a parameter of that name', { '/users/:id': ['get'], '/users/{id}/posts': ['get'] }],
    ['an optional one', { '/users/:id?': ['get'], '/users/{id}/posts': ['get'] }],
    ['no colon', { '/users/{user id}': ['get'], '/v{version}/items': ['get'] }],
  ])('finds none in %s', (_, routes) => {
    expect(problems(routes)).toStrictEqual([])
  })

  // The names are those of the whole document, which `{user_id}` gives the place its name in.
  it('names the colon text beside a parameter of another name at its place', () => {
    expect(problems({ '/users/:me': ['get'], '/users/{id}/posts': ['get'] })).toStrictEqual([
      ['/users/:me', beside('me', '/users/{id}/posts')],
    ])
    expect(
      problems({
        '/users/:user_id': ['get'],
        '/users/{user_id}/files:list': ['get'],
        '/users/{user_id}/files:find': ['get'],
        '/users/{id}/posts': ['get'],
      }).map(([path]) => path),
    ).toStrictEqual(['/users/{user_id}/files:list', '/users/{user_id}/files:find'])
  })

  // The parameter is `:method` to Elysia, so the params model rejects every request.
  it('names a path with a colon before a parameter in its segment', () => {
    expect(problems({ '/reports:{method}': ['get'] })).toStrictEqual([
      [
        '/reports:{method}',
        'has a colon before a path parameter in its segment, which Elysia reads as part of the parameter name',
      ],
    ])
  })

  // Bun's own router fills in the parameters in order, and would hand the `id` over as `batch`. It
  // matches no path with a text before a parameter in its segment, nor one with a wildcard.
  it('names a path with a parameter after such a text', () => {
    const reason =
      "has 'batch' after a colon, which Elysia reads as a parameter, and cannot route before a path parameter"
    expect(
      problems({
        '/documents:batch/{id}': ['get'],
        '/users/{id}/documents:batch/pages/:page': ['get'],
        '/items:batch/v{version}': ['get'],
        '/v{version}/items:batch/{id}': ['get'],
        '/files:raw/{bucket}/*': ['get'],
        '/users/:id/files/{file}': ['get'],
      }),
    ).toStrictEqual([
      ['/documents:batch/{id}', reason],
      ['/users/{id}/documents:batch/pages/:page', reason],
    ])
  })

  // Elysia adds a route with a parameter twice, as written and as a URL escapes it, so such a name
  // clashes with itself.
  it('names a path whose text after a colon a URL escapes', () => {
    expect(
      problems({ '/beans:type=Cache/{action}': ['get'], '/jmx:type:cache': ['get'] }),
    ).toStrictEqual([
      [
        '/beans:type=Cache/{action}',
        "has 'type=Cache' after a colon, which Elysia reads as a parameter, and cannot route as a URL escapes it",
      ],
    ])
  })
})

// The spelling the controller registers a route by and the Eden chain is read off: Elysia reads a
// parameter from its `:` to the end of the segment, so static text after it stays in its name.
describe('elysiaPath', () => {
  it('writes each path parameter as a colon parameter', () => {
    expect(elysiaPath('/users/{userId}/posts/{postId}')).toBe('/users/:userId/posts/:postId')
  })

  it('leaves the static text beside a parameter where it is', () => {
    expect(elysiaPath('/Accounts/{Sid}.json')).toBe('/Accounts/:Sid.json')
    expect(elysiaPath('/v{version}/items')).toBe('/v:version/items')
    expect(elysiaPath('/widget.json')).toBe('/widget.json')
  })
})

// Treaty calls a segment as a parameter only when it starts with `:`, so `/v:version` is a property.
describe('isTreatyPath', () => {
  it('accepts a path key whose parameters fill whole segments', () => {
    expect(isTreatyPath('/users/{id}/posts')).toBe(true)
    expect(isTreatyPath('/widget.json')).toBe(true)
  })

  it('refuses static text before a path parameter in its segment, warning once per key', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(isTreatyPath('/v{version}/items')).toBe(false)
      expect(isTreatyPath('/v{version}/items')).toBe(false)
      expect(warn.mock.calls).toStrictEqual([
        [
          "[asphodelos] path '/v{version}/items' has static text before a path parameter in its segment, which Eden treaty cannot fill; it is left out of the Eden wrappers and the hooks",
        ],
      ])
    } finally {
      warn.mockRestore()
    }
  })

  it('refuses a path parameter in a query string inside the key, with its own warning', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(isTreatyPath('/search?q={term}')).toBe(false)
      expect(isTreatyPath('/jobs/{id}/cancel?beta=true')).toBe(true)
      expect(warn.mock.calls).toStrictEqual([
        [
          "[asphodelos] path '/search?q={term}' has a path parameter in its query string, which Eden treaty cannot fill; it is left out of the Eden wrappers and the hooks",
        ],
      ])
    } finally {
      warn.mockRestore()
    }
  })
})
