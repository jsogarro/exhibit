declare const UNTRUSTED: unique symbol

/** Text from a document, a question or a model: only the data slot of the prompt builder accepts it (F46). */
export type Untrusted<T extends string = string> = T & { readonly [UNTRUSTED]: true }

export function untrusted(text: string): Untrusted {
  return text as Untrusted
}
