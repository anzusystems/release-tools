// @ts-check
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from '../../bin/release.mjs'
import { QUESTIONS, withAnswers } from '../../lib/questions.mjs'
import { ScriptedUI, TerminalUI } from '../../lib/ui.mjs'
import { pickStart } from '../../lib/commands/start.mjs'
import { pickPublish } from '../../lib/commands/publish.mjs'

// Every question of the tool can be answered by an argument, so an agent or a script never needs a terminal.

test('parseArgs: the command, its positional arguments, --release and the answers', () => {
  assert.deepEqual(parseArgs(['start', 'hotfix', '2.30.2']).options.args, ['hotfix', '2.30.2'])
  const p = parseArgs(['publish', 'final', '--bypass', '--no-delete-folder', '--other-tag', 'withdraw', '--build-failed=rerun', '--release', '2.1.0', '--dry-run'])
  assert.equal(p.command, 'publish')
  assert.deepEqual(p.options.args, ['final'])
  assert.equal(p.options.release, '2.1.0')
  assert.equal(p.options.dryRun, true)
  assert.deepEqual(p.options.answers, { bypass: true, deleteFolder: false, otherTag: 'withdraw', buildFailed: 'rerun' })
  assert.deepEqual(parseArgs(['init', '--check', 'yarn ci', '--check', 'yarn test']).options.checks, ['yarn ci', 'yarn test'])
})

test('parseArgs: wrong answers are refused', () => {
  assert.throws(() => parseArgs(['publish', '--bypass=yes']), /takes no value/)
  assert.throws(() => parseArgs(['publish', '--other-tag']), /needs a value/)
  assert.throws(() => parseArgs(['publish', '--other-tag', '--bypass']), /needs a value/)
  assert.throws(() => parseArgs(['publish', '--no-other-tag']), /not an argument/)
  assert.throws(() => parseArgs(['publish', '--yes']), /unknown argument --yes/)
})

test('an answered question is not asked; a select takes the choice of its key', async () => {
  const ui = new ScriptedUI([])
  const answered = withAnswers(ui, { bypass: false, otherTag: 'withdraw', closedPr: 'nope' })
  assert.equal(await answered.confirm('Bypass?', { id: 'bypass' }), false)
  const choices = [
    { label: 'finish it first', value: 'finish', key: 'finish' },
    { label: 'withdraw only the tag', value: 'withdraw', key: 'withdraw' },
  ]
  assert.equal(await answered.select('The tag of another release', choices, { id: 'otherTag' }), 'withdraw')
  await assert.rejects(answered.select('Closed', [{ label: 'reopen', value: 'reopen', key: 'reopen' }], { id: 'closedPr' }), /--closed-pr nope: not a choice/)
  // Not answered: asked as before.
  ui.push({ match: 'Re-run?', answer: true })
  assert.equal(await answered.confirm('Re-run?', { id: 'rerun' }), true)
  assert.match(ui.text(), /Bypass\? no \(--no-bypass\)/)
})

test('without a terminal an unanswered question stops the command and names its argument', async () => {
  const saved = process.env.RELEASE_TOOLS_ALLOW_PIPE
  delete process.env.RELEASE_TOOLS_ALLOW_PIPE
  try {
    const ui = new TerminalUI(/** @type {any} */ ({ isTTY: false }), /** @type {any} */ ({ write() {} }))
    await assert.rejects(ui.confirm('Release it without the approval?', { id: 'bypass' }), (/** @type {any} */ e) => {
      assert.match(e.message, /no terminal: Release it without the approval\?/)
      assert.equal(e.hint, 'answer it with --bypass or --no-bypass')
      return true
    })
    await assert.rejects(ui.select('What do you want to publish?', [{ label: 'final', value: 1 }], { arg: 'release:publish final' }), (/** @type {any} */ e) => {
      assert.match(e.message, /What do you want to publish\?/)
      assert.equal(e.hint, 'answer it with release:publish final')
      return true
    })
  } finally {
    if (saved !== undefined) process.env.RELEASE_TOOLS_ALLOW_PIPE = saved
  }
})

