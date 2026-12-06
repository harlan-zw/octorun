import type { ReviewFindingProposal } from '../src/protocol.ts'
import { describe, expect, it } from 'vitest'
import {
  commitLink,
  extractBlockingSummaries,
  extractFindingFingerprints,
  findingFingerprint,
  findingLocation,
  FOLLOW_UP_FLOOR,
  formatFindingMarker,
  formatOverviewMarker,
  formatReviewedShaMarker,
  formatReviewFooter,
  GITHUB_BODY_LIMIT,
  plural,
  renderCanonicalReviewComment,
  renderInlineFindingComment,
  renderLegacyReviewComment,
  renderResolvedFindingHeader,
  statusLine,
} from '../src/review-format.ts'

const REPO = 'harlan-zw/pulld'
const SHA = '186f9b7c4d2e8a9b0c1d2e3f4a5b6c7d8e9f0a1b'

function assertNoForbiddenDashes(rendered: string): void {
  expect(rendered).not.toContain('\u2014')
  expect(rendered).not.toContain('\u2013')
  expect(rendered).not.toMatch(/ - /)
}

describe('review-format helpers', () => {
  it('formats statusLine and plural consistently', () => {
    expect(statusLine('ready', 'Ready')).toBe('🟢 **Ready**')
    expect(statusLine('ready', 'Ready', '2 follow-ups')).toBe('🟢 **Ready** · 2 follow-ups')
    expect(statusLine('act', 'Blocked', '1 issue to fix before merge')).toBe('🟠 **Blocked** · 1 issue to fix before merge')
    expect(statusLine('work', 'Review')).toBe('⚪ **Review**')
    expect(statusLine('done', 'Merged')).toBe('🟣 **Merged**')
    expect(plural(1, 'issue')).toBe('1 issue')
    expect(plural(2, 'issue')).toBe('2 issues')
    expect(plural(1, 'follow-up')).toBe('1 follow-up')
    expect(plural(3, 'follow-up')).toBe('3 follow-ups')
  })

  it('builds validated commit links and finding permalinks, rejecting unsafe paths', () => {
    expect(commitLink(REPO, SHA)).toBe(`[\`186f9b7\`](https://github.com/harlan-zw/pulld/commit/${SHA})`)
    expect(commitLink('bad repo', SHA)).toBe('`186f9b7`')
    expect(commitLink(REPO, 'not-a-sha')).toBe('`not-a-s`')

    expect(findingLocation(REPO, SHA, 'src/action.ts', 292)).toBe(
      `[\`action.ts:292\`](https://github.com/harlan-zw/pulld/blob/${SHA}/src/action.ts#L292)`,
    )
    expect(findingLocation(REPO, SHA, 'src/my file (1).ts', 7)).toBe(
      `[\`my file (1).ts:7\`](https://github.com/harlan-zw/pulld/blob/${SHA}/src/my%20file%20%281%29.ts#L7)`,
    )
    expect(findingLocation(REPO, SHA, '../etc/passwd', 1)).toBe('')
    expect(findingLocation(REPO, SHA, '/abs/path.ts', 1)).toBe('')
    expect(findingLocation(REPO, SHA, 'src\\win.ts', 1)).toBe('')
    expect(findingLocation(REPO, SHA, 'src/bad\u0000file.ts', 1)).toBe('')
  })

  it('computes a stable 64-char sha256 fingerprint independent of line shifts', () => {
    const fp1 = findingFingerprint({ path: 'src/action.ts', summary: 'Untrusted bot comments can steer runs' })
    const fp2 = findingFingerprint({ path: ' src/action.ts ', summary: '  untrusted bot comments can steer runs  ' })
    const fp3 = findingFingerprint({ path: 'src/other.ts', summary: 'Untrusted bot comments can steer runs' })

    expect(fp1).toMatch(/^[a-f0-9]{64}$/)
    expect(fp1).toBe(fp2)
    expect(fp1).not.toBe(fp3)
    expect(extractFindingFingerprints(`${formatFindingMarker(fp1)}\nbody`)).toEqual([fp1])
  })

  it('formats subtle footer and cleans disclosure wrappers', () => {
    expect(formatReviewFooter({ backend: 'claude' })).toBe(
      '<sub>pulld automated review · `claude` · a person merges</sub>',
    )
    expect(formatReviewFooter({
      disclosure: '<sub>_Automated by harlan-github-agent[bot]_</sub>',
      backend: 'codex',
      model: 'o3',
    })).toBe('<sub>Automated by harlan-github-agent[bot] · `codex` · `o3` · a person merges</sub>')
    expect(formatReviewFooter({ includeMergeNote: false })).toBe('<sub>pulld automated review</sub>')
  })
})

