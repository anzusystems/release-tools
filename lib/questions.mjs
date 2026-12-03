// @ts-check
import { ReleaseError } from './util.mjs'

/**
 * @typedef {object} Question
 * @property {string} flag the argument without its dashes
 * @property {'confirm' | 'select' | 'input'} type confirm: `--flag` or `--no-flag`; select and input: `--flag <value>`
 * @property {string} help
 * @property {boolean} [once] answers only the first time in a run: the answer starts a new build, and a loop must not
 *   repeat it on its own
 */

/**
 * Every question the commands may ask, besides the menus of start, publish and cleanup (their positional arguments).
 * Without an argument a question is asked in the terminal; without a terminal it stops the command and names the
 * argument.
 * @type {Record<string, Question>}
 */
export const QUESTIONS = {
  mergeLeftovers: { flag: 'merge-leftovers', type: 'confirm', help: 'start: merge the unreleased commits of a released branch into the new release' },
  confirmDelete: { flag: 'confirm-delete', type: 'confirm', help: 'start delete, cleanup: delete for good' },
  discard: { flag: 'discard', type: 'confirm', help: 'cancel: throw away the unreleased work of the cancelled release' },
  openPrs: { flag: 'open-prs', type: 'select', help: 'close | stop | <release branch>: pull requests into a branch that is finished or cancelled' },
  bypass: { flag: 'bypass', type: 'confirm', help: 'final: go on without the approval of a pull request it waits for, when only the approval is missing and you may bypass' },
  otherTag: { flag: 'other-tag', type: 'select', help: 'finish | cancel | withdraw: the tag of another release that is not released' },
  closedPr: { flag: 'closed-pr', type: 'select', help: 'reopen | cancel | stop: the release pull request was closed' },
  rerun: { flag: 'rerun', type: 'confirm', help: 'final: re-run the failed publishing job (once per run)', once: true },
  retag: { flag: 'retag', type: 'confirm', help: 'final: create the tag again on the same commit, a new build (once per run)', once: true },
  buildFailed: { flag: 'build-failed', type: 'select', help: 'rerun | stop: the build failed (once per run)', once: true },
  tagMain: { flag: 'tag-main', type: 'confirm', help: 'final: release the code a release pull request merged by hand brought into main (once per run)', once: true },
  takeTagCommit: { flag: 'take-tag-commit', type: 'confirm', help: 'final: take the commit of the tag as the released commit' },
  moveTag: { flag: 'move-tag', type: 'confirm', help: 'final: move the tag to the released commit' },
  restoreTag: { flag: 'restore-tag', type: 'confirm', help: 'publish: restore a tag without provenance on the commit of the saved tag' },
  conflictsOnly: { flag: 'conflicts-only', type: 'confirm', help: 'final: the commit after the tag only resolves conflicts with main' },
  deleteFolder: { flag: 'delete-folder', type: 'confirm', help: 'final: delete the folder and the branch together with what is not released' },
  replace: { flag: 'replace', type: 'confirm', help: 'init: replace files and aliases that differ' },
}

const BY_FLAG = new Map(Object.entries(QUESTIONS).map(([id, q]) => [q.flag, id]))

/**
 * The argument that answers a question, for the hint when there is no terminal.
 * @param {string} id
 */
export function argumentFor(id) {
  const q = QUESTIONS[id]
  if (!q) return null
  return q.type === 'confirm' ? `--${q.flag} or --no-${q.flag}` : `--${q.flag} <value>`
}

/**
 * Reads the argument at `argv[i]` if it answers a question. Returns how many arguments it took (0 if none).
 * @param {string[]} argv
 * @param {number} i
 * @param {Record<string, string | boolean>} answers filled in
 */
export function readAnswer(argv, i, answers) {
  const a = argv[i]
  if (!a.startsWith('--')) return 0
  const [name, inline] = a.slice(2).split(/=(.*)/s, 2)
  const negated = !BY_FLAG.has(name) && name.startsWith('no-') ? name.slice(3) : null
  const id = BY_FLAG.get(negated ?? name)
  if (!id) return 0
  const q = QUESTIONS[id]
  if (q.type === 'confirm') {
    if (inline !== undefined) throw new ReleaseError(`${a}: --${q.flag} takes no value; --no-${q.flag} answers no`)
    answers[id] = negated === null
    return 1
  }
  if (negated !== null) throw new ReleaseError(`--no-${q.flag} is not an argument; --${q.flag} takes a value`)
  if (inline !== undefined) {
    answers[id] = inline
    return 1
  }
  const v = argv[i + 1]
  if (v === undefined || v.startsWith('--')) throw new ReleaseError(`--${q.flag} needs a value`, { hint: q.help })
  answers[id] = v
  return 2
}

/**
 * The UI with the questions the arguments answer taken out. A select picks the choice whose `key` is the argument.
 * @param {import('./ui.mjs').UI} ui
 * @param {Record<string, string | boolean>} [answers]
 * @returns {import('./ui.mjs').UI}
 */
export function withAnswers(ui, answers = {}) {
  const used = new Set()
  /** @param {string | undefined} id */
  const answer = (id) => {
    if (!id || !Object.hasOwn(answers, id)) return undefined
    if (QUESTIONS[id]?.once && used.has(id)) return undefined
    used.add(id)
    return answers[id]
  }
  /**
   * A once-answer asked again goes to the terminal; without one the hint says to run the command again.
   * @template {import('./ui.mjs').AskOptions} T
   * @param {T} options
   * @returns {T}
   */
  const again = (options) =>
    options.id && used.has(options.id) && QUESTIONS[options.id]?.once ? { ...options, arg: `${argumentFor(options.id)} in a new run (it answers once per run)` } : options
  return {
    info: (m) => ui.info(m),
    warn: (m) => ui.warn(m),
    step: (m) => ui.step(m),
    status: (m) => ui.status(m),
    /** @type {import('./ui.mjs').UI['select']} */
    async select(message, choices, options = {}) {
      const a = answer(options.id)
      if (a === undefined) return ui.select(message, choices, again(options))
      const keys = choices.map((c) => c.key).filter((k) => k !== undefined)
      const found = choices.find((c) => c.key !== undefined && c.key === a)
      if (!found) throw new ReleaseError(`--${QUESTIONS[/** @type {string} */ (options.id)].flag} ${a}: not a choice of "${message}"`, { hint: `one of: ${keys.join(', ')}` })
      ui.info(`${message} ${found.label} (--${QUESTIONS[/** @type {string} */ (options.id)].flag})`)
      return found.value
    },
    /** @type {import('./ui.mjs').UI['confirm']} */
    async confirm(message, options = {}) {
      const a = answer(options.id)
      if (a === undefined) return ui.confirm(message, again(options))
      const flag = QUESTIONS[/** @type {string} */ (options.id)].flag
      ui.info(`${message} ${a ? 'yes' : 'no'} (--${a ? '' : 'no-'}${flag})`)
      return !!a
    },
    /** @type {import('./ui.mjs').UI['input']} */
    async input(message, options = {}) {
      const a = answer(options.id)
      if (a === undefined) return ui.input(message, options)
      const problem = options.validate?.(String(a)) ?? null
      if (problem) throw new ReleaseError(`--${QUESTIONS[/** @type {string} */ (options.id)].flag} ${a}: ${problem}`)
      return String(a)
    },
  }
}
