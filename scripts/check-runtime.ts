import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const options = { encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024 } as const
const output = execFileSync(process.execPath, [fileURLToPath(new URL('../test/fixtures/public-consumer.js', import.meta.url))], options)
if (output.trim())
  throw new Error('Importing the public API must not run the CLI.')

const help = execFileSync(process.execPath, [fileURLToPath(new URL('../../../dist/cli.mjs', import.meta.url)), 'help'], options)
const requiredCommands = ['start', 'ps', 'action', 'submit', 'watch', 'cancel']
const missing = requiredCommands.filter(command => !help.includes(command))
if (missing.length > 0)
  throw new Error(`The packaged CLI help did not list required commands: ${missing.join(', ')}.`)
