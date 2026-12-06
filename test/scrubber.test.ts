import type { SafeOutputProposal } from '../src/protocol.ts'
import { describe, expect, it } from 'vitest'
import { redactSecrets, scrubProposal, truncateOutput } from '../src/scrubber.ts'

describe('redactSecrets', () => {
  it('redacts GitHub personal, OAuth, installation, and fine-grained tokens', () => {
    const input = [
      'classic=ghp_1234567890abcdef1234567890abcdef1234',
      'oauth=gho_abcdef1234567890abcdef1234567890',
      'install=ghs_9999999999abcdef9999999999abcdef',
      'pat=github_pat_11ABCDEFG0123456789_abcdefghijklmnop',
      'git=https://x-access-token:supersecretvalue123@github.com/org/repo.git',
    ].join('\n')

    const out = redactSecrets(input)

    expect(out).toContain('classic=ghp_***')
    expect(out).toContain('oauth=gho_***')
    expect(out).toContain('install=ghs_***')
    expect(out).toContain('pat=github_pat_***')
    expect(out).toContain('https://x-access-token:***@github.com/org/repo.git')
    expect(out).not.toContain('1234567890abcdef')
    expect(out).not.toContain('supersecretvalue123')
  })

  it('redacts Anthropic, OpenAI, Bearer, JWT, PEM keys, and structured secret fields', () => {
    const pemKey = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEAv3secretKeyMaterialLine1',
      'MIIEowIBAAKCAQEAv3secretKeyMaterialLine2',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n')
    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IlNlY3JldCJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'

    const input = [
      'anthropic=sk-ant-api03-verySecretAnthropicKey12345',
      'openai=sk-proj-verySecretOpenAIProjectKey98765',
      'generic=sk-1234567890abcdefghijklmnop',
      'auth=Authorization: Bearer super_secret_bearer_token_987654321',
      `jwt=${jwt}`,
      `pem=${pemKey}`,
      'json={"client_secret": "my_super_secret_client_value_123"}',
    ].join('\n')

    const out = redactSecrets(input)

    expect(out).toContain('anthropic=sk-ant-***')
    expect(out).toContain('openai=sk-proj-***')
    expect(out).toContain('generic=sk-***')
    expect(out).toContain('Authorization: Bearer ***')
    expect(out).toContain('jwt=[REDACTED_JWT]')
    expect(out).toContain('pem=[REDACTED_PRIVATE_KEY]')
    expect(out).toContain('"client_secret": "***"')
    expect(out).not.toContain('verySecretAnthropicKey')
    expect(out).not.toContain('verySecretOpenAIProjectKey')
    expect(out).not.toContain('super_secret_bearer_token')
    expect(out).not.toContain('SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c')
    expect(out).not.toContain('MIIEowIBAAKCAQEA')
    expect(out).not.toContain('my_super_secret_client_value_123')
  })

  it('redacts host-specific privateDetails case-insensitively and ignores very short entries', () => {
    const input = 'Built on /home/harlan-private/work and host internal.lan.box (ok: foo)'
    const out = redactSecrets(input, {
      privateDetails: ['/home/harlan-private', 'INTERNAL.LAN.BOX', 'foo'],
    })

    expect(out).toContain('[REDACTED_PRIVATE]/work')
    expect(out).toContain('host [REDACTED_PRIVATE]')
    expect(out).toContain('(ok: foo)')
    expect(out).not.toContain('/home/harlan-private')
    expect(out).not.toContain('internal.lan.box')
  })
})

describe('scrubProposal', () => {
  it('scrubs secrets and private paths across comment, review, patch, and issue proposals', () => {
    const opts = { privateDetails: ['/home/alice-dev'] }

    const comment: SafeOutputProposal = {
      type: 'comment',
      target: 'pr',
      number: 12,
      body: 'Found key sk-ant-api03-abcdef123456 at /home/alice-dev/repo',
    }
    const scrubbedComment = scrubProposal(comment, opts)
    expect(scrubbedComment.type).toBe('comment')
    if (scrubbedComment.type === 'comment') {
      expect(scrubbedComment.body).toBe('Found key sk-ant-*** at [REDACTED_PRIVATE]/repo')
    }

    const review: SafeOutputProposal = {
      type: 'post_review',
      prNumber: 12,
      event: 'COMMENT',
      body: 'Summary with Bearer token_abcdef1234567890',
      comments: [
        { path: 'src/a.ts', line: 5, body: 'Remove ghp_1234567890abcdef1234567890abcdef' },
      ],
    }
    const scrubbedReview = scrubProposal(review, opts)
    if (scrubbedReview.type === 'post_review') {
      expect(scrubbedReview.body).toBe('Summary with Bearer ***')
      expect(scrubbedReview.comments[0]?.body).toBe('Remove ghp_***')
    }

    const patch: SafeOutputProposal = {
      type: 'propose_patch',
      title: 'Fix leak sk-proj-secret12345678',
      body: 'From /home/alice-dev/checkout',
      diff: '+const token = "sk-ant-secret12345678"',
    }
    const scrubbedPatch = scrubProposal(patch, opts)
    if (scrubbedPatch.type === 'propose_patch') {
      expect(scrubbedPatch.title).toBe('Fix leak sk-proj-***')
      expect(scrubbedPatch.body).toBe('From [REDACTED_PRIVATE]/checkout')
      expect(scrubbedPatch.diff).toBe('+const token = "sk-ant-***"')
    }

    const issue: SafeOutputProposal = {
      type: 'create_issue',
      title: 'Rotate github_pat_11ABCDEFG0123456789_secret',
      body: 'Host path /home/alice-dev',
      labels: ['security'],
    }
    const scrubbedIssue = scrubProposal(issue, opts)
    if (scrubbedIssue.type === 'create_issue') {
      expect(scrubbedIssue.title).toBe('Rotate github_pat_***')
      expect(scrubbedIssue.body).toBe('Host path [REDACTED_PRIVATE]')
    }

    const stateIssue: SafeOutputProposal = {
      type: 'upsert_issue',
      stateKey: 'ci-review',
      title: 'CI failure with ghp_1234567890abcdef1234567890abcdef',
      body: 'Failed on /home/alice-dev with sk-ant-api03-abcdef123456',
      state: 'open',
      labels: ['ci', 'automated'],
    }
    const scrubbedStateIssue = scrubProposal(stateIssue, opts)
    expect(scrubbedStateIssue.type).toBe('upsert_issue')
    if (scrubbedStateIssue.type === 'upsert_issue') {
      expect(scrubbedStateIssue.stateKey).toBe('ci-review')
      expect(scrubbedStateIssue.title).toBe('CI failure with ghp_***')
      expect(scrubbedStateIssue.body).toBe('Failed on [REDACTED_PRIVATE] with sk-ant-***')
      expect(scrubbedStateIssue.state).toBe('open')
      expect(scrubbedStateIssue.labels).toEqual(['ci', 'automated'])
    }
  })
})

describe('truncateOutput', () => {
  it('truncates long output cleanly with suffix', () => {
    expect(truncateOutput('short', 100)).toBe('short')
    const truncated = truncateOutput('a'.repeat(100), 30)
    expect(truncated.length).toBeLessThanOrEqual(30)
    expect(truncated.endsWith('\n...[truncated]')).toBe(true)
  })
})
