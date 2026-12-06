import { describe, expect, it } from 'vitest'
import {
  classifyFindingScope,
  detectRevertTarget,
  parseAddedDiffLines,
} from '../src/finding-scope.ts'

describe('parseAddedDiffLines', () => {
  it('records added head line numbers across multiple files and hunks', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      'index 1111111..2222222 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,3 +1,5 @@',
      ' const a = 1',
      '-const oldLine = 2',
      '+const newLine2 = 2',
      '+const newLine3 = 3',
      ' const keep = 4',
      '+const newLine5 = 5',
      '@@ -20 +22,2 @@',
      '-const old20 = true',
      '+const new22 = true',
      '+const new23 = false',
      'diff --git a/src/b.ts b/src/b.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/b.ts',
      '@@ -0,0 +1,2 @@',
      '+export const created = 1',
      '+export const second = 2',
      '\\ No newline at end of file',
    ].join('\n')

    const parsed = parseAddedDiffLines(diff)
    expect([...parsed.keys()]).toEqual(['src/a.ts', 'src/b.ts'])
    expect([...parsed.get('src/a.ts')!]).toEqual([2, 3, 5, 22, 23])
    expect([...parsed.get('src/b.ts')!]).toEqual([1, 2])
  })

  it('handles deleted files, deletion-only touched files, quoted paths, CRLF, and +++ lines in hunks', () => {
    const diff = [
      'diff --git a/src/removed.ts b/src/removed.ts',
      'deleted file mode 100644',
      '--- a/src/removed.ts',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-line1',
      '-line2',
      'diff --git a/src/trim.ts b/src/trim.ts',
      '--- a/src/trim.ts',
      '+++ b/src/trim.ts',
      '@@ -5,2 +5,1 @@',
      ' keep',
      '-removed',
      'diff --git "a/src/my file.ts" "b/src/my file.ts"',
      '--- "a/src/my file.ts"',
      '+++ "b/src/my file.ts"',
      '@@ -1,1 +1,3 @@',
      ' const x = 0',
      '+++x',
      '+++ b/not-a-header',
    ].join('\r\n')

    const parsed = parseAddedDiffLines(diff)
    expect(parsed.has('src/removed.ts')).toBe(false)
    expect(parsed.has('src/trim.ts')).toBe(true)
    expect(parsed.get('src/trim.ts')!.size).toBe(0)
    expect([...parsed.get('src/my file.ts')!]).toEqual([2, 3])
    expect(parseAddedDiffLines('').size).toBe(0)
  })
})

describe('classifyFindingScope', () => {
  const addedLines = parseAddedDiffLines([
    'diff --git a/src/app.ts b/src/app.ts',
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '@@ -10,2 +10,3 @@',
    ' const before = 1',
    '+const added = 2',
    ' const after = 3',
    'diff --git a/src/deletions-only.ts b/src/deletions-only.ts',
    '--- a/src/deletions-only.ts',
    '+++ b/src/deletions-only.ts',
    '@@ -1,2 +1,1 @@',
    ' keep',
    '-gone',
  ].join('\n'))

  it('classifies LEFT findings as change regardless of added line lookup', () => {
    expect(classifyFindingScope({ path: 'src/app.ts', line: 99, side: 'LEFT' }, addedLines)).toBe('change')
    expect(classifyFindingScope({ side: 'LEFT' }, addedLines)).toBe('change')
  })

  it('classifies added lines as change, untouched lines in touched files as existing, and other paths as unknown', () => {
    expect(classifyFindingScope({ path: 'src/app.ts', line: 11, side: 'RIGHT' }, addedLines)).toBe('change')
    expect(classifyFindingScope({ path: './src/app.ts', line: 11 }, addedLines)).toBe('change')
    expect(classifyFindingScope({ path: 'src\\app.ts', line: 11 }, addedLines)).toBe('change')
    expect(classifyFindingScope({ path: 'src/app.ts', line: 10 }, addedLines)).toBe('existing')
    expect(classifyFindingScope({ path: 'src/deletions-only.ts', line: 1 }, addedLines)).toBe('existing')
    expect(classifyFindingScope({ path: 'src/untouched.ts', line: 5 }, addedLines)).toBe('unknown')
  })

  it('returns unknown when path or line is missing or invalid', () => {
    expect(classifyFindingScope({ path: 'src/app.ts' }, addedLines)).toBe('unknown')
    expect(classifyFindingScope({ line: 11 }, addedLines)).toBe('unknown')
    expect(classifyFindingScope({ path: 'src/app.ts', line: 0 }, addedLines)).toBe('unknown')
    expect(classifyFindingScope({ path: 'src/app.ts', line: -3 }, addedLines)).toBe('unknown')
  })
})

describe('detectRevertTarget', () => {
  const SHA = '186f9b7c4d2e8a9b0c1d2e3f4a5b6c7d8e9f0a1b'

  it('detects GitHub Revert PRs with PR number and commit SHA', () => {
    expect(detectRevertTarget(
      'Revert "feat: add cache"',
      'Reverts harlan-zw/pulld#42',
    )).toEqual({ targetPrNumber: 42 })

    expect(detectRevertTarget(
      'Revert "feat: add cache"',
      `Reverts harlan-zw/pulld#42\n\nThis reverts commit ${SHA.toUpperCase()}.`,
    )).toEqual({ targetPrNumber: 42, targetSha: SHA })

    expect(detectRevertTarget(
      'Revert "feat: add cache"',
      'Reverts https://github.com/harlan-zw/pulld/pull/108',
    )).toEqual({ targetPrNumber: 108 })

    expect(detectRevertTarget(
      'Revert "feat: add cache (#77)"',
    )).toEqual({ targetPrNumber: 77 })
  })

  it('detects conventional revert prefixes and standalone git revert bodies', () => {
    expect(detectRevertTarget('revert: undo broken migration')).toEqual({})
    expect(detectRevertTarget(
      'revert(auth): roll back token cache',
      `This reverts commit ${SHA}`,
    )).toEqual({ targetSha: SHA })
    expect(detectRevertTarget(
      'Undo bad deploy',
      `This reverts commit ${SHA}.`,
    )).toEqual({ targetSha: SHA })
  })

  it('returns null for normal PRs that are not reverts', () => {
    expect(detectRevertTarget('feat: add interactive controls')).toBeNull()
    expect(detectRevertTarget('fix: revert button alignment', 'Fixes spacing in toolbar.')).toBeNull()
    expect(detectRevertTarget('chore: bump version', 'Related to #42')).toBeNull()
  })
})
