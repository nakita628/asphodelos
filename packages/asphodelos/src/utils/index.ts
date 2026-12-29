export function capitalize(s: string) {
  return s.charAt(0).toUpperCase() + s.slice(1)
}

export function uncapitalize(s: string) {
  return s.charAt(0).toLowerCase() + s.slice(1)
}

function encodeNonAscii(name: string) {
  // Spreading a string iterates by code point, which is the unit this function re-encodes;
  // a surrogate pair must not be split.
  // oxlint-disable-next-line typescript/no-misused-spread
  return [...name]
    .map((ch) => {
      const cp = ch.codePointAt(0) ?? 0
      return cp > 0x7f ? `u${cp.toString(16)}` : ch
    })
    .join('')
}

export function pascalCase(s: string) {
  const parts = encodeNonAscii(s)
    .split(/[^A-Za-z0-9]+/u)
    .filter(Boolean)
  if (parts.length === 0) return 'Schema'
  const result = parts.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join('')
  return /^[0-9]/u.test(result) ? `_${result}` : result
}

export function filterDefined<T>(items: readonly (T | null | undefined)[]) {
  return items.filter((item): item is T => item !== null && item !== undefined)
}

const JS_RESERVED: ReadonlySet<string> = new Set([
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'function',
  'if',
  'import',
  'in',
  'instanceof',
  'new',
  'null',
  'return',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'typeof',
  'var',
  'void',
  'while',
  'with',
  'let',
  'static',
  'yield',
  'await',
  'implements',
  'interface',
  'package',
  'private',
  'protected',
  'public',
])

/** Whether a module cannot declare anything by this name. */
export function isReservedWord(name: string) {
  return JS_RESERVED.has(name)
}

/**
 * Produce a valid lower-camel JavaScript identifier for a module variable.
 * Already-valid, non-reserved names pass through unchanged; reserved words get
 * a `Module` suffix (`class` → `classModule`) and non-identifier characters /
 * leading digits are normalized so `export const <name>` always parses.
 */
export function toSafeIdentifier(name: string) {
  const cleaned = /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(name)
    ? name
    : (() => {
        const parts = name.split(/[^A-Za-z0-9]+/u).filter(Boolean)
        const joined = parts
          .map((p, i) => (i === 0 ? p : p.charAt(0).toUpperCase() + p.slice(1)))
          .join('')
        if (joined.length === 0) return '_'
        return /^[0-9]/u.test(joined) ? `_${joined}` : joined
      })()
  return isReservedWord(cleaned) ? `${cleaned}Module` : cleaned
}

/**
 * Encode an HTTP response status as an object key: pure-integer codes stay
 * unquoted (`200`), ranges and `default` (`2XX`, `default`) are quoted so they
 * are not parsed as malformed numeric literals.
 */
export function safeStatusKey(status: string) {
  return /^[0-9]+$/u.test(status) ? status : JSON.stringify(status)
}

/**
 * The top-level resource segment of a path, used as the first element of every
 * cache-key tuple (`/posts/{id}` → `posts`). An empty path falls back to `''`.
 */
export function resourcePrefix(pathStr: string) {
  return pathStr.replace(/^\//u, '').split('/')[0] ?? ''
}

/**
 * The identifier an operation goes by: its method followed by the words of its path, each
 * capitalized. `('get', '/users/{id}')` is `getUsersId`; `('', '/users')` is `Users`, for a name
 * that leaves the method out. Every character that is not a letter or digit breaks a word, and a
 * trailing slash becomes `Index` so `/users/` and `/users` stay apart; the root path is `Index`.
 */
export function methodPath(method: string, pathStr: string) {
  const hasTrailingSlash = pathStr !== '/' && pathStr.endsWith('/')
  const words = pathStr
    .replaceAll(/[^A-Za-z0-9]/gu, ' ')
    .trim()
    .split(/\s+/u)
    .filter((word) => word !== '')
    .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join('')
  const suffix = hasTrailingSlash ? 'Index' : ''
  return words ? `${method}${words}${suffix}` : `${method}Index`
}
