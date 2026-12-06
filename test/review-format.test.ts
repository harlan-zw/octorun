import type { ReviewFindingProposal } from '../src/protocol.ts'
import { describe, expect, it } from 'vitest'
import { parseActionCheckboxes } from '../src/interactive-controls.ts'
import {
  commitLink,
  extractBlockingSummaries,
  extractDismissedFingerprints,
  extractFindingFingerprints,
  extractFindingSummaryByFingerprint,
  extractReviewedSha,
  extractStatusHeadline,
  findingFingerprint,
  findingLocation,
  FOLLOW_UP_CONFIDENCE_FLOOR,
  formatDismissedMarker,
  formatFindingMarker,
  formatOverviewMarker,
  formatReviewedShaMarker,
  formatReviewFooter,
  formatTriageMarker,
  GITHUB_BODY_LIMIT,
  isListedFollowUpFinding,
  plural,
  renderCanonicalReviewComment,
  renderInlineFindingComment,
  renderIssueTriageComment,
  renderLegacyReviewComment,
  renderResolvedFindingHeader,
  renderResolvedThreadBody,
  statusLine,
} from '../src/review-format.ts'

const REPO = 'harlan-zw/pulld'
const SHA = '186f9b7c4d2e8a9b0c1d2e3f4a5b6c7d8e9f0a1b'

function assertNoForbiddenDashes(rendered: string): void {
  expect(rendered).not.toContain('\u2014')
  expect(rendered).not.toContain('\u2013')
  expect(rendered).not.toMatch(/\S - /)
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
    expect(formatReviewFooter({
      backend: 'claude',
      commands: ['@pulld review', '@pulld repair'],
    })).toBe('<sub>pulld automated review · `claude` · `@pulld review` · `@pulld repair` · a person merges</sub>')
    expect(formatReviewFooter({
      commands: ['  ', '`@pulld review`'],
      includeMergeNote: false,
    })).toBe('<sub>pulld automated review · `@pulld review`</sub>')
    expect(formatReviewFooter({
      backend: 'claude',
      model: 'claude-sonnet-4-6',
      runUrl: 'https://github.com/harlan-zw/pulld/actions/runs/123456789',
      policyUrl: 'https://harlanzw.com/blog/ai-in-open-source',
      commands: ['@pulld review'],
    })).toBe(
      '<sub>pulld automated review · `claude` · `claude-sonnet-4-6` · [run logs](https://github.com/harlan-zw/pulld/actions/runs/123456789) · [AI policy](https://harlanzw.com/blog/ai-in-open-source) · `@pulld review` · a person merges</sub>',
    )
    expect(formatReviewFooter({
      backend: 'claude',
      policyUrl: 'https://harlanzw.com/blog/ai-in-open-source',
      includeMergeNote: false,
    })).toBe(
      '<sub>pulld automated review · `claude` · [AI policy](https://harlanzw.com/blog/ai-in-open-source)</sub>',
    )
    for (const badUrl of [
      'http://github.com/harlan-zw/pulld/actions/runs/1',
      'javascript:alert(1)',
      'https://github.com/harlan-zw/pulld/actions/runs/1 (evil)',
      'https://github.com/harlan-zw/pulld/actions/runs/1[bad]',
      'https://github.com/harlan-zw/pulld/actions/runs/1\nnewline',
      'https://user:pass@github.com/harlan-zw/pulld/actions/runs/1',
    ]) {
      expect(formatReviewFooter({ backend: 'claude', runUrl: badUrl, policyUrl: badUrl }), badUrl).toBe(
        '<sub>pulld automated review · `claude` · a person merges</sub>',
      )
    }
  })

  it('extracts reviewed SHA and concise plain status headline from overview comments', () => {
    const blockedBody = [
      formatOverviewMarker(47),
      formatReviewedShaMarker(SHA.toUpperCase()),
      '🟠 **Blocked** · 2 issues to fix before merge · V80',
    ].join('\n')

    expect(extractReviewedSha(blockedBody)).toBe(SHA)
    expect(extractReviewedSha('<!-- pulld:reviewed-sha:186f9b7 -->')).toBe('186f9b7')
    expect(extractReviewedSha('<!-- pulld:reviewed-sha:123456 -->')).toBeUndefined()
    expect(extractReviewedSha('<!-- pulld:reviewed-sha:nothex123 -->')).toBeUndefined()
    expect(extractReviewedSha('no marker here')).toBeUndefined()

    expect(extractStatusHeadline(blockedBody)).toBe('Blocked · 2 issues to fix before merge · V80')
    expect(extractStatusHeadline([
      '```md',
      '🟢 **Ignored inside fence**',
      '```',
      `🟠 **Changes needed** · [\`186f9b7\`](https://github.com/harlan-zw/pulld/commit/${SHA})`,
    ].join('\n'))).toBe('Changes needed · 186f9b7')
    expect(extractStatusHeadline('Plain comment without status line')).toBeUndefined()
  })

  it('classifies listed follow-ups vs hidden low-priority notes cleanly', () => {
    expect(FOLLOW_UP_CONFIDENCE_FLOOR).toBe(60)
    expect(isListedFollowUpFinding({ severity: 'critical', confidence: 75 })).toBe(false)
    expect(isListedFollowUpFinding({ severity: 'critical', confidence: 74 })).toBe(true)
    expect(isListedFollowUpFinding({ severity: 'high', confidence: 80 })).toBe(false)
    expect(isListedFollowUpFinding({ severity: 'high', confidence: 79 })).toBe(true)
    expect(isListedFollowUpFinding({ severity: 'medium', confidence: 60 })).toBe(true)
    expect(isListedFollowUpFinding({ severity: 'medium', confidence: 59 })).toBe(false)
    expect(isListedFollowUpFinding({ severity: 'low', confidence: 100 })).toBe(false)
  })
})

