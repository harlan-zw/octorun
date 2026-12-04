import type { ValuesSource } from './direction.ts'
import type { Result } from './types.ts'
import { ok } from './types.ts'

/**
 * Trusted repository filter documents read strictly from the default branch base SHA.
 *
 * Loaded only when the Gate selects Stage 1 `direction`, keeping ordinary bug
 * reviews and small fixes free of 20 KiB prompt overhead.
 */
export interface ProjectValuesContext {
  valuesSource: ValuesSource
  vision: string | null
  agents: string | null
  glossaryBanned: string | null
  adrTitles: readonly string[]
}

const VISION_CHARACTER_BUDGET = 12_000
const AGENTS_CHARACTER_BUDGET = 6_000
const GLOSSARY_BANNED_BUDGET = 2_500
const MAXIMUM_ADR_TITLES = 40

function boundedSection(text: string, limit: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= limit)
    return trimmed
  return `${trimmed.slice(0, limit).trimEnd()}\n[... truncated ...]`
}

/** Extracts the `## Banned` section from a GLOSSARY.md file, or null when absent. */
export function extractGlossaryBannedSection(glossary: string): string | null {
  const lines = glossary.split(/\r?\n/)
  const start = lines.findIndex(line => /^## Banned\b/.test(line))
  if (start === -1)
    return null
  const endOffset = lines.slice(start + 1).findIndex(line => line.startsWith('## '))
  const sectionLines = endOffset === -1 ? lines.slice(start + 1) : lines.slice(start + 1, start + 1 + endOffset)
  const body = sectionLines.join('\n').trim()
  return body.length === 0 ? null : boundedSection(body, GLOSSARY_BANNED_BUDGET)
}

/**
 * Loads `VISION.md`, `AGENTS.md` (falling back to `CLAUDE.md` when absent),
 * `GLOSSARY.md` banned terms, and optional `docs/adr/` names through a trusted
 * default-branch reader.
 */
export async function loadTrustedProjectValues(
  readTrustedFile: (path: string) => Promise<Result<string | null>>,
  listTrustedDir?: (path: string) => Promise<Result<string[]>>,
): Promise<Result<ProjectValuesContext>> {
  const [visionRaw, agentsRaw, glossaryRaw, adrRaw] = await Promise.all([
    readTrustedFile('VISION.md'),
    readTrustedFile('AGENTS.md'),
    readTrustedFile('GLOSSARY.md'),
    listTrustedDir ? listTrustedDir('docs/adr') : Promise.resolve(ok([] as string[])),
  ])
  if (visionRaw._tag === 'Err')
    return visionRaw
  if (agentsRaw._tag === 'Err')
    return agentsRaw
  if (glossaryRaw._tag === 'Err')
    return glossaryRaw
  if (adrRaw._tag === 'Err')
    return adrRaw

  let agentsContent = agentsRaw.value && agentsRaw.value.trim().length > 0 ? agentsRaw.value : null
  if (agentsContent === null) {
    const claudeRaw = await readTrustedFile('CLAUDE.md')
    if (claudeRaw._tag === 'Err')
      return claudeRaw
    if (claudeRaw.value && claudeRaw.value.trim().length > 0)
      agentsContent = claudeRaw.value
  }

  const vision = visionRaw.value && visionRaw.value.trim().length > 0
    ? boundedSection(visionRaw.value, VISION_CHARACTER_BUDGET)
    : null
  const agents = agentsContent !== null
    ? boundedSection(agentsContent, AGENTS_CHARACTER_BUDGET)
    : null
  const glossaryBanned = glossaryRaw.value ? extractGlossaryBannedSection(glossaryRaw.value) : null
  const adrTitles = adrRaw.value
    .map(name => name.trim())
    .filter(name => name.endsWith('.md'))
    .sort()
    .slice(0, MAXIMUM_ADR_TITLES)

  const valuesSource: ValuesSource = vision !== null
    ? 'vision'
    : agents !== null
      ? 'agents_only'
      : 'none'

  return ok({ valuesSource, vision, agents, glossaryBanned, adrTitles })
}

/** Formats trusted base filter documents for a Stage 1 Direction prompt. */
export function formatProjectValuesContext(values: ProjectValuesContext | null | undefined): string {
  if (values === null || values === undefined)
    return ''
  const parts: string[] = []
  if (values.vision !== null)
    parts.push(`Trusted default-branch VISION.md (product filter: what belongs here and what to reject):\n${values.vision}`)
  if (values.agents !== null)
    parts.push(`Trusted default-branch AGENTS.md (repository rules):\n${values.agents}`)
  if (values.adrTitles.length > 0)
    parts.push(`Trusted default-branch architecture decision records:\n${values.adrTitles.map(name => `- docs/adr/${name}`).join('\n')}`)
  if (values.glossaryBanned !== null)
    parts.push(`Trusted default-branch GLOSSARY.md banned terms:\n${values.glossaryBanned}`)
  if (parts.length === 0)
    return 'Trusted default-branch filter docs: none found. Judge Direction from codebase architecture and simplicity.'
  return parts.join('\n\n')
}
