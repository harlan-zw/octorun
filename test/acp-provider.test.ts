import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { checkAcpReadiness, createAcpProvider, createOpenAICompatibleProvider } from '../src/providers.ts'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

const fakeAcpScript = `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const permissions = []
let sessionId = 'acp-session-1'
let selectedModel = null
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'fake-acp-agent', version: '1.2.3' } } })
    return
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId } })
    return
  }
  if (msg.method === 'session/set_model') {
    selectedModel = msg.params.modelId
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
    return
  }
  if (msg.method === 'session/prompt') {
    send({ jsonrpc: '2.0', id: 99, method: 'session/request_permission', params: { sessionId, toolCall: { kind: 'execute', title: 'run shell' }, options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }] } })
    send({ jsonrpc: '2.0', id: 100, method: 'session/request_permission', params: { sessionId, toolCall: { kind: 'read', title: 'read file' }, options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }] } })
    return
  }
  if (msg.id === 99 || msg.id === 100) {
    permissions.push({ id: msg.id, outcome: msg.result?.outcome })
    if (permissions.length === 2) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify({ model: selectedModel, permissions }) } } } })
      send({ jsonrpc: '2.0', id: 4, result: { stopReason: 'end_turn', usage: { inputTokens: 42, outputTokens: 18 } } })
    }
  }
})
`

describe('aCP provider and OpenAI tool loop', () => {
  it('checks readiness and enforces read-only permission gating over ACP stdio', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'octorun-acp-'))
    dirs.push(dir)
    const bin = join(dir, 'fake-acp.mjs')
    await writeFile(bin, fakeAcpScript, 'utf8')
    await chmod(bin, 0o700)

    const ready = await checkAcpReadiness({ command: process.execPath, args: [bin], cwd: dir })
    expect(ready).toMatchObject({ ready: true, agentName: 'fake-acp-agent', agentVersion: '1.2.3', protocolVersion: 1 })

    const provider = createAcpProvider({ command: process.execPath, args: [bin], model: 'claude-opus-5-5', allowTools: true, readOnly: true, cwd: dir })
    const result = await provider.generate({
      messages: [{ role: 'user', content: 'Review this change' }],
      maxOutputTokens: 1024,
      signal: new AbortController().signal,
    })
    expect(result._tag).toBe('Ok')
    if (result._tag !== 'Ok')
      return
    expect(result.value.usage).toEqual({ inputTokens: 42, outputTokens: 18, costUsd: null })
    const body = JSON.parse(result.value.text) as { model: string, permissions: Array<{ id: number, outcome: { optionId: string } }> }
    expect(body.model).toBe('claude-opus-5-5')
    expect(body.permissions.find(item => item.id === 99)?.outcome.optionId).toBe('reject')
    expect(body.permissions.find(item => item.id === 100)?.outcome.optionId).toBe('allow')
  })

  it('executes bounded multi-step tool loops on OpenAI-compatible providers and rejects unknown tools', async () => {
    let step = 0
    const created = createOpenAICompatibleProvider(
      { baseUrl: 'https://api.example.test/v1', model: 'gpt-6.2-sol', apiKey: 'test-key' },
      {
        fetch: async (_url, init) => {
          step++
          const req = JSON.parse(String(init?.body)) as { messages: Array<{ role: string, content: string }> }
          if (step === 1) {
            return new Response(JSON.stringify({
              choices: [{
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'review_read', arguments: JSON.stringify({ path: 'src/a.ts' }) } }],
                },
              }],
              usage: { prompt_tokens: 100, completion_tokens: 20 },
            }), { status: 200 })
          }
          expect(req.messages.some(message => message.role === 'tool' && message.content.includes('export const x = 1'))).toBe(true)
          return new Response(JSON.stringify({
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{"findings":[]}' } }],
            usage: { prompt_tokens: 140, completion_tokens: 10 },
          }), { status: 200 })
        },
      },
    )
    expect(created._tag).toBe('Ok')
    if (created._tag !== 'Ok')
      return
    const result = await created.value.generate({
      messages: [{ role: 'user', content: 'Inspect src/a.ts' }],
      maxOutputTokens: 1024,
      signal: new AbortController().signal,
      tools: [{ name: 'review_read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
      onToolCall: async call => ({ callId: call.id, content: 'export const x = 1' }),
    })
    expect(result._tag).toBe('Ok')
    if (result._tag === 'Ok') {
      expect(result.value.text).toBe('{"findings":[]}')
      expect(result.value.usage).toEqual({ inputTokens: 240, outputTokens: 30, costUsd: null })
    }

    // Rejects unregistered tool calls.
    const badProvider = createOpenAICompatibleProvider(
      { baseUrl: 'https://api.example.test/v1', model: 'gpt-6.2-sol', apiKey: 'test-key' },
      {
        fetch: async () => new Response(JSON.stringify({
          choices: [{
            finish_reason: 'tool_calls',
            message: { role: 'assistant', content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'shell_exec', arguments: '{}' } }] },
          }],
          usage: { prompt_tokens: 50, completion_tokens: 10 },
        }), { status: 200 }),
      },
    )
    if (badProvider._tag !== 'Ok')
      return
    const rejected = await badProvider.value.generate({
      messages: [{ role: 'user', content: 'Hi' }],
      maxOutputTokens: 256,
      signal: new AbortController().signal,
      tools: [{ name: 'review_read', description: 'Read', parameters: { type: 'object' } }],
      onToolCall: async call => ({ callId: call.id, content: '' }),
    })
    expect(rejected._tag).toBe('Err')
  })
})
