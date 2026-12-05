import { execFile } from 'node:child_process'
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'

const execFileAsync = promisify(execFile)
const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('standalone bundled dist/action.mjs', () => {
  it('contains only node: imports and executes without node_modules', async () => {
    const bundlePath = resolve(import.meta.dirname, '..', 'dist', 'action.mjs')
    const source = await readFile(bundlePath, 'utf8')

    // Ensure no bare npm package specifiers remain (yaml must be inlined).
    const imports = [...source.matchAll(/\bfrom\s*["']([^"']+)["']/g)]
      .map(match => match[1]!)
      .filter(specifier => !specifier.includes(' '))
    expect(imports.length).toBeGreaterThan(0)
    for (const specifier of imports)
      expect(specifier.startsWith('node:')).toBe(true)

    const isolatedDir = await mkdtemp(join(tmpdir(), 'octorun-action-bundle-'))
    tempDirs.push(isolatedDir)
    const isolatedBundle = join(isolatedDir, 'action.mjs')
    await copyFile(bundlePath, isolatedBundle)

    const result: { code?: number, stderr?: string, stdout?: string } = await execFileAsync(
      process.execPath,
      [isolatedBundle, 'action', '--dry-run'],
      {
        cwd: isolatedDir,
        env: { PATH: process.env.PATH ?? '' },
      },
    ).then(
      output => ({ code: 0, stdout: output.stdout, stderr: output.stderr }),
      (error: { code?: number, stderr?: string, stdout?: string }) => error,
    )

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('octorun action requires GITHUB_TOKEN.')
  })
})
