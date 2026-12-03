// @ts-check
import { readFile, writeFile, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import * as semver from '../semver.mjs'
import { skipsCi } from '../tags.mjs'
import { lastStable } from '../versions.mjs'
import { parseHeader, hasContent, releasedEntries, indexLines, setReleaseDate, rebuildIndex } from '../changelog.mjs'
import { VERSION_FILES, resolveVersionConflict, resolveIndexConflict, setRootVersion } from '../conflicts.mjs'
import { detectPackageManager, npmVersionArgs } from '../pm.mjs'
import { run } from '../exec.mjs'
import { MAIN } from '../project.mjs'
import { releaseFolder, buildSettingsAt } from '../context.mjs'
import { ReleaseError, isoDate, sleep, pollMs } from '../util.mjs'

/**
 * @typedef {import('../context.mjs').Context} Context
 * @typedef {import('../project.mjs').Project} Project
 */

/**
 * @typedef {object} ReleaseBranch
 * @property {string} branch release/X.Y.Z or hotfix/X.Y.Z
 * @property {'release' | 'hotfix'} kind
 * @property {string} version
 * @property {string | null} remote sha on GitHub
 * @property {string | null} local sha of the local branch
 * @property {string | null} worktree path of its folder
 */

/**
 * Release and hotfix branches on GitHub, local branches and folders.
 * @param {Context} ctx
 * @returns {Promise<ReleaseBranch[]>}
 */
export async function releaseBranches(ctx) {
  /** @type {Map<string, ReleaseBranch>} */
  const map = new Map()
  const add = (/** @type {string} */ branch) => {
    const m = /^(release|hotfix)\/(.+)$/.exec(branch)
    if (!m || !semver.isStable(m[2])) return null
    if (!map.has(branch)) map.set(branch, { branch, kind: /** @type {any} */ (m[1]), version: m[2], remote: null, local: null, worktree: null })
    return map.get(branch)
  }
  for (const prefix of ['release/', 'hotfix/']) {
    for (const b of await ctx.gh.branches(prefix)) {
      const r = add(b.name)
      if (r) r.remote = b.sha
    }
    for (const r of await ctx.mainGit.refs(`refs/heads/${prefix}`)) {
      const x = add(r.ref.replace(/^refs\/heads\//, ''))
      if (x) x.local = r.sha
    }
  }
  // A folder deleted by hand leaves a stale entry: pruned, so the branch is seen without a folder.
  await ctx.mainGit.worktreePrune()
  for (const w of await ctx.mainGit.worktrees()) {
    if (!w.branch || !existsSync(w.path)) continue
    const x = add(w.branch)
    if (x) x.worktree = w.path
  }
  return [...map.values()].sort((a, b) => semver.compare(a.version, b.version))
}

/**
 * The state of a release folder: what would be lost or is unfinished.
 * @param {import('../git.mjs').Git} git
 * @param {string | null} upstream remote-tracking ref of the branch, if any
 * @param {{ paths: string[], mainDir: string } | null} [copies] files copied into the folder (worktree.copy): they
 *   are ignored by git, so `git worktree remove` would delete them silently when they were changed in the folder
 */
export async function folderState(git, upstream, copies = null) {
  const st = await git.status()
  /** @type {string[]} */
  const changedCopies = []
  for (const p of copies?.paths ?? []) {
    const here = join(git.dir, p)
    if (!existsSync(here)) continue
    const there = join(copies?.mainDir ?? '', p)
    const same = existsSync(there) && (await readFile(here)).equals(await readFile(there))
    if (!same) changedCopies.push(p)
  }
  const operation = await git.operationInProgress()
  let ahead = 0
  let behind = 0
  if (upstream && (await git.commitOf(upstream))) {
    ahead = await git.count(`${upstream}..HEAD`)
    behind = await git.count(`HEAD..${upstream}`)
  }
  const head = await git.commitOf('HEAD')
  // mergeHead: any unfinished merge, rebase, cherry-pick or revert, or conflicting entries in the index.
  const mergeHead = !!operation || st.unmerged.length > 0
  const fp = await git.fingerprint(copies?.paths ?? [])
  return {
    tracked: st.tracked,
    untracked: st.untracked,
    unmerged: st.unmerged,
    changedCopies,
    operation,
    mergeHead,
    ahead,
    behind,
    head,
    fingerprint: fp.text,
    // a changed submodule (or anything that is not a file or a link): the tool cannot tell what would be lost
    unverifiable: fp.unverifiable,
  }
}

/**
 * The state of a folder has not changed since `before`: the same HEAD, the same unfinished operation, and the same
 * uncommitted and untracked content (by hash), so nothing new to lose appeared during the questions.
 * @param {Awaited<ReturnType<typeof folderState>>} before
 * @param {Awaited<ReturnType<typeof folderState>>} now
 */
export function sameFolderState(before, now) {
  // Not `ahead`: it drops when the tool itself deletes the branch on GitHub; the same HEAD holds the same commits.
  if (before.unverifiable || now.unverifiable) return false
  return now.head === before.head && now.operation === before.operation && now.fingerprint === before.fingerprint
}

/**
 * Everything a folder holds that deleting it would lose, as lines to show before asking.
 * @param {import('../git.mjs').Git} git
 * @param {Awaited<ReturnType<typeof folderState>>} s
 * @param {string | null} upstream
 */
export async function losses(git, s, upstream) {
  const lost = []
  if (s.tracked.length) lost.push(`uncommitted changes:\n  ${s.tracked.join('\n  ')}`)
  if (s.unmerged.length) lost.push(`conflicts that are not resolved:\n  ${s.unmerged.join('\n  ')}`)
  if (s.untracked.length) lost.push(`files git does not track:\n  ${s.untracked.slice(0, 30).join('\n  ')}${s.untracked.length > 30 ? '\n  …' : ''}`)
  if (s.changedCopies.length) lost.push(`files copied into the folder and changed there (git ignores them):\n  ${s.changedCopies.join('\n  ')}`)
  if (s.operation) lost.push(`${s.operation} that is not finished`)
  if (s.unverifiable) lost.push('changes in a submodule (or another entry that is not a file), which the tool cannot check')
  if (upstream && s.ahead) lost.push(`commits not pushed:\n${(await commitLines(git, `${upstream}..HEAD`)).join('\n')}`)
  return lost
}

/**
 * Files changed on the branch (against main) that contain conflict markers.
 * @param {import('../git.mjs').Git} git
 */
export async function conflictMarkers(git) {
  const base = (await git.raw(['merge-base', MAIN, 'HEAD'], { allowFail: true })).stdout.trim()
  const files = new Set(base ? await git.changedFiles(base, 'HEAD') : [])
  for (const f of (await git.status()).tracked) files.add(f)
  const found = []
  const top = await git.toplevel()
  for (const f of files) {
    const p = join(top, f)
    if (!existsSync(p)) continue
    const text = await readFile(p, 'utf8').catch(() => '')
    if (/^<{7} |^>{7} /m.test(text)) found.push(f)
  }
  return found
}

/**
 * The checks of a release folder that change nothing: no unfinished merge, no uncommitted changes, no committed
 * conflict markers, not diverged from its branch on GitHub.
 * @param {Context} ctx
 * @param {import('../git.mjs').Git} git
 * @param {string} branch
 */
export async function checkFolder(ctx, git, branch) {
  const upstream = `refs/remotes/origin/${branch}`
  const s = await folderState(git, upstream)
  if (s.mergeHead) {
    throw new ReleaseError(`${s.operation ?? 'a merge'} is not finished in ${git.dir}${s.unmerged.length ? ` (conflicts: ${s.unmerged.join(', ')})` : ''}`, {
      hint: 'resolve the conflicts, commit, and run the command again',
    })
  }
  if (s.tracked.length) throw new ReleaseError(`uncommitted changes in ${git.dir}:\n  ${s.tracked.join('\n  ')}`, { hint: 'commit or discard them' })
  const markers = await conflictMarkers(git)
  if (markers.length) throw new ReleaseError(`conflict markers are committed in:\n  ${markers.join('\n  ')}`, { hint: 'fix the files and commit' })
  const remote = await ctx.gh.branchSha(branch)
  const head = /** @type {string} */ (await git.commitOf('HEAD'))
  if (remote && remote !== head) {
    if (!(await git.hasObject(remote))) await git.fetch()
    if (!(await git.isAncestor(head, remote)) && !(await git.isAncestor(remote, head))) {
      throw new ReleaseError(`${branch} and its branch on GitHub have diverged`, { hint: `pull the changes of ${branch} (git pull) and run the command again` })
    }
  }
  return { remote, head }
}

/**
 * The checks of a release folder, then a fast-forward to the commits on GitHub; nothing is pushed.
 * @param {Context} ctx
 * @param {import('../git.mjs').Git} git
 * @param {string} branch
 * @returns {Promise<string | null>} the head of the branch on GitHub
 */
export async function fastForward(ctx, git, branch) {
  const { remote, head } = await checkFolder(ctx, git, branch)
  if (remote && remote !== head && (await git.isAncestor(head, remote))) {
    if (!(await git.mergeFfOnly(remote))) throw new ReleaseError(`could not fast-forward ${branch} to GitHub`)
    ctx.ui.step(`fast-forwarded ${branch} to the commits on GitHub`)
    // The commits from GitHub are checked too (conflict markers).
    await checkFolder(ctx, git, branch)
  }
  return remote
}

/**
 * The checks of a release folder before anything changes; fast-forwards when possible and pushes local commits.
 * @param {Context} ctx
 * @param {import('../git.mjs').Git} git
 * @param {string} branch
 */
export async function prepareFolder(ctx, git, branch) {
  const remote = await fastForward(ctx, git, branch)
  const now = /** @type {string} */ (await git.commitOf('HEAD'))
  if (remote !== now) {
    await git.push([`${now}:refs/heads/${branch}`], { description: `push ${branch}` })
    await git.fetch()
  }
  return now
}

/**
 * The branch is checked out in the main folder (switched there by hand): that folder is never removed.
 * @param {Context} ctx
 * @param {{ worktree: string | null }} b
 */
export function inMainFolder(ctx, b) {
  return !!b.worktree && resolve(b.worktree) === resolve(ctx.mainDir)
}

/**
 * The files `worktree.copy` puts into release folders.
 * @param {Context} ctx
 */
export function copiesOf(ctx) {
  return { paths: ctx.settings.worktreeCopy ?? [], mainDir: ctx.mainDir }
}

/**
 * Changelog files of a directory at a commit.
 * @param {import('../git.mjs').Git} git
 * @param {string} ref
 * @param {string} dir
 */
export async function changelogFiles(git, ref, dir) {
  const out = []
  for (const name of await git.lsDir(ref, dir)) {
    if (!name.endsWith('.md')) continue
    const text = await git.show(ref, `${dir}/${name}`)
    if (text !== null) out.push({ name, text })
  }
  return out
}

/**
 * Changelog files of a directory in a working tree.
 * @param {string} root
 * @param {string} dir
 */
export async function changelogFilesOnDisk(root, dir) {
  const out = []
  let names = []
  try {
    names = await readdir(join(root, dir))
  } catch {
    return out
  }
  for (const name of names) {
    if (!name.endsWith('.md')) continue
    out.push({ name, text: await readFile(join(root, dir, name), 'utf8') })
  }
  return out
}

/**
 * Checks a changelog: final needs content, a prerelease only warns.
 * @param {Context} ctx
 * @param {string | null} text
 * @param {string} path
 * @param {'final' | 'prerelease'} kind
 */
export function checkChangelog(ctx, text, path, kind) {
  const ok = text !== null && hasContent(text)
  if (ok) return true
  if (kind === 'final') throw new ReleaseError(`${path} ${text === null ? 'is missing' : 'has nothing but headings'}`, { hint: 'write the changelog, commit and push' })
  ctx.ui.warn(`${path} ${text === null ? 'is missing' : 'has nothing but headings'}; the GitHub Release gets no link to it`)
  return false
}

/**
 * The commit to tag must contain the release workflow and must not skip the run.
 * @param {Context} ctx
 * @param {Project} project
 * @param {string} commit
 */
export async function checkTaggable(ctx, project, commit) {
  if (!(await project.hasStub(commit))) {
    throw new ReleaseError(`${commit.slice(0, 12)} does not contain the release workflow of the tool`, { hint: 'merge main into the branch first (never into a hotfix branch)' })
  }
  await checkWorkflowEnabled(ctx)
  const info = await ctx.git.commitInfo(commit)
  if (skipsCi(info.message)) {
    throw new ReleaseError(`the message of ${commit.slice(0, 12)} contains a marker that skips the release run ([skip ci], skip-checks: true, …)`, {
      hint: 'add a commit without it',
    })
  }
}

/**
 * The release workflow is enabled on GitHub: a tag of a disabled one never gets a run.
 * @param {Context} ctx
 */
export async function checkWorkflowEnabled(ctx) {
  const state = await ctx.gh.workflowState(ctx.settings.releaseWorkflow)
  // Only a disabled workflow stops: "deleted" is what GitHub may keep after main was rewritten, while a tag still
  // runs the workflow of its commit.
  if (state !== null && state.startsWith('disabled')) {
    throw new ReleaseError(`the release workflow ${ctx.settings.releaseWorkflow} is ${state} on GitHub; no tag would get a run`, {
      hint: `enable it (Actions → ${ctx.settings.releaseWorkflow} → Enable workflow) and run the command again`,
    })
  }
}

/**
 * Merges origin/main into the release folder, resolving conflicts on the version and in the changelog index.
 * @param {Context} ctx
 * @param {import('../git.mjs').Git} git
 * @param {string} version
 * @param {string} branch
 * @returns {Promise<boolean>} whether a merge commit was made
 */
export async function mergeMain(ctx, git, version, branch) {
  if (await git.isAncestor(MAIN, 'HEAD')) return false
  const build = await buildSettingsAt(ctx, /** @type {string} */ (await git.commitOf('HEAD')))
  const r = await git.merge(MAIN, `Merge main into ${branch}`)
  if (!r.clean) {
    const left = []
    for (const file of r.conflicts) {
      const stages = { base: await git.stage(file, 1), ours: await git.stage(file, 2), theirs: await git.stage(file, 3) }
      let resolved = null
      if (VERSION_FILES.includes(file)) resolved = await resolveVersionConflict(stages, version)
      else if (build.changelogIndex && file === build.changelogIndex) {
        const files = await changelogFilesOnDisk(git.dir, build.changelogDir)
        resolved = await resolveIndexConflict(stages, indexLines(releasedEntries(files), build.changelogIndex, build.changelogDir))
      }
      if (resolved === null) {
        left.push(file)
        continue
      }
      await writeFile(join(git.dir, file), resolved)
      await git.add([file])
    }
    if (left.length) {
      throw new ReleaseError(`merging main into ${branch} left conflicts in:\n  ${left.join('\n  ')}`, {
        hint: `resolve them in ${git.dir}, commit, and run the command again`,
      })
    }
    await git.commit(`Merge main into ${branch}`)
  }
  ctx.ui.step(`merged main into ${branch}`)
  return true
}

/**
 * The final commit: version in package.json (and npm lockfiles), date in the changelog header and the index.
 * Makes no commit when everything is already in place.
 * @param {Context} ctx
 * @param {import('../git.mjs').Git} git
 * @param {string} version
 * @returns {Promise<boolean>}
 */
export async function finalCommit(ctx, git, version) {
  const root = git.dir
  const build = await buildSettingsAt(ctx, /** @type {string} */ (await git.commitOf('HEAD')))
  const pkgPath = join(root, 'package.json')
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
  const pm = detectPackageManager(pkg, (p) => existsSync(join(root, p)))
  if (pkg.version !== version || (pm.name === 'npm' && (await lockfileVersionDiffers(root, version)))) {
    git.mutate(`set the version ${version} in package.json`)
    if (pm.name === 'npm') await run('npm', npmVersionArgs(version), { cwd: root })
    else await writeFile(pkgPath, setRootVersion(await readFile(pkgPath, 'utf8'), version))
  }
  const changelogPath = `${build.changelogDir}/${version}.md`
  const text = await readFile(join(root, changelogPath), 'utf8')
  const header = parseHeader(text)
  if (!header || header.version !== version) throw new ReleaseError(`${changelogPath} has no header "${version} — unreleased"`)
  if (!header.date) {
    git.mutate(`set the date in ${changelogPath}`)
    const date = isoDate(await ctx.gh.serverTime())
    await writeFile(join(root, changelogPath), setReleaseDate(text, version, date))
  }
  if (build.changelogIndex) {
    const indexPath = join(root, build.changelogIndex)
    const current = existsSync(indexPath) ? await readFile(indexPath, 'utf8') : '# Changelog\n'
    const files = await changelogFilesOnDisk(root, build.changelogDir)
    const next = rebuildIndex(current, releasedEntries(files), build.changelogIndex, build.changelogDir)
    if (next !== current) {
      git.mutate(`update ${build.changelogIndex}`)
      await writeFile(indexPath, next)
    }
  }
  const st = await git.status()
  // A new index file is untracked: it is part of the final commit as well.
  const files = [...st.tracked, ...st.untracked.filter((f) => f === build.changelogIndex)]
  if (!files.length) return false
  await git.add(files)
  await git.commit(`release: ${version}`)
  ctx.checkpoint('final-commit')
  ctx.ui.step(`final commit release: ${version}`)
  return true
}

/**
 * @param {string} root
 * @param {string} version
 */
async function lockfileVersionDiffers(root, version) {
  for (const f of ['package-lock.json', 'npm-shrinkwrap.json']) {
    const p = join(root, f)
    if (!existsSync(p)) continue
    const lock = JSON.parse(await readFile(p, 'utf8'))
    if (lock.version !== version || (lock.packages?.[''] && lock.packages[''].version !== version)) return true
  }
  return false
}

/**
 * The version in package.json of main.
 * @param {Context} ctx
 */
export async function mainVersion(ctx) {
  const text = await ctx.git.show(MAIN, 'package.json')
  return text ? (JSON.parse(text).version ?? null) : null
}

/**
 * "Unreleased version in main": the version of main is not released and a release pull request from
 * release/<version> is merged into main.
 * @param {Context} ctx
 * @param {Set<string>} released
 */
export async function unreleasedInMain(ctx, released) {
  const v = await mainVersion(ctx)
  if (!v || !semver.isStable(v) || released.has(v)) return null
  const pulls = await ctx.gh.pulls({ head: `release/${v}`, base: 'main', state: 'closed' })
  for (const p of pulls) {
    // Only a merge that is in main now (not one of an earlier main, for example a sandbox reset).
    if (p.state === 'merged' && p.mergeCommit && (await ctx.git.hasObject(p.mergeCommit)) && (await ctx.git.isAncestor(p.mergeCommit, MAIN))) return { version: v, pr: p }
  }
  return null
}

/**
 * "Released but not merged": the last released stable version's tagged commit is not in main (not during bootstrap).
 * @param {Context} ctx
 * @param {Project} project
 * @param {Set<string>} released
 * @param {boolean} bootstrap
 */
export async function releasedUnmerged(ctx, project, released, bootstrap) {
  if (bootstrap) return null
  const last = lastStable(released)
  if (!last) return null
  const tag = await ctx.gh.tag(last)
  if (!tag) return { version: last, tag: null }
  if (!(await ctx.git.hasObject(tag.commit))) await ctx.git.fetch()
  if (await ctx.git.isAncestor(tag.commit, MAIN)) return null
  return { version: last, tag }
}

/**
 * Open pull requests into a branch other than the release pull request: offers to retarget or close them.
 * @param {Context} ctx
 * @param {string} branch
 * @param {number | null} releasePr
 * @param {string[]} otherBranches open release branches to retarget to
 */
export async function handlePullsInto(ctx, branch, releasePr, otherBranches) {
  const pulls = (await ctx.gh.pulls({ base: branch, state: 'open' })).filter((p) => p.number !== releasePr)
  for (const p of pulls) {
    const choices = [
      ...otherBranches.map((b) => ({ label: `retarget to ${b}`, value: { base: b }, key: b })),
      { label: 'close it', value: { close: true }, key: 'close' },
      { label: 'stop here', value: null, key: 'stop' },
    ]
    const a = await ctx.ui.select(`Pull request #${p.number} "${p.title}" targets ${branch} (${p.url}).`, choices, { id: 'openPrs' })
    if (!a) throw new ReleaseError(`pull request #${p.number} still targets ${branch}`, { hint: 'merge, retarget or close it, then run the command again' })
    if (a.base) await ctx.gh.updatePull(p.number, { base: a.base })
    else {
      await ctx.gh.comment(p.number, `Closed by release-tools: ${branch} is being finished or cancelled.`)
      await ctx.gh.updatePull(p.number, { state: 'closed' })
    }
  }
}

/**
 * The pull request still merges `head` into `base`: GitHub lets anyone change the base, and a merge goes to the
 * current one.
 * @param {import('../github.mjs').PullInfo} p
 * @param {{ head: string, base?: string }} o
 */
export function checkPullTarget(p, o) {
  const base = o.base ?? 'main'
  if (p.baseRef !== base || p.headRef !== o.head) {
    throw new ReleaseError(`${p.url} now merges ${p.headRef} into ${p.baseRef}, not ${o.head} into ${base}`, {
      hint: `change it back to ${o.head} → ${base} (or close it) and run the command again`,
    })
  }
}

/**
 * Merges a pull request after checking again what it merges into what.
 * @param {Context} ctx
 * @param {number} number
 * @param {{ sha: string, title: string, head: string, base?: string }} o
 */
export async function mergeChecked(ctx, number, o) {
  checkPullTarget(await ctx.gh.pull(number), o)
  return ctx.gh.mergePull(number, { sha: o.sha, title: o.title })
}

/**
 * Waits until a pull request may be merged by the repository's rules; offers a bypass only when just the
 * approval is missing and the user may bypass.
 * @param {Context} ctx
 * @param {number} number
 * @param {{ head: string, base?: string, allowBypass?: boolean, expectHead?: string, bypassConfirmed?: boolean }} options head, base:
 *   the branches the pull request must merge (base main by default); bypassConfirmed: the bypass was confirmed for
 *   this release before its tag (merge after publishing without asking again)
 * @returns {Promise<{ state: 'mergeable', pull: import('../github.mjs').PullInfo, bypassedBy: string | null } | { state: 'behind' | 'closed' | 'merged' | 'head-changed', pull: import('../github.mjs').PullInfo }>}
 */
export async function waitMergeable(ctx, number, options) {
  let asked = false
  let shown = ''
  for (;;) {
    const p = await ctx.gh.pull(number)
    if (p.state === 'merged') return { state: 'merged', pull: p }
    if (p.state === 'closed') return { state: 'closed', pull: p }
    checkPullTarget(p, options)
    if (options.expectHead && p.headSha !== options.expectHead) return { state: 'head-changed', pull: p }
    const s = p.mergeStateStatus
    if (s === 'CLEAN' || s === 'HAS_HOOKS' || s === 'UNSTABLE') return { state: 'mergeable', pull: p, bypassedBy: null }
    if (s === 'BEHIND' || s === 'DIRTY') return { state: 'behind', pull: p }
    let text
    // The bypass is offered only when just the approval is missing.
    if (s === 'BLOCKED' && p.reviewDecision === 'REVIEW_REQUIRED') {
      if (options.bypassConfirmed && (await ctx.gh.canBypass(number))) return { state: 'mergeable', pull: p, bypassedBy: ctx.login }
      if (options.allowBypass !== false && !asked && (await ctx.gh.canBypass(number))) {
        asked = true
        if (await ctx.ui.confirm(`${p.url} is not approved yet. Release and merge it without the approval (bypass)?`, { default: false, id: 'bypass' })) {
          return { state: 'mergeable', pull: p, bypassedBy: ctx.login }
        }
      }
      text = `waiting for the approval of ${p.url}`
    } else if (s === 'BLOCKED' && p.reviewDecision === 'CHANGES_REQUESTED') {
      text = `changes are requested in ${p.url}; waiting`
    } else if (s === 'BLOCKED') {
      text = `${p.url} is blocked by the rules of the repository (for example an extra approval for unattributed changes); waiting`
    } else if (s === 'DRAFT') {
      text = `${p.url} is a draft; mark it ready for review`
    } else {
      text = `waiting until ${p.url} can be merged (${s})`
    }
    if (text !== shown) ctx.ui.status(text)
    shown = text
    await sleep(pollMs(20000))
  }
}

/**
 * @param {Context} ctx
 * @param {string} branch
 */
export function folderFor(ctx, branch) {
  return releaseFolder(ctx, branch)
}

/**
 * Lists commits of a range as lines.
 * @param {import('../git.mjs').Git} git
 * @param {string} range
 */
export async function commitLines(git, range) {
  return (await git.log(range)).map((c) => `  ${c.sha.slice(0, 12)} ${c.subject}`)
}

/**
 * Whether the version is taken: released, a tag (any tag) or a branch on GitHub.
 * @param {Context} ctx
 * @param {Project} project
 * @param {string} version
 */
export async function versionTaken(ctx, project, version) {
  if (await project.isReleased(version)) return `${version} is already released`
  if (await ctx.gh.tag(version)) return `the tag ${version} already exists`
  return null
}

