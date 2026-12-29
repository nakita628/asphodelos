import { describe, expect, it, spyOn } from 'bun:test'

import type { Operation } from '../openapi/index.js'
import {
  canonicalParamNames,
  clashingPaths,
  elysiaPath,
  isElysiaRoutePath,
  isTreatyPath,
  normalizePath,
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

  // The parameter is `:method` to Elysia, so the params model rejects every request here as well.
  it('refuses a colon before a path parameter in its segment', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(isElysiaRoutePath('/reports:{method}')).toBe(false)
      expect(warn.mock.calls).toStrictEqual([
        [
          "[asphodelos] path '/reports:{method}' has a colon before a path parameter in its segment, which Elysia reads as part of the parameter name; it is left out of the app, its types, the mock, the Eden wrappers and the hooks",
        ],
      ])
    } finally {
      warn.mockRestore()
    }
  })

  // Elysia adds a route with a parameter twice, as written and as a URL escapes it, and takes one
  // name for a place, so such a name clashes with itself.
  it('refuses text after a colon that a URL escapes', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(isElysiaRoutePath('/beans:type=Cache/op/{action}')).toBe(false)
      expect(isElysiaRoutePath('/beans:type:cache/{member-id}')).toBe(true)
      expect(warn.mock.calls).toStrictEqual([
        [
          "[asphodelos] path '/beans:type=Cache/op/{action}' has 'type=Cache' after a colon, which Elysia reads as a parameter, and cannot route as a URL escapes it; it is left out of the app, its types, the mock, the Eden wrappers and the hooks",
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

// Elysia reads `/documents:search` as `/documents` with the parameter `search` after it, and takes one
// name for a place in the routes of a method.
describe('clashingPaths', () => {
  const clashing = (routes: { readonly [path: string]: readonly string[] }) => [
    ...clashingPaths(Object.entries(routes).map(([path, methods]) => ({ path, methods }))),
  ]

  it('names every path that differs from another after a colon, with that one', () => {
    expect(
      clashing({
        '/documents': ['get'],
        '/documents:batchGet': ['get'],
        '/documents:search': ['get'],
        '/documents:find/{id}': ['get'],
        '/documents/{id}': ['get'],
      }),
    ).toStrictEqual([
      ['/documents:batchGet', '/documents:search'],
      ['/documents:search', '/documents:batchGet'],
      ['/documents:find/{id}', '/documents:batchGet'],
    ])
  })

  it('names none where the routes of a method have one name for the place', () => {
    expect(clashing({ '/documents:search': ['get'] })).toStrictEqual([])
    expect(
      clashing({ '/documents:search': ['get'], '/documents:batchWrite': ['post'] }),
    ).toStrictEqual([])
    expect(
      clashing({ '/documents:search': ['get'], '/documents:search/{id}': ['get'] }),
    ).toStrictEqual([])
    expect(clashing({ '/a/{id}:x': [], '/files:search': ['get'] })).toStrictEqual([])
  })

  // A parameter keeps its route: it is what the colon text cannot be told apart from.
  it('names the colon text beside a parameter at its place, unless both have one name', () => {
    expect(clashing({ '/users/:me': ['get'], '/users/{id}/posts': ['get'] })).toStrictEqual([
      ['/users/:me', '/users/{id}/posts'],
    ])
    expect(clashing({ '/users/:id': ['get'], '/users/{id}/posts': ['get'] })).toStrictEqual([])
    // An optional parameter has the name without its `?`.
    expect(clashing({ '/users/:id?': ['get'], '/users/{id}/posts': ['get'] })).toStrictEqual([])
  })

  // `{user_id}` is the name of the place only for as long as the two paths with it are there.
  it('asks again without the paths it names, as their parameters have other names then', () => {
    expect(
      clashing({
        '/users/:user_id': ['get'],
        '/users/{user_id}/files:list': ['get'],
        '/users/{user_id}/files:find': ['get'],
        '/users/{id}/posts': ['get'],
      }),
    ).toStrictEqual([
      ['/users/{user_id}/files:list', '/users/{user_id}/files:find'],
      ['/users/{user_id}/files:find', '/users/{user_id}/files:list'],
      ['/users/:user_id', '/users/{id}/posts'],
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
