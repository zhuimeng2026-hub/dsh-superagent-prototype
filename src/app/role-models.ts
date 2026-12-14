/** Resolves and seeds per-role default models on newly created sessions without mutating the global DSH default. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { RoleModel } from '../policy.ts'

/** Resolve a configured route through the live provider; catalog membership is not a restriction. */
export async function resolveRoleModel(ctx: Context, model: RoleModel): Promise<ModelSelection> {
  const value = await ctx.llm.resolveCallConfig({ provider: model.provider, model: model.model,
    ...(model.reasoningEffort ? { reasoningEffort: ReasoningEffortId(model.reasoningEffort) } : {}) })
  return { provider: value.provider, model: value.model, ...(value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {}) }
}

/**
 * Whether a provider still has an adapter registered.
 *
 * A Session's persisted request header names the provider its earlier turns
 * used. When that provider is gone — a gateway was renamed, a plugin was
 * removed — every later request on that Session fails with `NO_ADAPTER`, and
 * the Session can no longer work at all. This answers whether that happened.
 *
 * The answer is local: it reads the registered routes, so it costs no request.
 */
export function providerRoutable(ctx: Context, provider: string): boolean {
  return ctx.llm.listProviders().some(route => route.id === provider)
}

/**
 * Seed a role's configured model onto a session before its first request.
 *
 * A later manual or durable selection is left intact: the Session that already
 * carries a `model/selection` event keeps the model somebody chose.
 *
 * A Session that only carries a request **header** has no such choice — the
 * header records the provider its earlier turns happened to use, and that
 * provider may no longer exist. Then the Session would fail every request with
 * `NO_ADAPTER`, so the role's configured model is seeded instead. A header
 * whose provider still resolves is respected, so an operator's choice of
 * provider survives.
 */
export async function initializeRoleModel(ctx: Context, agent: Agent, model: RoleModel | null): Promise<void> {
  if (!model) return
  if (agent.session.snapshotEvents().some(event => event.type === 'model/selection')) return
  const header = agent.session.requestHeader()
  if (header && providerRoutable(ctx, header.config.provider)) return
  const selected = await resolveRoleModel(ctx, model)
  // Avoid selectModel because it mutates the global DSH default; inject the selection for the initial request only.
  agent.session.append('model/selection', selected)
  let initial = true
  let assembled: ModelSelection | undefined
  agent.ctx.effect(() => {
    const disposers = [
      agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
        const selection = initial ? selected : undefined
        const result = await next()
        assembled = selection
        return selection ? { ...result, variables: { ...result.variables, provider: selection.provider, model: selection.model } } : result
      }, { prepend: true }),
      agent.ctx.on('agent/request', async (_payload, next) => {
        const result = await next()
        if (!assembled) return result
        const { reasoningEffort: _inherited, ...rest } = result
        return { ...rest, ...assembled }
      }, { prepend: true }),
      ctx.on('session/event', (session, event) => {
        if (session === agent.session && (event.type === 'request/header' || event.type === 'model/selection')) initial = false
      }),
    ]
    return () => disposers.forEach(dispose => dispose())
  })
  await ctx.sessionPersistence.flush()
}
