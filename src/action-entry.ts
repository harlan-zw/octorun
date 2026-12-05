#!/usr/bin/env node
import type { JsonValue, Result } from './types.ts'
import { runActionFromEnv } from './action.ts'
import { parseCliArguments } from './cli-arguments.ts'
import { err, ok } from './types.ts'

function writeResult(result: Result<JsonValue>, json: boolean): number {
  if (result._tag === 'Err') {
    const text = json ? JSON.stringify(result) : result.error.message
    process.stderr.write(`${text}\n`)
    return 1
  }
  process.stdout.write(`${json ? JSON.stringify(result.value) : JSON.stringify(result.value, null, 2)}\n`)
  return 0
}

async function main(args: string[]): Promise<number> {
  const effectiveArgs = args[0] === 'action' ? args : ['action', ...args]
  const parsed = parseCliArguments(effectiveArgs)
  if (parsed._tag === 'Err')
    return writeResult(parsed, args.includes('--json'))
  const command = parsed.value
  if (command._tag !== 'Action')
    return writeResult(err({ _tag: 'Configuration', message: 'The standalone Octorun action bundle only supports the action command.' }), args.includes('--json'))

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(command.relayUrl ? { INPUT_RELAY_URL: command.relayUrl } : {}),
    ...(command.relayMode ? { INPUT_RELAY_MODE: command.relayMode } : {}),
  }
  const outcome = await runActionFromEnv(env, {
    dryRun: command.dryRun,
    failOnActionable: command.failOnActionable,
    proofMode: command.proofMode,
    ...(command.outputFile ? { outputFile: command.outputFile } : {}),
    ...(command.publishFile ? { publishFile: command.publishFile } : {}),
    ...(command.relayUrl ? { relayUrl: command.relayUrl } : {}),
    ...(command.relayMode ? { relayMode: command.relayMode } : {}),
  })
  if (outcome._tag === 'Err')
    return writeResult(outcome, command.json)
  const code = writeResult(ok(outcome.value as unknown as JsonValue), command.json)
  return outcome.value.shouldFail ? 1 : code
}

void main(process.argv.slice(2)).then((code) => {
  process.exitCode = code
}).catch((error: unknown) => {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'OPERATION_FAILED'
  const message = `Octorun action failed (${code}). Check configuration and workflow permissions.`
  process.stderr.write(`${process.argv.includes('--json') ? JSON.stringify({ _tag: 'Err', error: { _tag: 'Permanent', message } }) : message}\n`)
  process.exitCode = 1
})
