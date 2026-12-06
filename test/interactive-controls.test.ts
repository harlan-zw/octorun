import type { InteractiveAction } from '../src/interactive-controls.ts'
import { describe, expect, it } from 'vitest'
import {
  detectCheckedControls,
  formatActionCheckbox,
  parseActionCheckboxes,
  renderWorkingReviewComment,
} from '../src/interactive-controls.ts'
import {
  extractReviewedSha,
  extractStatusHeadline,
  formatOverviewMarker,
  formatReviewedShaMarker,
} from '../src/review-format.ts'

const REPO = 'harlan-zw/pulld'
const SHA = '186f9b7c4d2e8a9b0c1d2e3f4a5b6c7d8e9f0a1b'
const FP = 'a'.repeat(64)

function assertNoForbiddenDashes(rendered: string): void {
  expect(rendered).not.toContain('\u2014')
  expect(rendered).not.toContain('\u2013')
  expect(rendered).not.toMatch(/ - /)
}

describe('formatActionCheckbox & parseActionCheckboxes', () => {
  it('round-trips all InteractiveAction variants in checked and unchecked states', () => {
    const actions: Array<{ action: InteractiveAction, label: string, checked: boolean }> = [
      { action: { kind: 'fix', fingerprint: FP }, label: 'Apply fix', checked: false },
      { action: { kind: 'file-issue', fingerprint: 'fp-123' }, label: 'File follow-up issue', checked: true },
      { action: { kind: 'dismiss', fingerprint: 'fp_456' }, label: 'Dismiss finding', checked: false },
      { action: { kind: 'implement-plan' }, label: 'Implement this plan', checked: true },
      { action: { kind: 'release', bump: 'patch' }, label: 'Cut patch release', checked: false },
      { action: { kind: 'release', bump: 'minor' }, label: 'Cut minor release', checked: true },
    ]

    const lines = actions.map(item => formatActionCheckbox(item.action, item.label, item.checked))
    expect(lines[3]).toBe('- [x] Implement this plan <!-- pulld:action:implement-plan -->')
    expect(lines[4]).toBe('- [ ] Cut patch release <!-- pulld:action:release:patch -->')

    const parsed = parseActionCheckboxes(lines.join('\r\n'))
    expect(parsed).toHaveLength(actions.length)
    for (let i = 0; i < actions.length; i++) {
      expect(parsed[i]!.action).toEqual(actions[i]!.action)
      expect(parsed[i]!.checked).toBe(actions[i]!.checked)
      expect(parsed[i]!.rawLine).toBe(lines[i])
    }
  })

  it('ignores checkboxes inside fenced code blocks and malformed or unknown markers', () => {
    const body = [
      '```markdown',
      '- [x] Quoted example <!-- pulld:action:implement-plan -->',
      '```',
      '- [X] Valid uppercase check <!-- pulld:action:release:minor -->',
      '- [x] Invalid bump <!-- pulld:action:release:major -->',
      '- [x] Unknown kind <!-- pulld:action:delete-repo:all -->',
      '- [x] Missing fingerprint <!-- pulld:action:fix: -->',
      '- [x] Comment injection <!-- pulld:action:fix:abc--def -->',
      'Plain text without checkbox <!-- pulld:action:implement-plan -->',
    ].join('\n')

    const parsed = parseActionCheckboxes(body)
    expect(parsed).toEqual([
      {
        action: { kind: 'release', bump: 'minor' },
        checked: true,
        rawLine: '- [X] Valid uppercase check <!-- pulld:action:release:minor -->',
      },
    ])
  })

  it('cleans newlines and marker fragments from checkbox labels', () => {
    const line = formatActionCheckbox({ kind: 'implement-plan' }, 'Implement\nplan <!-- bad --> now')
    expect(line).toBe('- [ ] Implement plan bad now <!-- pulld:action:implement-plan -->')
    expect(parseActionCheckboxes(line)).toEqual([
      {
        action: { kind: 'implement-plan' },
        checked: false,
        rawLine: line,
      },
    ])
  })
})