test('every question the commands ask is answered by an argument', () => {
  const dir = new URL('../../lib/', import.meta.url).pathname
  const files = [...readdirSync(dir).map((f) => join(dir, f)), ...readdirSync(join(dir, 'commands')).map((f) => join(dir, 'commands', f))]
    // questions.mjs passes the questions on to the terminal.
    .filter((f) => f.endsWith('.mjs') && !f.endsWith('/questions.mjs'))
  const missing = []
  for (const file of files) {
    const code = readFileSync(file, 'utf8')
    for (const m of code.matchAll(/ui\.(select|confirm|input)\(/g)) {
      // The call up to its closing parenthesis.
      let depth = 0
      let end = m.index + m[0].length - 1
      for (; end < code.length; end++) {
        if (code[end] === '(') depth++
        else if (code[end] === ')' && --depth === 0) break
      }
      const call = code.slice(m.index, end + 1)
      const id = /\bid: '([a-zA-Z]+)'/.exec(call)?.[1]
      if (id) assert.ok(QUESTIONS[id], `${file}: ${id} is not in QUESTIONS`)
      else if (!/\barg: /.test(call)) missing.push(`${file}: ${call.slice(0, 80)}`)
    }
  }
  assert.deepEqual(missing, [])
})

const startChoices = [
  { label: 'patch  2.0.1', value: { kind: 'release', version: '2.0.1' } },
  { label: 'minor  2.1.0', value: { kind: 'release', version: '2.1.0' } },
  { label: 'major  3.0.0', value: { kind: 'release', version: '3.0.0' } },
  { label: 'custom…', value: { kind: 'release', version: null } },
  { label: '1.4.0 → 1.4.1', value: { kind: 'hotfix', version: '1.4.1' } },
  { label: 'other…', value: { kind: 'hotfix', version: null } },
  { label: 'release/2.2.0   cancel', value: { kind: 'cancel', branch: { branch: 'release/2.2.0', version: '2.2.0' } } },
]

test('release:start: the arguments pick the choice of the menu', () => {
  assert.equal(pickStart(startChoices, ['minor'], null).value.version, '2.1.0')
  assert.deepEqual(pickStart(startChoices, ['2.5.0'], null), { value: { kind: 'release', version: null }, version: '2.5.0' })
  assert.equal(pickStart(startChoices, ['3.0.0'], null).value.version, '3.0.0')
  assert.deepEqual(pickStart(startChoices, ['hotfix', '1.4.1'], null), { value: { kind: 'hotfix', version: '1.4.1' }, version: '1.4.1' })
  assert.deepEqual(pickStart(startChoices, ['hotfix', '1.2.9'], null), { value: { kind: 'hotfix', version: null }, version: '1.2.9' })
  assert.equal(pickStart(startChoices, ['cancel', '2.2.0'], null).value.kind, 'cancel')
  assert.equal(pickStart(startChoices, ['cancel', 'release/2.2.0'], null).value.kind, 'cancel')
  assert.throws(() => pickStart(startChoices, ['cancel', '2.3.0'], null), /not an open release/)
  assert.throws(() => pickStart(startChoices, ['delete', '2.2.0'], null), /not a leftover/)
  assert.throws(() => pickStart(startChoices, ['hotfix'], null), /needs the version/)
  assert.throws(() => pickStart(startChoices, ['minor', 'x'], null), /too many arguments/)
  assert.throws(() => pickStart(startChoices, ['next'], null), /unknown argument next/)
  assert.throws(() => pickStart(startChoices.slice(4), ['minor'], 'main holds 2.0.1, which is not released'), /main holds 2.0.1/)
})

const here = { branch: 'release/2.1.0', version: '2.1.0' }
const other = { branch: 'release/3.0.0', version: '3.0.0' }
const publishChoices = [
  { label: 'final   2.1.0', value: { kind: 'final', rel: here } },
  { label: 'rc      2.1.0-rc.1', value: { kind: 'prerelease', id: 'rc', core: '2.1.0', rel: here } },
  { label: 'dev     build of this branch', value: { kind: 'dev' } },
  { label: 'release/3.0.0', value: { kind: 'open', rel: other } },
]

test('release:publish: the arguments pick the choice of the menu', () => {
  assert.equal(pickPublish(publishChoices, ['final'], null, here).value.kind, 'final')
  assert.equal(pickPublish(publishChoices, ['rc'], null, here).value.id, 'rc')
  assert.deepEqual(pickPublish(publishChoices, ['dev', 'new-filter'], null, here), { value: { kind: 'dev' }, devName: 'new-filter' })
  assert.deepEqual(pickPublish(publishChoices, ['dev'], null, here), { value: { kind: 'dev' }, devName: '' })
  assert.equal(pickPublish(publishChoices, ['rc'], '3.0.0', here).value.kind, 'open')
  assert.equal(pickPublish(publishChoices, ['rc'], 'release/3.0.0', here).value.rel, other)
  assert.equal(pickPublish(publishChoices, ['final'], '2.1.0', here).value.kind, 'final', 'the release of the folder itself')
  assert.equal(pickPublish(publishChoices, ['rc'], 'release/2.1.0', here).value.id, 'rc')
  assert.throws(() => pickPublish(publishChoices, ['beta'], null, here), /no beta is offered/)
  assert.throws(() => pickPublish(publishChoices, ['rc'], '4.0.0', here), /not an open release/)
  assert.throws(() => pickPublish(publishChoices, [], '3.0.0', here), /needs what to publish/)
  assert.throws(() => pickPublish(publishChoices, ['dev', '1x'], null, here), /a name starts with a letter/)
  assert.throws(() => pickPublish(publishChoices, ['latest'], null, here), /unknown argument latest/)
  // A feature branch: the prerelease needs its version.
  const feature = [{ label: 'alpha of 2.2.0 (or another version)', value: { kind: 'prerelease', id: 'alpha', core: null, rel: null } }]
  assert.equal(pickPublish(feature, ['alpha', '2.2.0'], null, null).value.core, '2.2.0')
  assert.throws(() => pickPublish(feature, ['alpha'], null, null), /needs the version of the prerelease/)
  assert.throws(() => pickPublish(feature, ['final'], null, null), /no final is offered here/)
})

test('release:publish --release: only an item of the named release, also when it is unfinished too', () => {
  const hotfix = { branch: 'hotfix/1.0.1', version: '1.0.1' }
  const old = { branch: 'release/0.9.0', version: '0.9.0' }
  const menu = [
    ...publishChoices,
    { label: 'release/1.0.1', value: { kind: 'open', rel: hotfix } },
    { label: '1.0.1 has a tag but is not released', value: { kind: 'finish', rel: hotfix } },
    { label: 'release/0.9.0 is released; clean it up', value: { kind: 'finish', rel: old } },
    { label: 'the changelog of the hotfix 0.8.1 is not in main', value: { kind: 'finish-released', version: '0.8.1', releaseKind: 'hotfix' } },
  ]
  // Not the final or the rc of the folder's 2.1.0.
  assert.equal(pickPublish(menu, ['final'], '1.0.1', here).value.rel, hotfix)
  assert.equal(pickPublish(menu, ['rc'], '1.0.1', here).value.kind, 'open')
  assert.equal(pickPublish(menu, ['dev'], 'hotfix/1.0.1', here).value.rel, hotfix)
  assert.deepEqual(pickPublish(menu, ['finish'], '1.0.1', here).value, { kind: 'finish', rel: hotfix })
  assert.equal(pickPublish(menu, ['final'], '0.9.0', here).value.rel, old, 'a released release: its finish')
  assert.throws(() => pickPublish(menu, ['rc'], '0.9.0', here), /0.9.0 is not an open release/)
  assert.equal(pickPublish(menu, ['finish', '0.8.1'], null, here).value.kind, 'finish-released')
  assert.throws(() => pickPublish(menu, ['finish', '0.8.1'], '1.0.1', here), /name different releases/)
  // finish always names its version: the folder's 2.1.0 is not unfinished, so 1.0.1 or 0.9.0 is never taken for it.
  assert.throws(() => pickPublish(menu, ['finish'], null, here), /finish needs the version/)
  assert.throws(() => pickPublish(menu, ['finish'], '2.1.0', here), /nothing of 2.1.0 is unfinished/)
  // Several items of one version (a final interrupted after its tag): the one with the branch.
  const twice = [
    { label: 'finish 1.0.1', value: { kind: 'finish', rel: hotfix } },
    { label: 'the changelog of the hotfix 1.0.1 is not in main', value: { kind: 'finish-released', version: '1.0.1', releaseKind: 'hotfix' } },
    { label: '1.0.1 is released but not merged into main', value: { kind: 'finish', rel: hotfix } },
  ]
  assert.deepEqual(pickPublish(twice.slice(1), ['finish', '1.0.1'], null, null).value, { kind: 'finish', rel: hotfix })
  assert.deepEqual(pickPublish(twice, ['finish'], '1.0.1', hotfix).value, { kind: 'finish', rel: hotfix })
  // In the main checkout final never falls back to an unfinished item of some release.
  const main = menu.filter((c) => c.value.kind !== 'final' && c.value.kind !== 'prerelease')
  assert.throws(() => pickPublish(main, ['final'], null, null), /no final is offered here/)
  assert.throws(() => pickPublish(main, ['finish'], null, null), /finish needs the version/)
  // The folder's own release that is released: final finishes it.
  const releasedHere = [{ label: 'finish 2.1.0', value: { kind: 'finish', rel: here } }, ...main]
  assert.equal(pickPublish(releasedHere, ['final'], null, here).value.rel, here)
})

test('an answer that starts a new build answers only once per run', async () => {
  const ui = new ScriptedUI([])
  const answered = withAnswers(ui, { retag: true, bypass: true })
  assert.equal(await answered.confirm('Create the tag again?', { id: 'retag' }), true)
  await assert.rejects(answered.confirm('Create the tag again?', { id: 'retag' }), /no answer for "Create the tag again\?"/)
  assert.equal(await answered.confirm('Bypass?', { id: 'bypass' }), true)
  assert.equal(await answered.confirm('Bypass?', { id: 'bypass' }), true, 'the same consent, asked again after main moved')
  const saved = process.env.RELEASE_TOOLS_ALLOW_PIPE
  delete process.env.RELEASE_TOOLS_ALLOW_PIPE
  try {
    const terminal = withAnswers(new TerminalUI(/** @type {any} */ ({ isTTY: false }), /** @type {any} */ ({ write() {} })), { buildFailed: 'rerun' })
    const choices = [
      { label: 're-run', value: 'rerun', key: 'rerun' },
      { label: 'stop', value: 'stop', key: 'stop' },
    ]
    assert.equal(await terminal.select('The build failed', choices, { id: 'buildFailed' }), 'rerun')
    await assert.rejects(terminal.select('The build failed', choices, { id: 'buildFailed' }), (/** @type {any} */ e) => {
      assert.equal(e.hint, 'answer it with --build-failed <value> in a new run (it answers once per run)')
      return true
    })
  } finally {
    if (saved !== undefined) process.env.RELEASE_TOOLS_ALLOW_PIPE = saved
  }
})
