import { afterEach, describe, expect, it } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { Effect } from 'effect'

import { fileSystemLayer } from '../../fsp/index.js'
import { schemasCode } from '../../generator/components/index.js'
import { schemas } from './schemas.js'

let tmpDir: string | undefined
afterEach(() => {
  if (tmpDir) {
    fs.rmSync(tmpDir, { recursive: true, force: true })
    tmpDir = undefined
  }
})

describe('schemas — no-op paths', () => {
  it('returns error when schemas is undefined', async () => {
    const result = await Effect.runPromise(
      schemas(undefined, '/ignored.ts', false, false).pipe(
        Effect.provide(fileSystemLayer),
        Effect.flip,
      ),
    )
    expect(result.message).toStrictEqual('No schemas found')
  })

  it('returns success message when schemas is empty', async () => {
    const result = await Effect.runPromise(
      schemas({}, '/ignored.ts', false, false).pipe(Effect.provide(fileSystemLayer)),
    )
    expect(result).toStrictEqual('No schemas found')
  })
})

describe('schemas — non-split mode', () => {
  it('writes a single file containing all entries', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asphodelos-schemas-'))
    const output = path.join(tmpDir, 'schemas.ts')
    const sample = {
      User: { type: 'object', properties: { id: { type: 'string' } } },
      Post: { type: 'object', properties: { title: { type: 'string' } } },
    } as const
    const result = await Effect.runPromise(
      schemas(sample, output, false, false).pipe(Effect.provide(fileSystemLayer)),
    )
    expect(result).toStrictEqual(`Generated schemas code written to ${output}`)
    expect(fs.existsSync(output)).toBe(true)
  })
})

describe('schemas — split mode', () => {
  it('writes one file per SCC plus an index.ts barrel', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asphodelos-schemas-'))
    const output = path.join(tmpDir, 'schemas.ts')
    const sample = {
      User: { type: 'object', properties: { id: { type: 'string' } } },
      Post: { type: 'object', properties: { title: { type: 'string' } } },
    } as const
    const result = await Effect.runPromise(
      schemas(sample, output, true, false).pipe(Effect.provide(fileSystemLayer)),
    )
    const outDir = path.join(tmpDir, 'schemas')
    expect(result).toStrictEqual(
      `Generated schemas code written to ${outDir}/*.ts (index.ts included)`,
    )
    expect(fs.existsSync(path.join(outDir, 'user.ts'))).toBe(true)
    expect(fs.existsSync(path.join(outDir, 'post.ts'))).toBe(true)
    expect(fs.existsSync(path.join(outDir, 'index.ts'))).toBe(true)
  })
})

describe('schemas — caller ≡ generator contract', () => {
  it('non-split: emitted file declares the same Schema const names as the generator', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asphodelos-schemas-'))
    const output = path.join(tmpDir, 'schemas.ts')
    const sample = {
      User: { type: 'object', properties: { id: { type: 'string' } } },
      Post: { type: 'object', properties: { title: { type: 'string' } } },
    } as const
    await Effect.runPromise(
      schemas(sample, output, false, false).pipe(Effect.provide(fileSystemLayer)),
    )
    const emitted = fs.readFileSync(output, 'utf8')
    const generated = schemasCode(sample)
    const re = /(?:export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*)Schema\s*=/gu
    const emittedNames = new Set([...emitted.matchAll(re)].map((m) => m[1]))
    const generatedNames = new Set([...generated.matchAll(re)].map((m) => m[1]))
    expect(emittedNames).toStrictEqual(generatedNames)
  })

  it('split: per-SCC file declares exactly the Schema const for that SCC member', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asphodelos-schemas-'))
    const output = path.join(tmpDir, 'schemas.ts')
    const sample = {
      User: { type: 'object', properties: { id: { type: 'string' } } },
    } as const
    await Effect.runPromise(
      schemas(sample, output, true, false).pipe(Effect.provide(fileSystemLayer)),
    )
    const emitted = fs.readFileSync(path.join(tmpDir, 'schemas', 'user.ts'), 'utf8')
    const generated = schemasCode({ User: sample.User })
    const re = /(?:export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*)Schema\s*=/gu
    const emittedNames = new Set([...emitted.matchAll(re)].map((m) => m[1]))
    const generatedNames = new Set([...generated.matchAll(re)].map((m) => m[1]))
    expect(emittedNames).toStrictEqual(generatedNames)
  })
})

