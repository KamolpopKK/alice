/** Canonical links are workspace-relative, never resolved against an external origin. */
export function canonicalDocumentLink(value: string): { documentId: string; fragment: string; href: string } | null {
  const href = value.trim()
  const match = /^\/documents\/(doc_[a-z0-9_]{1,60})(#[\s\S]*)?$/.exec(href)
  if (!match || Array.from(match[2] ?? '').some((char) => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127)) return null
  return { documentId: match[1], fragment: match[2] ?? '', href }
}