describe('renderCanonicalReviewComment', () => {
  it('renders Ready with 0 findings and omits V## when worth is not provided', () => {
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
    expect(rendered).not.toMatch(/\bV\d+\b/)
    assertNoForbiddenDashes(rendered)

    const withRunUrl = renderCanonicalReviewComment({
      repository: REPO,
      headSha: SHA,
      baseRef: 'main',
      prNumber: 47,
      findings: [],
      backend: 'claude',
      model: 'claude-opus-5-5',
      runUrl: 'https://github.com/harlan-zw/pulld/actions/runs/987654',
      policyUrl: 'https://harlanzw.com/blog/ai-in-open-source',
    })
    expect(withRunUrl).toContain(
      '<sub>pulld automated review · `claude` · `claude-opus-5-5` · [run logs](https://github.com/harlan-zw/pulld/actions/runs/987654) · [AI policy](https://harlanzw.com/blog/ai-in-open-source) · a person merges</sub>',
    )
    assertNoForbiddenDashes(withRunUrl)
  })

  it('renders Ready with grouped non-advisory follow-ups and hides low or < 60% notes', () => {
    const findings: ReviewFindingProposal[] = [
      {
        summary: 'Optional follow-up: Preserve maintainer-added labels on upsert.',
        proof: 'PATCH overwrites labels if existing labels are omitted.',
        fix: 'Optional follow-up: merge existing issue labels before `PATCH`.',
        severity: 'medium',
        confidence: 75,
        path: 'src/publisher.ts',
        line: 688,
        scope: 'change',
      },
      {
        summary: 'Reuse shared HTTP timeout helper',
        proof: 'Timeout constant is duplicated in two modules.',
        fix: 'import the shared helper.',
        severity: 'medium',
        confidence: 65,
        path: 'src/action.ts',
        line: 237,
        scope: 'existing',
      },
      {
        summary: 'Consider documenting retry cap',
        proof: 'Not obvious without reading the source.',
        severity: 'medium',
        confidence: 60,
        scope: 'unknown',
      },
      {
        summary: 'Low severity nit',
        proof: 'Small style nit.',
        severity: 'low',
        confidence: 95,
        path: 'src/action.ts',
        line: 10,
        scope: 'change',
      },
      {
        summary: 'Speculative medium note',
        proof: 'Weak signal.',
        severity: 'medium',
        confidence: FOLLOW_UP_CONFIDENCE_FLOOR - 1,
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
      `- \`medium · 75%\` Preserve maintainer-added labels on upsert · [\`publisher.ts:688\`](https://github.com/harlan-zw/pulld/blob/${SHA}/src/publisher.ts#L688)\n  Fix: merge existing issue labels before \`PATCH\`.`,
    )
    expect(rendered).not.toContain('Low severity nit')
    expect(rendered).not.toContain('Speculative medium note')
    expect(rendered).toContain('<sub>2 low-priority notes not shown.</sub>')
    assertNoForbiddenDashes(rendered)
  })

  it('enforces exact blocking thresholds: critical >= 75 and high >= 80 block; critical 74 and high 79 do not', () => {
    const borderlineNonBlocking: ReviewFindingProposal[] = [
      {
        summary: 'Borderline critical finding',
        proof: 'Confidence is 74.',
        severity: 'critical',
        confidence: 74,
        path: 'src/a.ts',
        line: 10,
        scope: 'change',
      },
      {
        summary: 'Borderline high finding',
        proof: 'Confidence is 79.',
        severity: 'high',
        confidence: 79,
        path: 'src/b.ts',
        line: 20,
        scope: 'change',
      },
    ]

    const nonBlockingRendered = renderCanonicalReviewComment({
      repository: REPO,
      headSha: SHA,
      prNumber: 47,
      findings: borderlineNonBlocking,
    })

    // high at 79 triggers advisory risk -> Review, not Blocked
    expect(nonBlockingRendered).toContain('⚪ **Review** · 2 follow-ups')
    expect(nonBlockingRendered).not.toContain('🟠 **Blocked**')
    expect(nonBlockingRendered).toContain('- `critical · 74%` Borderline critical finding')
    expect(nonBlockingRendered).toContain('- `high · 79%` Borderline high finding')
    assertNoForbiddenDashes(nonBlockingRendered)

    const borderlineBlocking: ReviewFindingProposal[] = [
      {
        summary: 'Blocking critical finding',
        proof: 'Confidence is 75.',
        severity: 'critical',
        confidence: 75,
        path: 'src/a.ts',
        line: 10,
        scope: 'change',
      },
      {
        summary: 'Blocking high finding',
        proof: 'Confidence is 80.',
        severity: 'high',
        confidence: 80,
        path: 'src/b.ts',
        line: 20,
        scope: 'change',
      },
    ]

    const blockingRendered = renderCanonicalReviewComment({
      repository: REPO,
      headSha: SHA,
      prNumber: 47,
      findings: borderlineBlocking,
    })

    expect(blockingRendered).toContain('🟠 **Blocked** · 2 issues to fix before merge')
    expect(blockingRendered).toContain('1. **Blocking critical finding** `critical · 75%`')
    expect(blockingRendered).toContain('2. **Blocking high finding** `high · 80%`')
    assertNoForbiddenDashes(blockingRendered)
  })

  it('renders Review status on advisory risk (high 60..79 or >= 2 medium >= 80)', () => {
    const twoHighConfMediums: ReviewFindingProposal[] = [
      {
        summary: 'First medium issue',
        proof: 'Checked behavior.',
        severity: 'medium',
        confidence: 80,
        path: 'src/a.ts',
        line: 10,
        scope: 'change',
      },
      {
        summary: 'Second medium issue',
        proof: 'Checked behavior.',
        severity: 'medium',
        confidence: 85,
        path: 'src/b.ts',
        line: 20,
        scope: 'change',
      },
    ]

    const advisoryRendered = renderCanonicalReviewComment({
      repository: REPO,
      headSha: SHA,
      prNumber: 47,
      findings: twoHighConfMediums,
    })
    expect(advisoryRendered).toContain('⚪ **Review** · 2 follow-ups')
    assertNoForbiddenDashes(advisoryRendered)

    // Single medium >= 80 is NOT advisory risk -> stays Ready
    const singleMediumRendered = renderCanonicalReviewComment({
      repository: REPO,
      headSha: SHA,
      prNumber: 47,
      findings: [twoHighConfMediums[0]!],
    })
    expect(singleMediumRendered).toContain('🟢 **Ready** · 1 follow-up')
    assertNoForbiddenDashes(singleMediumRendered)
  })

  it('sorts findings deterministically by severity desc, confidence desc, path asc, line asc', () => {
    const findings: ReviewFindingProposal[] = [
      {
        summary: 'High 90 z.ts:5',
        proof: 'Proof.',
        severity: 'high',
        confidence: 90,
        path: 'src/z.ts',
        line: 5,
      },
      {
        summary: 'High 90 a.ts:20',
        proof: 'Proof.',
        severity: 'high',
        confidence: 90,
        path: 'src/a.ts',
        line: 20,
      },
      {
        summary: 'High 90 a.ts:10',
        proof: 'Proof.',
        severity: 'high',
        confidence: 90,
        path: 'src/a.ts',
        line: 10,
      },
      {
        summary: 'Critical 80 z.ts:99',
        proof: 'Proof.',
        severity: 'critical',
        confidence: 80,
        path: 'src/z.ts',
        line: 99,
      },
      {
        summary: 'Critical 95 z.ts:1',
        proof: 'Proof.',
        severity: 'critical',
        confidence: 95,
        path: 'src/z.ts',
        line: 1,
      },
    ]

    const rendered = renderCanonicalReviewComment({
      repository: REPO,
      headSha: SHA,
      prNumber: 47,
      findings,
    })

    expect(extractBlockingSummaries(rendered)).toEqual([
      'Critical 95 z.ts:1',
      'Critical 80 z.ts:99',
      'High 90 a.ts:10',
      'High 90 a.ts:20',
      'High 90 z.ts:5',
    ])
  })

  it('renders optional V## badge and Dismissal recommended rules from scoring.ts', () => {
    const aligned = renderCanonicalReviewComment({
      repository: REPO,
      headSha: SHA,
      prNumber: 47,
      findings: [],
      worth: 4,
      visionFit: 'Aligned',
    })
    expect(aligned).toContain('🟢 **Ready** · V80')
    assertNoForbiddenDashes(aligned)

    const reconsiderCap = renderCanonicalReviewComment({
      repository: REPO,
      headSha: SHA,
      prNumber: 47,
      findings: [],
      worth: 5,
      visionFit: 'Reconsider',
    })
    expect(reconsiderCap).toContain('🟢 **Ready** · V60')
    assertNoForbiddenDashes(reconsiderCap)

    const misaligned = renderCanonicalReviewComment({
      repository: REPO,
      headSha: SHA,
      prNumber: 47,
      findings: [],
      worth: 4,
      visionFit: 'Misaligned',
    })
    expect(misaligned).toContain('🟠 **Dismissal recommended** · V0')
    expect(misaligned).not.toContain('No issues found')
    assertNoForbiddenDashes(misaligned)

    const wrongPremise = renderCanonicalReviewComment({
      repository: REPO,
      headSha: SHA,
      prNumber: 47,
      findings: [],
      worth: 3,
      scopeFit: 'WrongPremise',
    })
    expect(wrongPremise).toContain('🟠 **Dismissal recommended** · V0')
    assertNoForbiddenDashes(wrongPremise)

    const zeroWorth = renderCanonicalReviewComment({
      repository: REPO,
      headSha: SHA,
      prNumber: 47,
      findings: [],
      worth: 0,
    })
    expect(zeroWorth).toContain('🟠 **Dismissal recommended** · V0')
    assertNoForbiddenDashes(zeroWorth)

    const misalignedWithoutWorth = renderCanonicalReviewComment({
      repository: REPO,
      headSha: SHA,
      prNumber: 47,
      findings: [],
      visionFit: 'Misaligned',
    })
    expect(misalignedWithoutWorth).toContain('🟠 **Dismissal recommended**\n')
    expect(misalignedWithoutWorth).not.toMatch(/\bV0\b/)
    assertNoForbiddenDashes(misalignedWithoutWorth)
  })

  it('renders Blocked with numbered 2-line blocking rows, fixed rows, and escaped continuation lines', () => {
    const findings: ReviewFindingProposal[] = [
      {
        summary: 'Untrusted bot comments can steer scheduled runs.',
        proof: 'State comment loader accepts bot comments.',
        fix: 'restrict state comments to maintainers.',
        severity: 'critical',
        confidence: 90,
        path: 'src/action.ts',
        line: 292,
        scope: 'change',
      },
      {
        summary: 'Missing bounds check on pagination',
        proof: 'Loop runs without upper bound.',
        fix: '# cap pagination at 10 pages.',
        severity: 'high',
        confidence: 85,
        scope: 'change',
      },
    ]

    const rendered = renderCanonicalReviewComment({
      repository: REPO,
      headSha: SHA,
      baseRef: 'main',
      prNumber: 47,
      findings,
      worth: 4,
      previousFixedSummaries: ['Reject forged state markers.'],
      summaryNote: 'Two security gaps need fixes before merge.',
      backend: 'claude',
    })

    expect(rendered).toContain('🟠 **Blocked** · 2 issues to fix before merge · V80')
    expect(rendered).toContain(
      `1. **Untrusted bot comments can steer scheduled runs** \`critical · 90%\`  \n   [\`action.ts:292\`](https://github.com/harlan-zw/pulld/blob/${SHA}/src/action.ts#L292) · Fix: restrict state comments to maintainers.`,
    )
    expect(rendered).toContain('2. **Missing bounds check on pagination** `high · 85%`  \n   Fix: # cap pagination at 10 pages.')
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
      severity: 'medium' as const,
      confidence: 70,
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
      severity: 'critical',
      confidence: 90,
      path: 'src/action.ts',
      line: 292,
      suggestion: 'if (!isTrustedMaintainerAuthor(commentObj))\n  continue',
    }

    const card = renderInlineFindingComment(blockingFinding, { headSha: SHA })
    const fp = findingFingerprint(blockingFinding)

    expect(card).toContain(formatFindingMarker(fp))
    expect(card).toContain(formatReviewedShaMarker(SHA))
    expect(card).toContain('🟠 **Restrict state comments to maintainers** · `critical · 90%` · blocks merge')
    expect(card).toContain('Untrusted bot comments are currently loaded into scheduled runs.')
    expect(card).toContain('**Fix:** Use `isTrustedMaintainerAuthor` when filtering comments.')
    expect(card).toContain('```suggestion\nif (!isTrustedMaintainerAuthor(commentObj))\n  continue\n```')
    expect(card.endsWith('<sub>pulld automated review</sub>')).toBe(true)
    assertNoForbiddenDashes(card)

    const advisoryFinding: ReviewFindingProposal = {
      summary: 'Simplify label merge',
      proof: 'Existing labels can be merged in one pass.',
      severity: 'high',
      confidence: 70,
      path: 'src/publisher.ts',
      line: 720,
      suggestion: 'unsafe ``` backticks',
    }
    const advisoryCard = renderInlineFindingComment(advisoryFinding)
    expect(advisoryCard).toContain('⚪ **Simplify label merge** · `high · 70%` · does not block merge')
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

  it('renders resolved thread body with fixed header, struck-through summary, and no blocks merge', () => {
    const fixSha = '999aaaa1234567890abcdef1234567890abcdef1'
    const blockingFinding: ReviewFindingProposal = {
      summary: 'Restrict state comments to maintainers.',
      proof: 'Untrusted bot comments are loaded into scheduled runs.',
      fix: 'Check maintainer role first.',
      severity: 'critical',
      confidence: 90,
      path: 'src/action.ts',
      line: 292,
    }

    const original = renderInlineFindingComment(blockingFinding, { headSha: SHA })
    const resolved = renderResolvedThreadBody(original, fixSha, REPO)

    expect(resolved).toContain(formatFindingMarker(findingFingerprint(blockingFinding)))
    expect(resolved).toContain(formatReviewedShaMarker(SHA))
    expect(resolved).toContain(`🟢 **Fixed in [\`999aaaa\`](https://github.com/harlan-zw/pulld/commit/${fixSha})**`)
    expect(resolved).toContain('~~Restrict state comments to maintainers~~ · `critical · 90%`')
    expect(resolved).not.toContain('blocks merge')
    expect(resolved).toContain('Untrusted bot comments are loaded into scheduled runs.')
    assertNoForbiddenDashes(resolved)

    // Re-resolving replaces the previous Fixed in header cleanly
    const newerSha = 'aaaa111222333444555666777888999000aaabbb'
    const reResolved = renderResolvedThreadBody(resolved, newerSha, REPO)
    expect(reResolved.match(/Fixed in/g)).toHaveLength(1)
    expect(reResolved).toContain(`🟢 **Fixed in [\`aaaa111\`](https://github.com/harlan-zw/pulld/commit/${newerSha})**`)
    assertNoForbiddenDashes(reResolved)

    // Plain body without markers works cleanly too
    const rawResolved = renderResolvedThreadBody('🟠 **Missing null check** · `high · 85%` · blocks merge\n\nBody.', fixSha)
    expect(rawResolved.startsWith('🟢 **Fixed in `999aaaa`**\n\n~~Missing null check~~ · `high · 85%`')).toBe(true)
    assertNoForbiddenDashes(rawResolved)
  })
})

describe('renderIssueTriageComment', () => {
  it('renders ready triage with worth/ease, summary, collapsed plan, and implement checkbox', () => {
    const rendered = renderIssueTriageComment({
      outcome: 'ready',
      worth: 4,
      ease: 3,
      summary: 'Scoped parser fix with clear test coverage.',
      plan: '1. Update diff parser.\n2. Add regression test.',
      showImplementCheckbox: true,
    })

    expect(rendered).toContain('🟢 **Ready** · worth 4/5 · ease 3/5')
    expect(rendered).toContain('Scoped parser fix with clear test coverage.')
    expect(rendered).toContain('<details><summary><b>Implementation plan</b></summary>')
    expect(rendered).toContain('1. Update diff parser.\n2. Add regression test.')
    expect(rendered).toContain('- [ ] Implement this plan <!-- pulld:action:implement-plan -->')
    expect(rendered.endsWith('<sub>pulld automated review</sub>')).toBe(true)
    expect(parseActionCheckboxes(rendered)).toEqual([
      {
        action: { kind: 'implement-plan' },
        checked: false,
        rawLine: '- [ ] Implement this plan <!-- pulld:action:implement-plan -->',
      },
    ])
    assertNoForbiddenDashes(rendered)
  })

  it('renders needs_info, needs_spec, and duplicate outcomes cleanly without optional fields when omitted', () => {
    const needsInfo = renderIssueTriageComment({
      outcome: 'needs_info',
      summary: 'Need reproduction details before coding.',
      questions: ['Which Node version fails?', 'Can you share a minimal diff?'],
      disclosure: '<sub>Custom bot</sub>',
    })
    expect(needsInfo).toContain('🟠 **Needs info**\n')
    expect(needsInfo).toContain('- Which Node version fails?\n- Can you share a minimal diff?')
    expect(needsInfo).not.toContain('worth')
    expect(needsInfo).not.toContain('<details>')
    expect(needsInfo.endsWith('<sub>Custom bot</sub>')).toBe(true)
    assertNoForbiddenDashes(needsInfo)

    const needsSpec = renderIssueTriageComment({
      outcome: 'needs_spec',
      worth: 5,
    })
    expect(needsSpec).toContain('⚪ **Needs spec** · worth 5/5')
    expect(needsSpec).not.toContain('ease')
    assertNoForbiddenDashes(needsSpec)

    const duplicate = renderIssueTriageComment({
      outcome: 'duplicate',
      duplicateOf: 42,
      runUrl: 'https://github.com/harlan-zw/pulld/actions/runs/555',
      policyUrl: 'https://harlanzw.com/blog/ai-in-open-source',
    })
    expect(duplicate).toContain('⚪ **Duplicate of #42**')
    expect(duplicate.endsWith(
      '<sub>pulld automated review · [run logs](https://github.com/harlan-zw/pulld/actions/runs/555) · [AI policy](https://harlanzw.com/blog/ai-in-open-source)</sub>',
    )).toBe(true)
    assertNoForbiddenDashes(duplicate)
  })
})

describe('triage/dismissed markers, 1-click follow-up controls, and fingerprint lookup', () => {
  it('formats triage and dismissed markers and extracts dismissed fingerprints across bodies', () => {
    const fp1 = findingFingerprint({ path: 'src/a.ts', summary: 'First finding' })
    const fp2 = findingFingerprint({ path: 'src/b.ts', summary: 'Second finding' })

    expect(formatTriageMarker(42)).toBe('<!-- pulld:triage:issue-42 -->')
    expect(formatDismissedMarker(fp1.toUpperCase())).toBe(`<!-- pulld:dismissed:${fp1} -->`)

    const extracted = extractDismissedFingerprints([
      `Dismissed by maintainer.\n${formatDismissedMarker(fp1)}`,
      `Also dismissed <!-- pulld:dismissed:${fp2.toUpperCase()} --> and invalid <!-- pulld:dismissed:not-a-sha -->`,
      `Duplicate mention ${formatDismissedMarker(fp1)}`,
    ])
    expect([...extracted].sort()).toEqual([fp1, fp2].sort())
  })

  it('suppresses dismissed findings before classification and renders 1-click follow-up controls within budget', () => {
    const blockingFinding: ReviewFindingProposal = {
      summary: 'Dismissed blocking issue',
      proof: 'Would block unless dismissed.',
      fix: 'guard input.',
      severity: 'critical',
      confidence: 95,
      path: 'src/auth.ts',
      line: 12,
      scope: 'change',
    }
    const followUp1: ReviewFindingProposal = {
      summary: 'Preserve maintainer-added labels on upsert.',
      proof: 'PATCH overwrites labels if omitted.',
      fix: 'merge existing labels before `PATCH`.',
      severity: 'medium',
      confidence: 75,
      path: 'src/publisher.ts',
      line: 688,
      scope: 'change',
    }
    const followUp2: ReviewFindingProposal = {
      summary: 'Consider documenting retry cap',
      proof: 'Not obvious without reading the source.',
      severity: 'medium',
      confidence: 65,
      scope: 'unknown',
    }
    const baseFollowUp: ReviewFindingProposal = {
      summary: 'Legacy parser guard',
      proof: 'Base line guard.',
      fix: '# keep null guard on base line.',
      severity: 'medium',
      confidence: 70,
      path: 'src/old.ts',
      line: 18,
      side: 'LEFT',
      scope: 'existing',
    }

    const blockingFp = findingFingerprint(blockingFinding)
    const fp1 = findingFingerprint(followUp1)
    const fp2 = findingFingerprint(followUp2)
    const fpBase = findingFingerprint(baseFollowUp)

    const rendered = renderCanonicalReviewComment({
      repository: REPO,
      headSha: SHA,
      baseRef: 'main',
      prNumber: 47,
      findings: [blockingFinding, followUp1, followUp2, baseFollowUp],
      dismissedFingerprints: new Set([blockingFp]),
      showControls: true,
      backend: 'claude',
    })

    // Dismissed blocking finding is excluded before status classification.
    expect(rendered).toContain('🟢 **Ready** · 3 follow-ups')
    expect(rendered).not.toContain('🟠 **Blocked**')
    expect(rendered).not.toContain('Dismissed blocking issue')

    // 1-click checkboxes render inside folded <details> and parse cleanly.
    expect(rendered).toContain(`  - [ ] Fix <!-- pulld:action:fix:${fp1} -->`)
    expect(rendered).toContain(`  - [ ] File issue <!-- pulld:action:file-issue:${fp1} -->`)
    expect(rendered).toContain(`  - [ ] Dismiss <!-- pulld:action:dismiss:${fp1} -->`)
    expect(parseActionCheckboxes(rendered)).toHaveLength(9)
    assertNoForbiddenDashes(rendered)

    // Simulate maintainer ticking "File issue" on followUp1 and reading finding details by fingerprint.
    const checkedBody = rendered.replace(
      `- [ ] File issue <!-- pulld:action:file-issue:${fp1} -->`,
      `- [x] File issue <!-- pulld:action:file-issue:${fp1} -->`,
    )
    expect(extractFindingSummaryByFingerprint(checkedBody, fp1)).toEqual({
      summary: 'Preserve maintainer-added labels on upsert',
      location: `[\`publisher.ts:688\`](https://github.com/harlan-zw/pulld/blob/${SHA}/src/publisher.ts#L688)`,
      fix: 'merge existing labels before `PATCH`.',
    })
    expect(extractFindingSummaryByFingerprint(checkedBody, fp2)).toEqual({
      summary: 'Consider documenting retry cap',
      fix: 'Not obvious without reading the source.',
    })
    expect(extractFindingSummaryByFingerprint(checkedBody, fpBase)).toEqual({
      summary: 'Legacy parser guard',
      location: '`old.ts:18` (base)',
      fix: '# keep null guard on base line.',
    })
    expect(extractFindingSummaryByFingerprint(checkedBody, blockingFp)).toBeNull()
    expect(extractFindingSummaryByFingerprint(`\`\`\`md\n  - [x] File issue <!-- pulld:action:file-issue:${fp1} -->\n\`\`\``, fp1)).toBeNull()

    // Large follow-up lists with showControls: true still stay strictly under GitHub's 65,536-char body limit.
    const manyFindings: ReviewFindingProposal[] = Array.from({ length: 100 }, (_, i) => ({
      summary: `Follow-up control finding ${i + 1}`,
      proof: 'P'.repeat(600),
      fix: `Apply fix ${'x'.repeat(500)}`,
      severity: 'medium' as const,
      confidence: 70,
      path: `src/mod-${i}.ts`,
      line: i + 1,
      scope: 'change' as const,
    }))
    const largeWithControls = renderCanonicalReviewComment({
      repository: REPO,
      headSha: SHA,
      baseRef: 'main',
      prNumber: 47,
      findings: manyFindings,
      showControls: true,
    })
    expect(largeWithControls.length).toBeLessThan(GITHUB_BODY_LIMIT)
    expect(largeWithControls).toContain('<!-- pulld:action:file-issue:')
    assertNoForbiddenDashes(largeWithControls)
  })

  it('renders riskFlag delicate/review headlines, auto-merge badge, and suppresses triage checkbox on non-ready outcomes', () => {
    const delicate = renderCanonicalReviewComment({
      repository: REPO,
      headSha: SHA,
      prNumber: 47,
      findings: [],
      worth: 4,
      riskFlag: {
        kind: 'delicate',
        label: 'protected path',
        reason: '`.github/workflows/ci.yml` is a protected path.',
      },
      autoMergeEnabled: true,
    })
    expect(delicate).toContain('⚪ **Delicate** · protected path · V80')
    expect(delicate).toContain(`No blocking issues found in [\`186f9b7\`](https://github.com/harlan-zw/pulld/commit/${SHA}).`)
    expect(delicate).toContain('Needs human review: `.github/workflows/ci.yml` is a protected path.')
    expect(delicate).not.toContain('auto-merge')
    assertNoForbiddenDashes(delicate)

    const reviewFork = renderCanonicalReviewComment({
      repository: REPO,
      headSha: SHA,
      prNumber: 47,
      findings: [{
        summary: 'Document fallback edge case',
        proof: 'Edge case is subtle.',
        severity: 'medium',
        confidence: 70,
        path: 'src/util.ts',
        line: 5,
        scope: 'change',
      }],
      worth: 3,
      riskFlag: {
        kind: 'review',
        label: 'fork PR',
        reason: 'External fork pull request requires maintainer review.',
      },
    })
    expect(reviewFork).toContain('⚪ **Review** · fork PR · 1 follow-up · V60')
    expect(reviewFork).toContain('Needs human review: External fork pull request requires maintainer review.')
    assertNoForbiddenDashes(reviewFork)

    const readyAutoMerge = renderCanonicalReviewComment({
      repository: REPO,
      headSha: SHA,
      prNumber: 47,
      findings: [],
      worth: 3,
      autoMergeEnabled: true,
    })
    expect(readyAutoMerge).toContain('🟢 **Ready** · auto-merge · V60')
    expect(readyAutoMerge).toContain(`No issues found in [\`186f9b7\`](https://github.com/harlan-zw/pulld/commit/${SHA}).`)
    assertNoForbiddenDashes(readyAutoMerge)

    const readyAutoMergeWithFollowUp = renderCanonicalReviewComment({
      repository: REPO,
      headSha: SHA,
      prNumber: 47,
      findings: [{
        summary: 'Extract constant',
        proof: 'Duplicated twice.',
        severity: 'medium',
        confidence: 70,
        scope: 'change',
      }],
      worth: 4,
      autoMergeEnabled: true,
    })
    expect(readyAutoMergeWithFollowUp).toContain('🟢 **Ready** · auto-merge · 1 follow-up · V80')
    assertNoForbiddenDashes(readyAutoMergeWithFollowUp)

    const blockedIgnoresRiskFlag = renderCanonicalReviewComment({
      repository: REPO,
      headSha: SHA,
      prNumber: 47,
      findings: [{
        summary: 'SQL injection risk',
        proof: 'Unsanitized query input.',
        severity: 'critical',
        confidence: 95,
        path: 'src/db.ts',
        line: 12,
        scope: 'change',
      }],
      worth: 4,
      riskFlag: { kind: 'delicate', label: 'sensitive path', reason: 'Touches db.' },
      autoMergeEnabled: true,
    })
    expect(blockedIgnoresRiskFlag).toContain('🟠 **Blocked** · 1 issue to fix before merge · V80')
    expect(blockedIgnoresRiskFlag).not.toContain('Needs human review:')
    expect(blockedIgnoresRiskFlag).not.toContain('auto-merge')
    assertNoForbiddenDashes(blockedIgnoresRiskFlag)

    // Triage comment never renders Implement this plan checkbox unless outcome === 'ready'.
    for (const outcome of ['needs_spec', 'needs_info', 'duplicate'] as const) {
      const rendered = renderIssueTriageComment({
        outcome,
        worth: 4,
        ease: 2,
        plan: '1. Draft spec.',
        showImplementCheckbox: true,
      })
      expect(rendered).toContain('worth 4/5 · ease 2/5')
      expect(rendered).not.toContain('Implement this plan')
      expect(rendered).not.toContain('pulld:action:implement-plan')
      assertNoForbiddenDashes(rendered)
    }
  })

  it('renders folded Score breakdown above footer when meaningful fields are present', () => {
    const runUrl = 'https://github.com/harlan-zw/pulld/actions/runs/555666777'
    const rendered = renderCanonicalReviewComment({
      repository: REPO,
      headSha: SHA,
      baseRef: 'main',
      prNumber: 59,
      findings: [
        {
          summary: 'Clarify fallback branch',
          proof: 'Implicit return is easy to miss.',
          severity: 'medium',
          confidence: 70,
          path: 'src/review-format.ts',
          line: 120,
          scope: 'change',
        },
        {
          summary: 'Minor nit',
          proof: 'Style.',
          severity: 'low',
          confidence: 90,
          scope: 'change',
        },
      ],
      worth: 4,
      visionFit: 'Aligned',
      scopeFit: 'Focused',
      riskFlag: {
        kind: 'delicate',
        label: 'protected path',
        reason: '`.github/workflows/pulld.yml` is a protected path.',
      },
      scoreBreakdown: {
        worth: 4,
        value: 80,
        visionFit: 'Aligned',
        scopeFit: 'Focused',
        easeFloor: 2,
        risk: 'Sensitive',
        riskReasons: ['`.github/workflows/pulld.yml` is a protected path.'],
        preset: 'balanced',
        backend: 'claude',
        model: 'claude-opus-5-5',
        runUrl,
      },
      backend: 'claude',
      model: 'claude-opus-5-5',
      runUrl,
    })

    const lines = rendered.split('\n')
    expect(lines[2]).toBe('⚪ **Delicate** · protected path · 1 follow-up · V80')

    const expectedBreakdown = [
      '<details><summary>Score breakdown</summary>',
      '',
      '- **Value:** `V80` (worth 4/5 · vision Aligned · scope Focused)',
      '- **Risk floor:** `Sensitive` · ease 2/5 (`.github/workflows/pulld.yml` is a protected path)',
      '- **Config:** preset `balanced` · `claude` (`claude-opus-5-5`)',
      `- **Logs:** [View CI run](${runUrl})`,
      '',
      '</details>',
    ].join('\n')

    expect(rendered).toContain(expectedBreakdown)

    const followUpIdx = rendered.indexOf('<details><summary><b>1 follow-up</b>')
    const lowPriorityIdx = rendered.indexOf('<sub>1 low-priority note not shown.</sub>')
    const breakdownIdx = rendered.indexOf('<details><summary>Score breakdown</summary>')
    const footerIdx = rendered.indexOf('<sub>pulld automated review')

    expect(followUpIdx).toBeGreaterThan(-1)
    expect(lowPriorityIdx).toBeGreaterThan(followUpIdx)
    expect(breakdownIdx).toBeGreaterThan(lowPriorityIdx)
    expect(footerIdx).toBeGreaterThan(breakdownIdx)
    assertNoForbiddenDashes(rendered)
  })

  it('omits Score breakdown when no meaningful fields are set and drops absent bullets cleanly', () => {
    const metadataOnly = renderCanonicalReviewComment({
      repository: REPO,
      headSha: SHA,
      prNumber: 59,
      findings: [],
      scoreBreakdown: {
        backend: 'claude',
        model: 'claude-sonnet-4-6',
        runUrl: 'https://github.com/harlan-zw/pulld/actions/runs/1',
      },
      backend: 'claude',
    })
    expect(metadataOnly).not.toContain('Score breakdown')
    expect(metadataOnly).not.toContain('<details>')

    const partial = renderCanonicalReviewComment({
      repository: REPO,
      headSha: SHA,
      prNumber: 59,
      findings: [],
      scoreBreakdown: {
        worth: 3,
        scopeFit: 'WrongPremise',
        risk: 'Contained',
        preset: 'strict',
        backend: 'codex',
        runUrl: 'javascript:alert(1)',
      },
    })
    expect(partial).toContain('<details><summary>Score breakdown</summary>')
    expect(partial).toContain('- **Value:** `V0` (worth 3/5 · scope WrongPremise)')
    expect(partial).toContain('- **Risk floor:** `Contained`')
    expect(partial).toContain('- **Config:** preset `strict` · `codex`')
    expect(partial).not.toContain('- **Logs:**')
    expect(partial).not.toContain('undefined')
    expect(partial).not.toContain('()')
    assertNoForbiddenDashes(partial)
  })

  it('sanitizes riskReasons and rejects unsafe runUrl values in Score breakdown', () => {
    const rendered = renderCanonicalReviewComment({
      repository: REPO,
      headSha: SHA,
      prNumber: 59,
      findings: [],
      scoreBreakdown: {
        risk: 'Reviewable',
        easeFloor: 3,
        riskReasons: [
          '  ',
          'Changes 12 files — exceeds limit </details> <!-- sneaky -->.',
          'Changes 12 files — exceeds limit </details> <!-- sneaky -->.',
          'Removed `src/old.ts` - needs check\nnext line.',
          'Reason 3.',
          'Reason 4 should be capped.',
        ],
        runUrl: 'https://github.com/harlan-zw/pulld/actions/runs/1 (bad)',
      },
    })

    const breakdownBlock = rendered.slice(rendered.indexOf('<details><summary>Score breakdown</summary>'))
    expect(breakdownBlock).toContain('- **Risk floor:** `Reviewable` · ease 3/5 (Changes 12 files, exceeds limit /details sneaky; Removed `src/old.ts`, needs check next line; Reason 3)')
    expect(breakdownBlock).not.toContain('<!--')
    expect(breakdownBlock).not.toContain('Reason 4')
    expect(breakdownBlock).not.toContain('- **Logs:**')
    assertNoForbiddenDashes(rendered)
  })
})