describe('schemas — split mode, a sibling named like another component kind', () => {
  it('imports a schema named `ErrorResponse` from its own file only', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asphodelos-schemas-'))
    const output = path.join(tmpDir, 'schemas.ts')
    const sample = {
      Wrapper: {
        type: 'object',
        properties: { error: { $ref: '#/components/schemas/ErrorResponse' } },
      },
      ErrorResponse: { type: 'object', properties: { message: { type: 'string' } } },
    } as const
    await Effect.runPromise(
      schemas(sample, output, true, false).pipe(Effect.provide(fileSystemLayer)),
    )
    const emitted = fs.readFileSync(path.join(tmpDir, 'schemas', 'wrapper.ts'), 'utf8')
    expect(emitted).toStrictEqual(
      `import { t } from 'elysia'\nimport { ErrorResponseSchema } from './errorResponse'\n\nexport const WrapperSchema = t.Object({ error: t.Optional(ErrorResponseSchema) })\n`,
    )
  })
})

// A recursive group that is not a star is a `t.Module` keyed by its members' names. The keys are
// names, not references: one that ends like another kind's const (`Link`, `Callback`) is not
// imported from that kind's file, which the document may not have at all.
describe('schemas — a module member named like another component kind', () => {
  const cycle = {
    A: { type: 'object', properties: { b: { $ref: '#/components/schemas/RetryCallback' } } },
    RetryCallback: { type: 'object', properties: { c: { $ref: '#/components/schemas/B' } } },
    B: { type: 'object', properties: { c: { $ref: '#/components/schemas/SeriesBookLink' } } },
    SeriesBookLink: {
      type: 'object',
      properties: { a: { $ref: '#/components/schemas/A' }, id: { type: 'integer' } },
    },
  } as const

  it('imports nothing for the module keys of a single file', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asphodelos-schemas-'))
    const output = path.join(tmpDir, 'schemas.ts')
    await Effect.runPromise(
      schemas(cycle, output, false, false).pipe(Effect.provide(fileSystemLayer)),
    )
    const emitted = fs.readFileSync(output, 'utf8')
    expect(emitted.split('\n\n')[0]).toStrictEqual("import { t } from 'elysia'")
    expect(emitted).toContain('  SeriesBookLink: t.Object({')
    expect(emitted).toContain('  RetryCallback: t.Object({')
    expect(emitted).toContain('export const SeriesBookLinkSchema = ')
  })

  it('imports nothing for the module keys of a split file', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asphodelos-schemas-'))
    const output = path.join(tmpDir, 'schemas.ts')
    await Effect.runPromise(
      schemas(cycle, output, true, false).pipe(Effect.provide(fileSystemLayer)),
    )
    const file = fs.readdirSync(path.join(tmpDir, 'schemas')).find((name) => name !== 'index.ts')
    const emitted = fs.readFileSync(path.join(tmpDir, 'schemas', file ?? ''), 'utf8')
    expect(emitted.split('\n\n')[0]).toStrictEqual("import { t } from 'elysia'")
    expect(emitted).toContain('  SeriesBookLink: t.Object({')
  })
})

// Keys that differ only in case share a pascal-cased name. The names are resolved over the whole
// document, as in a single file, so every file exports a const of its own, is written under a
// name of its own, and the barrel exports each name once.
describe('schemas — split mode, keys that differ only in case', () => {
  const generate = async (sample: Parameters<typeof schemas>[0]) => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asphodelos-schemas-'))
    await Effect.runPromise(
      schemas(sample, path.join(tmpDir, 'schemas.ts'), true, true).pipe(
        Effect.provide(fileSystemLayer),
      ),
    )
    const dir = path.join(tmpDir, 'schemas')
    return Object.fromEntries(
      fs
        .readdirSync(dir)
        .toSorted()
        .map((file) => [file, fs.readFileSync(path.join(dir, file), 'utf8')] as const),
    )
  }

  it('writes `User` and `user` to files of their own, under consts of their own', async () => {
    const files = await generate({
      User: { type: 'object', properties: { id: { type: 'string' } } },
      user: { type: 'object', properties: { id: { type: 'integer' } } },
    })
    expect(Object.keys(files)).toStrictEqual(['index.ts', 'user.ts', 'user2.ts'])
    expect(files['user.ts']).toContain(
      'export const UserSchema = t.Object({ id: t.Optional(t.String()) })',
    )
    expect(files['user.ts']).toContain('export type User = Static<typeof UserSchema>')
    expect(files['user2.ts']).toContain('export const User2Schema = t.Object({')
    expect(files['user2.ts']).toContain('export type User2 = Static<typeof User2Schema>')
    expect(files['index.ts']).toBe("export * from './user'\nexport * from './user2'\n")
  })

  it('exports `UserProfile` and `user_profile` under different names', async () => {
    const files = await generate({
      UserProfile: { type: 'string' },
      user_profile: { type: 'number' },
    })
    expect(Object.keys(files)).toStrictEqual(['index.ts', 'userProfile.ts', 'userProfile2.ts'])
    expect(files['userProfile.ts']).toContain('export const UserProfileSchema = t.String()')
    expect(files['userProfile2.ts']).toContain('export const UserProfile2Schema = t.Number()')
  })

  it('imports a colliding key from its file, by the const written for it', async () => {
    const files = await generate({
      User: { type: 'string' },
      user: { type: 'number' },
      Pet: {
        type: 'object',
        properties: {
          owner: { $ref: '#/components/schemas/User' },
          account: { $ref: '#/components/schemas/user' },
        },
      },
    })
    expect(files['pet.ts']).toContain("import { UserSchema } from './user'")
    expect(files['pet.ts']).toContain("import { User2Schema } from './user2'")
    expect(files['pet.ts']).toContain('owner: t.Optional(UserSchema)')
    expect(files['pet.ts']).toContain('account: t.Optional(User2Schema)')
  })
})

