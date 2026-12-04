import { describe, expect, it } from 'vitest'
import { extractGlossaryBannedSection, formatProjectValuesContext, loadTrustedProjectValues } from '../src/project-values.ts'
import { ok } from '../src/types.ts'

describe('trusted project values loader', () => {
  it('extracts only the ## Banned section from GLOSSARY.md', () => {
    const glossary = `# Glossary

## Terms
- Pull request

## Banned
- Never call a pull request a change request.
- Never call a run a job.

## Notes
- Keep names consistent.
`
    const banned = extractGlossaryBannedSection(glossary)
    expect(banned).toContain('Never call a pull request a change request.')
    expect(banned).not.toContain('Keep names consistent.')
    expect(extractGlossaryBannedSection('# Glossary\n\n## Terms\n- Item')).toBeNull()
  })

  it('loads VISION.md, AGENTS.md, GLOSSARY.md bans, and sorted ADR filenames with valuesSource priority', async () => {
    const loaded = await loadTrustedProjectValues(
      async (path) => {
        if (path === 'VISION.md')
          return ok('# Vision\nKeep runtime zero-dependency.')
        if (path === 'AGENTS.md')
          return ok('# Rules\nUse functions over classes.')
        if (path === 'GLOSSARY.md')
          return ok('## Banned\n- Do not say helper manager.')
        return ok(null)
      },
      async () => ok(['002-relay.md', 'README.txt', '001-gate.md']),
    )
    expect(loaded._tag).toBe('Ok')
    if (loaded._tag !== 'Ok')
      return
    expect(loaded.value.valuesSource).toBe('vision')
    expect(loaded.value.adrTitles).toEqual(['001-gate.md', '002-relay.md'])
    const prompt = formatProjectValuesContext(loaded.value)
    expect(prompt).toContain('VISION.md')
    expect(prompt).toContain('AGENTS.md')
    expect(prompt).toContain('docs/adr/001-gate.md')
    expect(prompt).toContain('Do not say helper manager.')
  })

  it('falls back to CLAUDE.md when AGENTS.md is absent, and none when all are absent', async () => {
    const agentsOnly = await loadTrustedProjectValues(async path => path === 'AGENTS.md' ? ok('Rules only') : ok(null))
    expect(agentsOnly._tag).toBe('Ok')
    if (agentsOnly._tag === 'Ok')
      expect(agentsOnly.value.valuesSource).toBe('agents_only')

    const claudeFallback = await loadTrustedProjectValues(async path => path === 'CLAUDE.md' ? ok('# Claude rules\nKeep bundle tiny.') : ok(null))
    expect(claudeFallback._tag).toBe('Ok')
    if (claudeFallback._tag === 'Ok') {
      expect(claudeFallback.value.valuesSource).toBe('agents_only')
      expect(claudeFallback.value.agents).toContain('Keep bundle tiny.')
    }

    const none = await loadTrustedProjectValues(async () => ok(null))
    expect(none._tag).toBe('Ok')
    if (none._tag === 'Ok') {
      expect(none.value.valuesSource).toBe('none')
      expect(formatProjectValuesContext(none.value)).toContain('none found')
    }
  })
})