describe('renderCanonicalReviewComment', () => {
  it('renders Ready with 0 findings', () => {
    const rendered = renderCanonicalReviewComment({
      repository: REPO,
      headSha: SHA,
      baseRef: 'main',
      prNumber: 47,
      findings: [],
      backend: 'claude',
    })

    const lines = rendered.split('\n')
    expect(lines[0]).toBe(formatOverviewMarker(47))
    expect(lines[1]).toBe(formatReviewedShaMarker(SHA))
    expect(lines[2]).toBe('🟢 **Ready**')
    expect(rendered).toContain(`No issues found in [\`186f9b7\`](https://github.com/harlan-zw/pulld/commit/${SHA}).`)
    expect(rendered).toContain('<sub>pulld automated review · `claude` · a person merges</sub>')
    expect(rendered).not.toContain('<details>')
    assertNoForbiddenDashes(rendered)
  })

  it('renders Ready with grouped follow-ups and hides trivial notes below 40/100', () => {
    const findings: ReviewFindingProposal[] = [
      {
        summary: 'Optional follow-up: Preserve maintainer-added labels on upsert.',
        proof: 'PATCH overwrites labels if existing labels are omitted.',
        fix: 'Optional follow-up: merge existing issue labels before `PATCH`.',
        blocking: false,
        impact: 55,
        path: 'src/publisher.ts',
        line: 688,
        scope: 'change',
      },
      {
        summary: 'Reuse shared HTTP timeout helper',
        proof: 'Timeout constant is duplicated in two modules.',
        fix: 'import the shared helper.',
        blocking: false,
        impact: 42,
        path: 'src/action.ts',
        line: 237,
        scope: 'existing',
      },
      {
        summary: 'Consider documenting retry cap',
        proof: 'Not obvious without reading the source.',
        blocking: false,
        impact: 40,
        scope: 'unknown',
      },
      {
        summary: 'Nit one',
        proof: 'Small style nit.',
        blocking: false,
        impact: FOLLOW_UP_FLOOR - 1,
        path: 'src/action.ts',
        line: 10,
        scope: 'change',
      },
      {
        summary: 'Nit two',
        proof: 'Another small nit.',
        blocking: false,
        impact: 15,
        scope: 'change',
      },
    ]

    const rendered = renderCanonicalReviewComment({
      repository: REPO,
      headSha: SHA,
      baseRef: 'main',
      prNumber: 47,
      findings,
      backend: 'claude',
    })

    expect(rendered).toContain('🟢 **Ready** · 3 follow-ups')
    expect(rendered).toContain(`No blocking issues found in [\`186f9b7\`](https://github.com/harlan-zw/pulld/commit/${SHA}).`)
    expect(rendered).toContain('<details><summary><b>3 follow-ups</b> · none block merge</summary>')
    expect(rendered).toContain('**In this change.**')
    expect(rendered).toContain('**Already in `main`.**')
    expect(rendered).toContain('**Not matched to the diff.**')
    expect(rendered).toContain(
      `- \`55\` Preserve maintainer-added labels on upsert · [\`publisher.ts:688\`](https://github.com/harlan-zw/pulld/blob/${SHA}/src/publisher.ts#L688)\n  Fix: merge existing issue labels before \`PATCH\`.`,
    )
    expect(rendered).not.toContain('Nit one')
    expect(rendered).not.toContain('Nit two')
    expect(rendered).toContain('<sub>2 notes below 40/100 not shown.</sub>')
    assertNoForbiddenDashes(rendered)
  })

  it('renders Blocked with numbered 2-line blocking rows, fixed rows, and escaped continuation lines', () => {
    const findings: ReviewFindingProposal[] = [
      {
        summary: 'Untrusted bot comments can steer scheduled runs.',
        proof: 'State comment loader accepts bot comments.',
        fix: 'restrict state comments to maintainers.',
        blocking: true,
        impact: 90,
        path: 'src/action.ts',
        line: 292,
        scope: 'change',
      },
      {
        summary: 'Missing bounds check on pagination',
        proof: 'Loop runs without upper bound.',
        fix: '# cap pagination at 10 pages.',
        blocking: true,
        impact: 75,
        scope: 'change',
      },
    ]

    const rendered = renderCanonicalReviewComment({
      repository: REPO,
      headSha: SHA,
      baseRef: 'main',
      prNumber: 47,
      findings,
      previousFixedSummaries: ['Reject forged state markers.'],
      summaryNote: 'Two security gaps need fixes before merge.',
      backend: 'claude',
    })

    expect(rendered).toContain('🟠 **Blocked** · 2 issues to fix before merge')
    expect(rendered).toContain(
      `1. **Untrusted bot comments can steer scheduled runs** \`90/100\`  \n   [\`action.ts:292\`](https://github.com/harlan-zw/pulld/blob/${SHA}/src/action.ts#L292) · Fix: restrict state comments to maintainers.`,
    )
    expect(rendered).toContain('2. **Missing bounds check on pagination** `75/100`  \n   Fix: # cap pagination at 10 pages.')
    expect(rendered).toContain('- ~~Reject forged state markers~~ fixed')
    expect(rendered).toContain('Two security gaps need fixes before merge.')
    expect(rendered).not.toContain('No blocking issues found')
    expect(extractBlockingSummaries(rendered)).toEqual([
      'Untrusted bot comments can steer scheduled runs',
      'Missing bounds check on pagination',
    ])
    expect(findingLocation(REPO, SHA, 'src/old.ts', 12, 'LEFT')).toBe('`old.ts:12` (base)')
    assertNoForbiddenDashes(rendered)
  })

  it('truncates follow-ups within GitHub body limit strictly under 65,536 chars', () => {
    const findings: ReviewFindingProposal[] = Array.from({ length: 100 }, (_, i) => ({
      summary: `Follow-up finding number ${i + 1} with a descriptive title`,
      proof: 'P'.repeat(900),
      fix: `Fix detail ${'x'.repeat(750)}`,
      blocking: false,
      impact: 60,
      path: `src/module-${i}.ts`,
      line: i + 1,
      scope: 'change' as const,
    }))

    const rendered = renderCanonicalReviewComment({
      repository: REPO,
      headSha: SHA,
      baseRef: 'main',
      prNumber: 47,
      findings,
      backend: 'claude',
    })

    expect(rendered.length).toBeLessThan(GITHUB_BODY_LIMIT)
    expect(rendered).toContain('<sub>pulld automated review · `claude` · a person merges</sub>')
    assertNoForbiddenDashes(rendered)
  })
})