// `index.ts` is the barrel's: a schema whose file would be named `index` is written beside it.
describe('schemas — split mode, a schema keyed like the barrel', () => {
  const generate = async (sample: Parameters<typeof schemas>[0]) => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asphodelos-schemas-'))
    await Effect.runPromise(
      schemas(sample, path.join(tmpDir, 'schemas.ts'), true, false).pipe(
        Effect.provide(fileSystemLayer),
      ),
    )
    const dir = path.join(tmpDir, 'schemas')
    return Object.fromEntries(
      fs
        .readdirSync(dir)
        .toSorted()
        .map((file) => [file, fs.readFileSync(path.join(dir, file), 'utf8')] as const),
    )
  }

  it('writes a schema keyed `Index` to a file of its own and re-exports it', async () => {
    const files = await generate({
      Index: { type: 'string' },
      Pet: { type: 'object', properties: { index: { $ref: '#/components/schemas/Index' } } },
    })
    expect(Object.keys(files)).toStrictEqual(['index.ts', 'index2.ts', 'pet.ts'])
    expect(files['index.ts']).toBe("export * from './index2'\nexport * from './pet'\n")
    expect(files['index2.ts']).toContain('export const IndexSchema = t.String()')
    expect(files['pet.ts']).toContain("import { IndexSchema } from './index2'")
  })

  it('names `Index`, `index`, `INDEX` and `Index3` files no other one has', async () => {
    const files = await generate({
      Index: { type: 'string' },
      index: { type: 'number' },
      INDEX: { type: 'boolean' },
      Index3: { type: 'integer' },
    })
    expect(
      Object.keys(files)
        .map((file) => file.toLowerCase())
        .toSorted(),
    ).toStrictEqual(['index.ts', 'index2.ts', 'index3.ts', 'index4.ts', 'index5.ts'])
    expect(files['index.ts']?.split('\n').filter(Boolean)).toHaveLength(4)
  })

  it('names files that differ only in case, or that Windows reserves, apart', async () => {
    const files = await generate({
      ab: { type: 'string' },
      aB: { type: 'number' },
      Con: { type: 'boolean' },
    })
    expect(Object.keys(files)).toStrictEqual(['aB2.ts', 'ab.ts', 'con2.ts', 'index.ts'])
    expect(files['aB2.ts']).toContain('export const ABSchema = t.Number()')
    expect(files['con2.ts']).toContain('export const ConSchema = t.Boolean()')
    expect(files['index.ts']).toBe(
      "export * from './aB2'\nexport * from './ab'\nexport * from './con2'\n",
    )
  })

  it('suffixes a Windows device name before its first dot', async () => {
    const files = await generate({ 'Con.Pet': { type: 'string' }, Aux: { type: 'number' } })
    expect(Object.keys(files)).toStrictEqual(['aux2.ts', 'con2.Pet.ts', 'index.ts'])
  })

  it('keeps the plain file name for the first key, whatever its $refs', async () => {
    const files = await generate({
      ab: { type: 'object', properties: { other: { $ref: '#/components/schemas/aB' } } },
      aB: { type: 'number' },
    })
    expect(Object.keys(files)).toStrictEqual(['aB2.ts', 'ab.ts', 'index.ts'])
    expect(files['ab.ts']).toContain("import { ABSchema } from './aB2'")
  })
})
