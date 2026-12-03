// @ts-check
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setupProject } from '../helpers/project.mjs'

// The same release as in a terminal, driven only by arguments: the scripted UI has no answers, so any question the
// arguments leave open fails the test.

/**
 * @param {import('../helpers/project.mjs').TestProject} p
 * @param {'start' | 'publish' | 'cleanup'} command
 * @param {Record<string, any>} options
 */
const run = (p, command, options, cwd = p.work) => p.cli(command, [], { cwd, options })

test('arguments: start, an rc, a dev build and the final, without a question', async (t) => {
  const p = await setupProject({ version: '1.0.0' })
  t.after(() => p.dispose())
  await run(p, 'start', { args: ['1.0.0'] })
  await p.writeChangelog('release/1.0.0', '1.0.0')
  const folder = p.folder('release/1.0.0')
  await run(p, 'publish', { args: ['rc'] }, folder)
  assert.ok(p.registry.store.has('1.0.0-rc.1'))
  await run(p, 'publish', { args: ['dev', 'try-it'] }, folder)
  assert.ok((await p.tags()).some((n) => n.endsWith('.dev.try-it')))
  await run(p, 'publish', { args: ['final'] }, folder)
  assert.ok(p.registry.store.has('1.0.0'))
  const rel = p.gh.releaseList.find((r) => r.tagName === '1.0.0')
  assert.match(rel?.body ?? '', /^\[Changelog file\]\(https:\/\/github\.com\/test\/pkg\/blob\/1\.0\.0\/doc\/changelog\/1\.0\.0\.md\)\n\n<!-- release-tools\n/)
  const devRel = p.gh.releaseList.find((r) => r.tagName.endsWith('.dev.try-it'))
  assert.match(devRel?.body ?? '', /^<!-- release-tools\n/, 'a dev build: the footer only')

  await run(p, 'start', { args: ['minor'] })
  await p.writeChangelog('release/1.1.0', '1.1.0')
  // Outside the folder of the release.
  await run(p, 'publish', { args: ['beta'], release: '1.1.0' })
  assert.ok(p.registry.store.has('1.1.0-beta.1'))
})

