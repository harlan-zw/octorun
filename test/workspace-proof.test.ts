import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { createReviewProofRunner, redactProofOutput } from '../src/review-proof.ts'
import { createWorkspaceReviewTools, prepareGitWorktree, reviewReadFile, reviewSearchCode, verifyWorkspaceClean } from '../src/workspace.ts'

const execute = promisify(execFile)
const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function createTempRepo(): Promise<{ repoPath: string, headSha: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'octorun-repo-'))
  dirs.push(dir)
  await execute('git', ['init', '-b', 'main'], { cwd: dir })
  await execute('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
  await execute('git', ['config', 'user.name', 'Test'], { cwd: dir })
  await mkdir(join(dir, 'src'), { recursive: true })
  await writeFile(join(dir, 'src/parser.ts'), 'export function add(a: number, b: number): number {\n  return a + b\n}\n', 'utf8')
  await writeFile(join(dir, 'src/binary.bin'), Buffer.from([0, 1, 2, 3]))
  await execute('git', ['add', '-A'], { cwd: dir })
  await execute('git', ['commit', '-m', 'init'], { cwd: dir })
  const head = await execute('git', ['rev-parse', 'HEAD'], { cwd: dir })
  return { repoPath: dir, headSha: head.stdout.trim() }
}

describe('workspace read/search tools and sandboxed proof execution', () => {
  it('prepares a detached git worktree, enforces path containment, and verifies cleanliness', async () => {
    const { repoPath, headSha } = await createTempRepo()
    const outside = join(tmpdir(), `octorun-outside-${Date.now()}.txt`)
    await writeFile(outside, 'secret-outside-data', 'utf8')
    dirs.push(outside)

    const prepared = await prepareGitWorktree({ repositoryPath: repoPath, commitSha: headSha, readOnly: true })
    expect(prepared._tag).toBe('Ok')
    if (prepared._tag !== 'Ok')
      return
    try {
      await symlink(outside, join(prepared.value.path, 'escape.txt'))
      const read = await reviewReadFile(prepared.value.path, { path: 'src/parser.ts', startLine: 1, maxLines: 10 })
      expect(read._tag).toBe('Ok')
      if (read._tag === 'Ok')
        expect(read.value.content).toContain('return a + b')

      expect((await reviewReadFile(prepared.value.path, { path: '../outside.txt' }))._tag).toBe('Err')
      expect((await reviewReadFile(prepared.value.path, { path: '.git/HEAD' }))._tag).toBe('Err')
      expect((await reviewReadFile(prepared.value.path, { path: 'escape.txt' }))._tag).toBe('Err')
      expect((await reviewReadFile(prepared.value.path, { path: 'src/binary.bin' }))._tag).toBe('Err')

      const search = await reviewSearchCode(prepared.value.path, { query: 'return a + b' })
      expect(search._tag).toBe('Ok')
      if (search._tag === 'Ok')
        expect(search.value.matches).toEqual([{ path: 'src/parser.ts', line: 2, text: '  return a + b' }])

      // Untracked symlink makes workspace dirty.
      expect((await verifyWorkspaceClean(prepared.value.path))._tag).toBe('Err')
      await rm(join(prepared.value.path, 'escape.txt'))
      expect((await verifyWorkspaceClean(prepared.value.path))._tag).toBe('Ok')
    }
    finally {
      await prepared.value.cleanup()
    }
  })

  it('executes one bounded Node permission proof, blocks writes, and enforces single-shot limit', async () => {
    const { repoPath, headSha } = await createTempRepo()
    const prepared = await prepareGitWorktree({ repositoryPath: repoPath, commitSha: headSha, readOnly: true })
    expect(prepared._tag).toBe('Ok')
    if (prepared._tag !== 'Ok')
      return
    try {
      const runner = createReviewProofRunner({ workspace: prepared.value.path, mode: 'node-permission' })
      const passed = await runner.run(`import { add } from ${JSON.stringify(join(prepared.value.path, 'src/parser.ts'))}\nif (add(2, 3) !== 5) throw new Error('bad')\nconsole.log('proof-ok')\n`)
      expect(passed._tag).toBe('Ok')
      if (passed._tag === 'Ok') {
        expect(passed.value.outcome._tag).toBe('Passed')
        if (passed.value.outcome._tag === 'Passed')
          expect(passed.value.outcome.output).toContain('proof-ok')
      }
      // Second invocation is refused by the single-shot reservation cap.
      const second = await runner.run('console.log(1)')
      expect(second._tag).toBe('Err')

      // Attempting a file write inside node-permission fails cleanly.
      const writeAttempt = createReviewProofRunner({ workspace: prepared.value.path, mode: 'node-permission' })
      const blocked = await writeAttempt.run(`import { writeFileSync } from 'node:fs'\nwriteFileSync('./pwn.txt', 'no')\n`)
      expect(blocked._tag).toBe('Ok')
      if (blocked._tag === 'Ok')
        expect(blocked.value.outcome._tag).toBe('Failed')

      // Tool bundle dispatches review_read cleanly.
      const bundle = createWorkspaceReviewTools({ workspace: prepared.value.path })
      const toolOut = await bundle.onToolCall({ id: 't1', name: 'review_read', arguments: { path: 'src/parser.ts' } })
      expect(toolOut.isError).toBeUndefined()
      expect(toolOut.content).toContain('export function add')
    }
    finally {
      await prepared.value.cleanup()
    }
  })

  it('redacts tokens from proof output and refuses proof execution when mode is off', async () => {
    expect(redactProofOutput('leaked ghp_123456789012345678901234567890')).toBe('leaked [REDACTED]')
    const disabled = createReviewProofRunner({ workspace: tmpdir(), mode: 'off' })
    expect((await disabled.run('console.log(1)'))._tag).toBe('Err')
  })
})