describe('detectCheckedControls', () => {
  it('returns only controls transitioning from unchecked in beforeBody to checked in afterBody', () => {
    const fixAction: InteractiveAction = { kind: 'fix', fingerprint: FP }
    const dismissAction: InteractiveAction = { kind: 'dismiss', fingerprint: FP }
    const planAction: InteractiveAction = { kind: 'implement-plan' }
    const releaseAction: InteractiveAction = { kind: 'release', bump: 'patch' }

    const beforeBody = [
      formatActionCheckbox(fixAction, 'Fix finding', false),
      formatActionCheckbox(dismissAction, 'Dismiss finding', true),
      formatActionCheckbox(planAction, 'Implement this plan', false),
    ].join('\n')

    const afterBody = [
      formatActionCheckbox(fixAction, 'Fix finding', true),
      formatActionCheckbox(dismissAction, 'Dismiss finding', true),
      formatActionCheckbox(planAction, 'Implement this plan', false),
      formatActionCheckbox(releaseAction, 'Injected checked release', true),
      'Unrelated comment edit.',
    ].join('\n')

    expect(detectCheckedControls(beforeBody, afterBody)).toEqual([fixAction])
  })

  it('prevents replay on unrelated edits, unchecking, or duplicate-line smuggling', () => {
    const action: InteractiveAction = { kind: 'implement-plan' }
    const checked = formatActionCheckbox(action, 'Implement this plan', true)
    const unchecked = formatActionCheckbox(action, 'Implement this plan', false)

    // Unrelated edit with already-checked box -> no trigger
    expect(detectCheckedControls(checked, `${checked}\nExtra note.`)).toEqual([])
    // Unchecking -> no trigger
    expect(detectCheckedControls(checked, unchecked)).toEqual([])
    // Duplicate smuggling where one copy was already checked in beforeBody -> no trigger
    expect(detectCheckedControls(`${checked}\n${unchecked}`, `${checked}\n${checked}`)).toEqual([])
    // Duplicate transitions in afterBody -> deduplicated to one trigger
    expect(detectCheckedControls(`${unchecked}\n${unchecked}`, `${checked}\n${checked}`)).toEqual([action])
  })
})

describe('renderWorkingReviewComment', () => {
  it('renders complete working comment without advancing reviewed-sha when lastReviewedSha is omitted', () => {
    const rendered = renderWorkingReviewComment({
      repository: REPO,
      headSha: SHA,
      prNumber: 47,
      runUrl: 'https://github.com/harlan-zw/pulld/actions/runs/123456',
      previousHeadline: 'Blocked · 1 issue to fix before merge',
    })

    expect(rendered).toBe([
      formatOverviewMarker(47),
      `⚪ **Reviewing** [\`186f9b7\`](https://github.com/harlan-zw/pulld/commit/${SHA}) · [view run](https://github.com/harlan-zw/pulld/actions/runs/123456)`,
      '',
      '<sub>Previous: Blocked · 1 issue to fix before merge</sub>',
      '',
      '<sub>pulld automated review</sub>',
    ].join('\n'))

    expect(extractReviewedSha(rendered)).toBeUndefined()
    expect(extractStatusHeadline(rendered)).toBe('Reviewing 186f9b7 · view run')
    assertNoForbiddenDashes(rendered)
  })

  it('preserves lastReviewedSha marker instead of headSha when lastReviewedSha is supplied', () => {
    const prevSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const rendered = renderWorkingReviewComment({
      repository: REPO,
      headSha: SHA,
      lastReviewedSha: prevSha,
      prNumber: 47,
      runUrl: 'https://github.com/harlan-zw/pulld/actions/runs/123456',
    })

    expect(rendered).toBe([
      formatOverviewMarker(47),
      formatReviewedShaMarker(prevSha),
      `⚪ **Reviewing** [\`186f9b7\`](https://github.com/harlan-zw/pulld/commit/${SHA}) · [view run](https://github.com/harlan-zw/pulld/actions/runs/123456)`,
      '',
      '<sub>pulld automated review</sub>',
    ].join('\n'))

    expect(extractReviewedSha(rendered)).toBe(prevSha)
    expect(rendered).not.toContain(formatReviewedShaMarker(SHA))
    assertNoForbiddenDashes(rendered)
  })

  it('omits view run when runUrl is missing or unsafe, omits Previous when absent, and respects disclosure', () => {
    const minimal = renderWorkingReviewComment({
      headSha: SHA,
      prNumber: 12,
    })
    expect(minimal).toBe([
      formatOverviewMarker(12),
      '⚪ **Reviewing** `186f9b7`',
      '',
      '<sub>pulld automated review</sub>',
    ].join('\n'))
    expect(extractReviewedSha(minimal)).toBeUndefined()
    assertNoForbiddenDashes(minimal)

    const unsafeUrl = renderWorkingReviewComment({
      repository: REPO,
      headSha: SHA,
      prNumber: 12,
      runUrl: 'javascript:alert(1)',
      disclosure: '<sub>Custom reviewer</sub>',
    })
    expect(unsafeUrl).not.toContain('view run')
    expect(unsafeUrl).not.toContain('Previous:')
    expect(unsafeUrl).toContain('<sub>Custom reviewer</sub>')
    assertNoForbiddenDashes(unsafeUrl)

    const withPolicy = renderWorkingReviewComment({
      repository: REPO,
      headSha: SHA,
      prNumber: 12,
      runUrl: 'https://github.com/harlan-zw/pulld/actions/runs/123456',
      policyUrl: 'https://harlanzw.com/blog/ai-in-open-source',
    })
    expect(withPolicy).toContain('<sub>pulld automated review · [AI policy](https://harlanzw.com/blog/ai-in-open-source)</sub>')
    assertNoForbiddenDashes(withPolicy)
  })
})
