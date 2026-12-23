import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { podWorkspaceRevision } from './pod-workspace-revision'

describe("a chat pod's view of a workspace", () => {
  let root: string
  let work: string

  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd,
      encoding: 'utf8'
    }).trim()

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pod-revision-'))
    work = join(root, 'work')
    git(root, 'init', '-q', '--bare', 'origin.git')
    git(root, 'clone', '-q', 'origin.git', 'work')
    git(work, 'commit', '-q', '--allow-empty', '-m', 'base')
    git(work, 'push', '-q', 'origin', 'HEAD:base')
    git(work, 'checkout', '-q', '-b', 'feature')
  })

  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('names a new branch whose commits are all on the remote', async () => {
    await expect(podWorkspaceRevision(work)).resolves.toEqual({
      branch: 'feature',
      commit: git(work, 'rev-parse', 'HEAD')
    })
  })

  it('refuses a commit that was never pushed', async () => {
    git(work, 'commit', '-q', '--allow-empty', '-m', 'only here')

    await expect(podWorkspaceRevision(work)).rejects.toThrow('1 commits sin subir')
  })

  it('asks nothing of a project that is not a git checkout', async () => {
    await expect(podWorkspaceRevision(root)).resolves.toEqual({})
  })

  it('refuses changes that are in no commit', async () => {
    writeFileSync(join(work, 'notes.txt'), 'only here')

    await expect(podWorkspaceRevision(work)).rejects.toThrow('1 ficheros con cambios sin guardar')
  })
})
