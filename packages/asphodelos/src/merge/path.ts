/** The segments of a path of the document. */
export function segmentsOf(path: string): readonly string[] {
  return path.split('/').filter(Boolean)
}

/** A segment without the name of the parameter in it. */
export function unnamed(segment: string | undefined) {
  return segment?.replace(/:.*/u, ':')
}

/** What is in front of a path and the path, `undefined` where one of them cannot be told. */
export function joined(front: string | undefined, path: string | undefined) {
  if (front === undefined || path === undefined) return undefined
  return path === '' ? front : `${front}/${path}`
}

/** One of the paths that a path stands for: `/files/*` is open, it goes on with anything. */
export type Form = { readonly segments: readonly string[]; readonly isOpen: boolean }

/** A path as Elysia reads it: `/items/:id?` is for `/items` too. */
export function formsOf(path: string): readonly Form[] {
  const isOpen = path.endsWith('*')
  const segments = segmentsOf(path)
  return segments
    .slice(0, isOpen ? -1 : undefined)
    .reduce<readonly (readonly string[])[]>(
      (forms, segment) => {
        const isOptional = /^:\w+\?$/u.test(segment)
        const longer = forms.map((form) =>
          [form, isOptional ? segment.slice(0, -1) : segment].flat(),
        )
        return isOptional ? [forms, longer].flat() : longer
      },
      [[]],
    )
    .map((form) => ({ segments: form, isOpen }))
}