describe('renderInlineFindingComment & renderResolvedFindingHeader & renderLegacyReviewComment', () => {
  it('renders blocking and advisory inline cards with safe suggestion handling', () => {
    const blockingFinding: ReviewFindingProposal = {
      summary: 'Restrict state comments to maintainers.',
      proof: 'Untrusted bot comments are currently loaded into scheduled runs.',
      fix: 'Use `isTrustedMaintainerAuthor` when filtering comments.',
      blocking: true,
      impact: 90,
      path: 'src/action.ts',
      line: 292,
      suggestion: 'if (!isTrustedMaintainerAuthor(commentObj))\n  continue',
    }

    const card = renderInlineFindingComment(blockingFinding, { headSha: SHA })
    const fp = findingFingerprint(blockingFinding)

    expect(card).toContain(formatFindingMarker(fp))
    expect(card).toContain(formatReviewedShaMarker(SHA))
    expect(card).toContain('🟠 **Restrict state comments to maintainers** · `90/100` · blocks merge')
    expect(card).toContain('Untrusted bot comments are currently loaded into scheduled runs.')
    expect(card).toContain('**Fix:** Use `isTrustedMaintainerAuthor` when filtering comments.')
    expect(card).toContain('```suggestion\nif (!isTrustedMaintainerAuthor(commentObj))\n  continue\n```')
    expect(card.endsWith('<sub>pulld automated review</sub>')).toBe(true)
    assertNoForbiddenDashes(card)

    const advisoryFinding: ReviewFindingProposal = {
      summary: 'Simplify label merge',
      proof: 'Existing labels can be merged in one pass.',
      blocking: false,
      impact: 50,
      path: 'src/publisher.ts',
      line: 720,
      suggestion: 'unsafe ``` backticks',
    }
    const advisoryCard = renderInlineFindingComment(advisoryFinding)
    expect(advisoryCard).toContain('⚪ **Simplify label merge** · `50/100` · does not block merge')
    expect(advisoryCard).not.toContain('```suggestion')
    assertNoForbiddenDashes(advisoryCard)
  })

  it('renders resolved finding header and legacy canonical wrapper without forbidden dashes', () => {
    const resolved = renderResolvedFindingHeader(REPO, SHA)
    expect(resolved).toBe(`🟢 **Fixed in [\`186f9b7\`](https://github.com/harlan-zw/pulld/commit/${SHA})**`)
    assertNoForbiddenDashes(resolved)

    const legacy = renderLegacyReviewComment({
      repository: REPO,
      headSha: SHA,
      prNumber: 12,
      event: 'REQUEST_CHANGES',
      body: 'Please fix the null dereference in parser.',
      comments: [{ path: 'src/parser.ts', line: 18, body: 'Guard undefined input.' }],
      backend: 'claude',
    })
    expect(legacy).toContain(formatOverviewMarker(12))
    expect(legacy).toContain(`🟠 **Changes needed** · [\`186f9b7\`](https://github.com/harlan-zw/pulld/commit/${SHA})`)
    expect(legacy).toContain('Please fix the null dereference in parser.')
    expect(legacy).toContain('<sub>pulld automated review · `claude` · a person merges</sub>')
    assertNoForbiddenDashes(legacy)
  })
})
