// @ts-check
import { isSha } from './util.mjs'

const FOOTER_START = '<!-- release-tools'
const FOOTER_END = '-->'

/**
 * The machine-readable footer of a GitHub Release. The action always writes the commit the version was built
 * from and the run that released it; `publish: "none"` projects read the released commit from it.
 * @param {{ commit: string, runId?: string | number, createdBy?: string, kind?: string }} f
 */
export function formatFooter(f) {
  const lines = [FOOTER_START, `commit: ${f.commit}`]
  if (f.kind) lines.push(`kind: ${f.kind}`)
  if (f.runId) lines.push(`run-id: ${f.runId}`)
  if (f.createdBy) lines.push(`created-by: ${f.createdBy}`)
  lines.push(FOOTER_END)
  return lines.join('\n')
}

/**
 * Reads the last footer of a Release body; unknown keys are ignored.
 * @param {string | null | undefined} body
 * @returns {{ commit: string | null, runId: string | null, fields: Record<string, string> } | null}
 */
export function parseFooter(body) {
  if (!body) return null
  const start = body.lastIndexOf(FOOTER_START)
  if (start < 0) return null
  const end = body.indexOf(FOOTER_END, start + FOOTER_START.length)
  if (end < 0) return null
  /** @type {Record<string, string>} */
  const fields = {}
  for (const line of body.slice(start + FOOTER_START.length, end).split('\n')) {
    const m = /^\s*([a-z][a-z0-9-]*):\s*(\S*)\s*$/.exec(line)
    if (m && !(m[1] in fields)) fields[m[1]] = m[2]
  }
  const commit = isSha(fields.commit) ? fields.commit : null
  const runId = fields['run-id'] && /^\d+$/.test(fields['run-id']) ? fields['run-id'] : null
  return { commit, runId, fields }
}

/**
 * The visible part of a Release body: the link to the changelog file, nothing else. The changelog itself, the
 * commit and how to install a dev build stay out of it (`release:publish dev` prints the line for package.json).
 * The link goes to `main`, not to the tag: a changelog fixed in `main` after the release shows in the Release.
 * The footer is appended by whoever creates the Release.
 * @param {object} o
 * @param {string} o.repo
 * @param {string | null} [o.changelogPath] repository path of the changelog file; null without one
 */
export function composeBody(o) {
  return o.changelogPath ? `[Changelog](https://github.com/${o.repo}/blob/main/${o.changelogPath})` : ''
}

/**
 * @param {string} visible
 * @param {{ commit: string, runId?: string | number, createdBy?: string, kind?: string }} footer
 */
export function withFooter(visible, footer) {
  const text = visible.trim()
  return `${text ? `${text}\n\n` : ''}${formatFooter(footer)}\n`
}
