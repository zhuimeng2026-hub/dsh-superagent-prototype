import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * 009 Model pool describes the pool this deployment runs on: the gateway every
 * agent reaches, the models it serves, and the request shape that behaves
 * differently. It is a property of the machine, not of the bundle, so these
 * checks read the machine's own configuration — the DSH profile patch and
 * Claude Code's settings — and are skipped where there is none.
 *
 * The patch is YAML, and this project depends on no YAML parser, so it is read
 * as text: the anchors below (`- id:`, `baseURL:`, `apiKeyEnv:`) are fixed in
 * the patch the harness writes, and a change to them shows up here.
 */
const PATCHES = [
  join(homedir(), '.dsh', 'profiles', 'superagent', 'cordis.patch.yml'),
  join(homedir(), '.dsh', 'profiles', 'headless', 'cordis.patch.yml'),
]
const CLAUDE = join(homedir(), '.claude', 'settings.json')
const present = PATCHES.some(path => existsSync(path))
const read = (path: string): string => readFileSync(path, 'utf8')
const doc = read(join(process.cwd(), 'docs', '009-model-pool.md'))

interface ClaudeSettings { env?: Record<string, string>; model?: string }

const patches = PATCHES.filter(path => existsSync(path)).map(read)

/** The text of one top-level profile entry, up to the next one. */
function entry(patch: string, id: string): string {
  const start = patch.indexOf(`- id: ${id}`)
  if (start < 0) return ''
  // the next top-level entry: `- id:` at the left margin, not an indented one
  const rest = patch.slice(start + 1)
  const next = rest.search(/^- id: /m)
  return patch.slice(start, next < 0 ? undefined : start + 1 + next)
}

/** The model ids a patch declares under its `llm-pi-ai` provider. */
function declaredModels(patch: string): string[] {
  const section = entry(patch, 'llm-pi-ai')
  const models = section.indexOf('models:')
  if (models < 0) return []
  return [...section.slice(models).matchAll(/^\s+- id: (.+)$/gm)].map(match => match[1]!.trim())
}

/** The route a patch points its provider at. */
function route(patch: string): { baseURL?: string; apiKeyEnv?: string; api?: string } {
  const section = entry(patch, 'llm-pi-ai')
  if (!section) return {}
  const value = (key: string): string | undefined => {
    const found = section.match(new RegExp(`^\\s+${key}: (.+)$`, 'm'))
    return found?.[1]?.trim().replace(/^["']|["']$/g, '')
  }
  return { baseURL: value('baseURL'), apiKeyEnv: value('apiKeyEnv'), api: value('api') }
}

/** The model a patch names as its default. */
function defaultModel(patch: string): string | undefined {
  const section = entry(patch, 'agent-default-model')
  return section.match(/^\s+model: (.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, '')
}

describe('009 Model pool', () => {
  it('names every model the machine declares, and no model it does not', () => {
    if (!present) return
    const live = new Set(patches.flatMap(declaredModels))
    expect(live.size).toBeGreaterThan(0)
    for (const model of live) expect(doc).toContain(`\`${model}\``)
  })
  it('names no model the machine does not declare', () => {
    if (!present) return
    const live = new Set(patches.flatMap(declaredModels))
    // the table's model column: every backticked id in a table row that names a model
    const rows = doc.split('\n').filter(line => line.startsWith('| `') && line.includes('|'))
    const named = rows.flatMap(row => [...row.matchAll(/`([^`]+)`/g)].map(match => match[1]!))
    for (const name of named) {
      // a group-qualified id is the same model, named with its pool
      const bare = name.startsWith('aikey4k/') ? name.slice('aikey4k/'.length) : name
      if (!/^[A-Za-z]/.test(bare)) continue
      expect(live.has(bare) || live.has(name)).toBe(true)
    }
  })
  it('says where the gateway is, the way the machine is pointed at it', () => {
    if (!present) return
    for (const patch of patches) {
      const { baseURL, apiKeyEnv } = route(patch)
      if (!baseURL) continue
      expect(doc).toContain(baseURL)
      if (apiKeyEnv) expect(doc).toContain(apiKeyEnv)
    }
  })
  it('says which model each role uses, the way the machine is set up', () => {
    if (!present) return
    for (const patch of patches) {
      const model = defaultModel(patch)
      if (model) expect(doc).toContain(`\`${model}\``)
    }
  })
  it('names the free channel, whose limit is the one that bites', () => {
    if (!present) return
    const live = new Set(patches.flatMap(declaredModels))
    if (!live.has('qiniu/conatus-free')) return
    expect(doc).toContain('qiniu/conatus-free')
    expect(doc).toContain('free_campaign_global_limit')
  })
  it('says the free channel clears its own limit, so a worker retries', () => {
    // the limit counts requests rather than holding the channel for a period;
    // a doc that left that out would send a reader to swap the model instead
    if (!present) return
    const live = new Set(patches.flatMap(declaredModels))
    if (!live.has('qiniu/conatus-free')) return
    // both halves of the fact: the limit passes, and the answer is to retry
    expect(doc).toMatch(/intermittent|clears by itself/)
    expect(doc).toMatch(/should retry|retry it|retries/)
  })
  it('says that a model the catalog does not describe has to be declared in full', () => {
    // the harness refuses a model whose protocol it cannot infer; the free
    // channel is one, and the doc has to say so or the next reader repeats the
    // mistake
    if (!present) return
    if (!new Set(patches.flatMap(declaredModels)).has('qiniu/conatus-free')) return
    expect(doc).toMatch(/route level|route's `api`/)
  })
  it('says how the thinking-off request behaves', () => {
    // a request that asks for no thinking is routed to the free channel, and
    // the free channel's limit answers it
    expect(doc).toContain('thinking: disabled')
    expect(doc).toContain('free_campaign_global_limit')
  })
  it('keeps the picker consistent with what the agent is shown', () => {
    if (!present || !existsSync(CLAUDE)) return
    const settings = JSON.parse(read(CLAUDE)) as ClaudeSettings
    const options = (settings as { modelPicker?: { options?: { model: string }[] } }).modelPicker?.options ?? []
    if (options.length === 0) return
    const live = new Set(patches.flatMap(declaredModels))
    for (const option of options) {
      const id = option.model.replace(/\[1m\]$/, '')
      const bare = id.startsWith('aikey4k/') ? id.slice('aikey4k/'.length) : id
      if (!live.has(bare) && !live.has(id)) expect(doc).toContain(id)
    }
  })
})