test('arguments: cancel and cleanup with their confirmations', async (t) => {
  const p = await setupProject({ version: '1.0.0' })
  t.after(() => p.dispose())
  await run(p, 'start', { args: ['1.0.0'] })
  await p.writeChangelog('release/1.0.0', '1.0.0')
  const folder = p.folder('release/1.0.0')
  await run(p, 'publish', { args: ['dev', 'one'] }, folder)
  await run(p, 'start', { args: ['cancel', '1.0.0'], answers: { discard: true } })
  assert.equal(await p.gh.branchSha('release/1.0.0'), null)
  assert.equal(p.exists(folder), false)
  p.gh.offsetMs = 3 * 60 * 60 * 1000
  await assert.rejects(run(p, 'cleanup', { args: ['all'] }), /no answer for "Delete these/)
  const done = await run(p, 'cleanup', { args: ['all'], answers: { confirmDelete: true } })
  assert.deepEqual(/** @type {string[]} */ (done), ['1.0.0-dev.one'])
  await assert.rejects(run(p, 'cleanup', { args: ['soon'] }), /unknown argument soon/)
})

test('arguments: --release publishes the named release, not the one of the folder, also when its final failed', async (t) => {
  const p = await setupProject({ version: '1.0.0' })
  t.after(() => p.dispose())
  await run(p, 'start', { args: ['1.0.0'] })
  await p.writeChangelog('release/1.0.0', '1.0.0')
  await run(p, 'publish', { args: ['final'] }, p.folder('release/1.0.0'))
  await run(p, 'start', { args: ['minor'] })
  await p.writeChangelog('release/1.1.0', '1.1.0')
  await run(p, 'publish', { args: ['final'] }, p.folder('release/1.1.0'))
  await run(p, 'start', { args: ['hotfix', '1.0.1'] })
  const hotfix = p.folder('hotfix/1.0.1')
  await p.writeChangelog('hotfix/1.0.1', '1.0.1')
  await p.commit(hotfix, { FAIL: 'x' }, 'break')
  await assert.rejects(run(p, 'publish', { args: ['final'] }, hotfix), /nothing was published/)
  await p.commit(hotfix, { FAIL: null }, 'fix')
  await run(p, 'start', { args: ['minor'] })
  await p.writeChangelog('release/1.2.0', '1.2.0')
  const folder = p.folder('release/1.2.0')
  // 1.0.1 is an open release and an unfinished one (its tag is left): either way it is 1.0.1 that is published.
  await run(p, 'publish', { args: ['final'], release: '1.0.1' }, folder)
  assert.ok(p.registry.store.has('1.0.1'))
  assert.equal(p.registry.store.has('1.2.0'), false)
  // The release of the folder itself named by --release.
  await run(p, 'publish', { args: ['rc'], release: 'release/1.2.0' }, folder)
  assert.ok(p.registry.store.has('1.2.0-rc.1'))
})

test('arguments: finish names its version and finishes a final interrupted after its tag', async (t) => {
  const p = await setupProject({ version: '1.0.0' })
  t.after(() => p.dispose())
  await run(p, 'start', { args: ['1.0.0'] })
  await p.writeChangelog('release/1.0.0', '1.0.0')
  const folder = p.folder('release/1.0.0')
  await assert.rejects(p.cli('publish', [], { cwd: folder, failAt: 'push-tag', options: { args: ['final'] } }), /interrupted/)
  await p.gh.pump()
  await assert.rejects(run(p, 'publish', { args: ['finish'] }, folder), /finish needs the version/)
  await run(p, 'publish', { args: ['finish', '1.0.0'] }, folder)
  assert.ok(await p.isAncestor('1.0.0^{commit}', 'main'))
})

test('arguments: the checks of a final failed, the fix was pushed, then the release pull request was merged by hand: the fixed code is the candidate', async (t) => {
  const p = await setupProject({ version: '1.0.0' })
  t.after(() => p.dispose())
  await run(p, 'start', { args: ['1.0.0'] })
  await p.writeChangelog('release/1.0.0', '1.0.0')
  await run(p, 'publish', { args: ['final'] }, p.folder('release/1.0.0'))
  await run(p, 'start', { args: ['minor'] })
  const folder = p.folder('release/1.1.0')
  await p.writeChangelog('release/1.1.0', '1.1.0')
  await p.commit(folder, { FAIL: 'x' }, 'break')
  await assert.rejects(run(p, 'publish', { args: ['final'] }, folder), /nothing was published/)
  const fix = await p.commit(folder, { FAIL: null }, 'fix the checks')
  await p.gh.mergeInto(p.gh.openPull('release/1.1.0'), 'merge', 'Merge pull request', 'colleague')
  // Not "put the fix into the branch" again: the question about the hand-merged code, for the person.
  await assert.rejects(run(p, 'publish', { args: ['final'] }, folder), /no answer for "The release pull request #\d+ was merged into main by colleague \(not approved\)/)
  await run(p, 'publish', { args: ['finish', '1.1.0'], answers: { tagMain: true } })
  assert.ok(p.registry.store.has('1.1.0'))
  assert.equal((await p.gh.tag('1.1.0'))?.commit, fix)
})

test('arguments: the failing code with a skip marker merged by hand: the fix goes through the branch, never the same failing commit again', async (t) => {
  const p = await setupProject({ version: '1.0.0' })
  t.after(() => p.dispose())
  await run(p, 'start', { args: ['1.0.0'] })
  await p.writeChangelog('release/1.0.0', '1.0.0')
  await run(p, 'publish', { args: ['final'] }, p.folder('release/1.0.0'))
  await run(p, 'start', { args: ['minor'] })
  const folder = p.folder('release/1.1.0')
  await p.writeChangelog('release/1.1.0', '1.1.0')
  await p.commit(folder, { FAIL: 'x' }, 'break')
  await assert.rejects(run(p, 'publish', { args: ['final'] }, folder), /nothing was published/)
  await p.commit(folder, { 'src/other.js': 'export const y = 2\n' }, 'chore: tweak [skip ci]')
  await p.changeMain()
  await p.gh.mergeInto(p.gh.openPull('release/1.1.0'), 'merge', 'Merge pull request', 'colleague')
  // The merge commit gets the tag (the head skips the run); its checks fail too.
  await assert.rejects(run(p, 'publish', { args: ['finish', '1.1.0'], answers: { tagMain: true } }), /nothing was published|not released/)
  // From now on the same failing code is never tagged again: the fix goes through the branch.
  await assert.rejects(run(p, 'publish', { args: ['finish', '1.1.0'], answers: { tagMain: true } }), (/** @type {any} */ e) => {
    assert.match(e.hint ?? '', /Put the fix into release\/1\.1\.0/)
    return true
  })
  const fix = await p.commit(folder, { FAIL: null }, 'fix the checks')
  await assert.rejects(run(p, 'publish', { args: ['final'] }, folder), /1\.1\.0 is not released yet/)
  await run(p, 'publish', { args: ['finish', '1.1.0'], answers: { tagMain: true } })
  assert.ok(p.registry.store.has('1.1.0'))
  assert.equal((await p.gh.tag('1.1.0'))?.commit, fix)
})
