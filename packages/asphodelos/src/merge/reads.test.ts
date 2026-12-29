import { describe, expect, it } from 'bun:test'
import path from 'node:path'

import { loadedIn } from './chain.js'
import { fileOf, moduleOf } from './index.js'
import { isBodyRead, readByCall, readByRoute } from './reads.js'

const FILES = {
  'src/auth.ts':
    "import { verify } from 'pkg'\nexport class Auth { static check({ headers }) { return verify(headers.token) } }\nexport const plugin = verify()",
  'src/index.ts': `import { save } from 'pkg'
import { Auth } from './auth'
import * as all from './auth'
import { gone } from './gone'
const text = ({ request }) => request.text()
const url = ({ request }) => log(request.url)
const loop = (c) => again(c)
const again = (c) => loop(c)
const service = { add: (c) => text(c), at: ({ query }, { headers }) => [query.page, headers] }
class Store { find = ({ params }) => params.id }
const store = new Store()
`,
}

/** The calls of `code` behind the declarations above, each with what `read` has of it. */
function read(code: string, by: typeof readByCall) {
  const files = new Map(
    Object.entries(FILES).map(([name, text]) => {
      const at = path.resolve(name)
      return [moduleOf(at), fileOf(at, name === 'src/index.ts' ? `${text}\n${code}` : text)]
    }),
  )
  const components = { from: '', names: new Set<string>() }
  const project = { files, aliases: new Map(), modules: new Map(), components }
  const file = files.get(moduleOf(path.resolve('src/index.ts'))) ?? { path: '' }
  const link = loadedIn(file.source?.program).calls.at(-1)?.link
  return link ? [...new Set(by(link, file, project))].toSorted() : undefined
}

describe('readByRoute', () => {
  it.each<[string, readonly string[]]>([
    ["'text'", []],
    ['() => list()', []],
    ['({ body }) => body.id', ['body.id']],
    ['({ query: { page = 1 } }) => page', ['query.page']],
    ["(c) => c.query?.['page']", ['query.page']],
    ['({ headers }) => headers[name]', ['headers.*']],
    ['({ set, ...rest }) => rest.cookie', ['cookie']],
    [
      '(c) => { const { headers, request: { url } } = c; return [url, headers] }',
      ['headers', 'request.url'],
    ],
    // It is another value where a function calls its parameter the same.
    ['({ body }) => body.map((c) => c.id)', ['body.map']],
    ['(c) => c.body.map((c) => c.id)', ['body.map']],
    ['(c: Context) => (c as Mine).store!.user', ['store.user']],
    ['text', ['request.text']],
    ['(c) => text(c)', ['request.text']],
    ['async (c) => { await service.add(c) }', ['request.text']],
    ['(c) => service.at({}, c)', ['headers']],
    ['store.find', ['params.id']],
    ['Auth.check', ['headers.token']],
    ['(c) => all.Auth.check(c)', ['headers.token']],
    ['loop', []],
    ['save', ['package']],
    ['(c) => save(c)', ['package']],
    ['gone', ['*']],
    ['Auth.missing', ['*']],
    ['wrap(text)', ['*']],
    ['(c) => [c]', ['*']],
  ])('of `%s` is %j', (handler, reads) => {
    expect(read(`new Elysia().get('/', ${handler}, { detail: {} })`, readByRoute)).toStrictEqual([
      ...reads,
    ])
  })

  it('has what the hooks in the options read, and none of the checks', () => {
    const options =
      "{ query: Page, parse: 'text', beforeHandle: [text, ({ cookie }) => cookie.id], detail: { tags } }"
    expect(read(`new Elysia().get('/', 'x', ${options})`, readByRoute)).toStrictEqual([
      'cookie.id',
      'request.body',
      'request.text',
    ])
    expect(read(`new Elysia().get('/', 'x', { ...options })`, readByRoute)).toStrictEqual(['*'])
  })
})

describe('readByCall', () => {
  it.each<[string, readonly string[]]>([
    ['onBeforeHandle(({ query }) => query.key)', ['query.key']],
    ["onBeforeHandle({ as: 'global' }, [text, url])", ['request.text', 'request.url']],
    ["on('beforeHandle', url)", ['request.url']],
    ["parser('raw', text)", ['request.text']],
    ['derive(gone)', ['*']],
    ['guard({ headers: Key, beforeHandle: url }, (app) => app)', ['request.url']],
    ["group('/items', (app) => app)", []],
    ['macro({ user: { resolve: ({ cookie }) => cookie.id } })', ['cookie.id']],
    ["macro('user', (role) => ({ beforeHandle: ({ headers }) => headers[role] }))", ['headers.*']],
    ['macro(gone)', ['*']],
    ['use(cors())', ['package']],
    ['use(save)', ['package']],
    ['use(all.plugin)', ['package']],
    ["use([import('pkg')])", ['package']],
    ["use([text, new Elysia(), import('./auth')])", []],
    ['state({ query: 1 })', []],
  ])('of `.%s` is %j', (call, reads) => {
    expect(read(`new Elysia().${call}`, readByCall)).toStrictEqual([...reads])
  })
})

describe('isBodyRead', () => {
  it('tells the body of a request from its head', () => {
    expect(isBodyRead(new Set(['request.url', 'request.headers.get', 'body', 'package']))).toBe(
      false,
    )
    for (const one of ['*', 'request', 'request.text', 'request.clone']) {
      expect(isBodyRead(new Set([one]))).toBe(true)
    }
  })
})
