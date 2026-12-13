# 009 Model pool

This document describes the model pool this deployment runs on: the gateway
every agent reaches, the models it serves, and the two channels that answer
differently from each other. It builds on
[006 Deployment](006-deployment.md) and the roles in
[003 Execution](003-execution.md).

The pool is a property of the machine, not of the bundle. The bundle asks for
a provider and a model; this document says which ones exist and why.

## The gateway

Every agent on this machine reaches **one** gateway: `new-api`, at
`https://aikey4k.mengxa.com:8443`. There is no local proxy in front of it.
Claude Code points at it directly through `ANTHROPIC_BASE_URL`, and
dsh-superagent points at it through the `llm-pi-ai` provider in the profile
patch. Both use one credential, a single key that the gateway calls its own.

The gateway is `new-api` (the upstream project at `new-api/`), so the name
`aikey4k` in a provider id is this machine's label for it, not a second
service. Its catalog lists **90 models**, and it serves two wire protocols:
`/v1/messages` (Anthropic) for Claude Code and `/v1/chat/completions`
(OpenAI-compatible) for dsh-superagent's `pi-ai` adapter.

A model reaches the gateway under one of two names, and they do not mean the
same thing:

| Name | What the gateway does with it |
| --- | --- |
| `MiniMax-M3.1-Flash-Preview` | One channel, one model. The `-Preview` suffix is the channel's own name for it. |
| `aikey4k/MiniMax-M3.1-Flash-Preview` | The same channel, named the way a pool-qualified id is. |

A bare name is the one to reach for. A pool-qualified id pins the request to
that pool, which matters only where the gateway serves the same model on more
than one channel.

## The models this deployment uses

The profile patch declares the models the agents may pick, each with the
context window and output cap it is told to respect:

| Model | Context | Max output | Used for |
| --- | --- | --- | --- |
| `MiniMax-M3.1-Flash-Preview` | 1000000 | 32768 | the default model; Claude Code's opus tier |
| `MiniMax-M3` | 1000000 | 32768 | the Eval role — the orchestrator's own Session |
| `MiniMax-M2.7` | 204800 | 51200 | a cheaper channel |
| `kimi-k3.1-pro` | 1000000 | 65536 | an alternative when the MiniMax channels are busy |
| `qwen3.8-27b` | 262144 | 32768 | an alternative |
| `glm-5.3` | 1000000 | 131072 | an alternative |
| `qiniu/conatus-free` | 131072 | 32768 | the Executor role — the worker's own Session |

`qiniu/conatus-free` is declared explicitly even though the gateway's catalog
does not describe it, and it needs the wire protocol named at the route level
(`api: openai-completions` beside `baseURL` and `apiKeyEnv`), because the
harness refuses a model whose protocol it cannot infer. It is a free channel
with a global rate limit, so a request that carries `thinking: disabled` is
routed to it and can come back `free_campaign_global_limit`.

That limit is **intermittent, and it clears by itself**: the same request that
was refused answers on the next attempt, and a request sent a moment later
succeeds without anything being changed. It counts requests rather than
locking the channel for a period, so a worker that sees one refusal should
retry rather than conclude that the channel is spent. Two things reach it —
a request that asks for no thinking, and a burst of ordinary requests against
the same free channel — and both answer the same way.

The two roles are what the panel stores under Settings → Evaluation and
Settings → Execution. The Eval role is the orchestrator's own Session, which
judges candidates and answers people; the Executor role is the worker's
Session, which runs Tickets. The Executor runs Tickets that are long and
numerous, so it starts on the free channel and spends a paid one only when
that channel is out of its limit.

## The one request shape that behaves differently

**A request with `thinking: disabled` is not answered by the paid MiniMax
channels.** Asked that way, the gateway routes it to the free channel
instead, and the free channel answers with its own limit:

```
{"error":{"type":"free_campaign_global_limit",
  "message":"Too many requests for this free model ..."}}
```

Asked without the field, or with `thinking: {"type":"adaptive"}`, the same
model answers normally:

```sh
curl -s https://aikey4k.mengxa.com:8443/v1/messages \
  -H 'content-type: application/json' -H 'anthropic-version: 2023-06-01' \
  -H "x-api-key: $AIKEY4K_API_KEY" \
  -d '{"model":"MiniMax-M3.1-Flash-Preview","max_tokens":16,
       "messages":[{"role":"user","content":"say OK"}]}'
```

`MiniMax-M3` accepts the shape either way, so the Eval role is unaffected.

The refusal is not the channel being spent for a period. Asked twice in a
row, the same free-channel request answers the second time:

```sh
# the first may be refused, the next answers
for i in 1 2; do
  curl -s https://aikey4k.mengxa.com:8443/v1/chat/completions \
    -H "Authorization: Bearer $AIKEY4K_API_KEY" -H 'content-type: application/json' \
    -d '{"model":"qiniu/conatus-free","max_tokens":16,
         "messages":[{"role":"user","content":"say OK"}]}' \
    | jq -c '{model, error: .error.type}'
done
```

```
{"model":"qiniu/conatus-free","error":null}
{"model":"qiniu/conatus-free","error":null}
```

A worker that meets this refusal should retry it: nothing has to be changed
for the next attempt to succeed, and a Ticket that fails on it is a Ticket
that lost a turn to a limit that had already cleared.

A second channel answers differently for a second reason. `qiniu/conatus-free`
is a reasoning model: it spends its output tokens on thinking before it
answers, so a small `max_tokens` returns a `finish_reason` of `length` with
the answer still unwritten. The worker's own requests are long, and the
channel is given the room it needs.

## How each side is pointed at the gateway

### Claude Code

`~/.claude/settings.json` carries the gateway's address and the models, in the
`env` section:

```json
"ANTHROPIC_BASE_URL": "https://aikey4k.mengxa.com:8443",
"ANTHROPIC_AUTH_TOKEN": "<the gateway's own key>",
"ANTHROPIC_DEFAULT_OPUS_MODEL": "MiniMax-M3.1-Flash-Preview",
"ANTHROPIC_DEFAULT_SONNET_MODEL": "qiniu/conatus-free",
"ANTHROPIC_DEFAULT_HAIKU_MODEL": "deepseek-v4.1-flash-1017",
"CLAUDE_CODE_MAX_CONTEXT_TOKENS": "1000000"
```

The `model` field names a tier, so `--model opus`, `--model sonnet` and
`--model haiku` each land on the model named above. The key is the gateway's
own, and it is the same key dsh-superagent uses.

There is no `alwaysThinkingEnabled` here, and none is needed: the gateway
routes a thinking-off request to a different channel rather than refusing it,
so there is no request shape that fails outright. The cost of that behaviour
is paid by the free channel's limit, which is why the opus tier is the
`MiniMax-M3.1-Flash-Preview` channel and the sonnet tier is the free one.

### dsh-superagent

The profile's `llm-pi-ai` entry carries the same gateway, over the
OpenAI-compatible protocol:

```yaml
- id: llm-pi-ai
  config:
    providers:
      aikey4k:
        api: openai-completions
        baseURL: https://aikey4k.mengxa.com:8443/v1
        apiKeyEnv: AIKEY4K_API_KEY
        displayName: aikey4k（直连，不走 magpie）
        models:
          - id: MiniMax-M3
            name: MiniMax-M3 · aikey4k
            contextWindow: 1000000
            maxTokens: 32768
            input: [text]
```

The credential is the `AIKEY4K_API_KEY` variable, resolved from
`~/.dsh/.env`, which the systemd unit loads as an environment file. The same
key serves the web-search model.

The profile's `agent-default-model` names the model a Session falls back to
when the panel gave it no role model.

A model the gateway's catalog does not describe has to be declared in full:
its protocol at the route level, and its context window and output cap on the
entry. A declared model without them is refused at startup, and the refusal
names what is missing.

## Reading the traffic

The gateway records every request it routed, each line naming the model asked
for, the channel that served it, and the status. Two checks are worth knowing:

```sh
# every failure, with the reason the pool gave
jq -r 'select(.status!=200) | "\(.model): \(.error)"' \
  <new-api's routing log>/$(date +%F).jsonl
```

A `free_campaign_global_limit` in that column means the request was routed to
the free channel and met its global limit. It is worth reading as a delay
rather than a fault: the limit counts requests and clears by itself, so the
request that follows the refusal in the same log usually succeeds against the
same model. A Ticket that failed on one of these lost a turn, not its model.

## Checking the pool

```sh
curl -s https://aikey4k.mengxa.com:8443/v1/models \
  -H "Authorization: Bearer $AIKEY4K_API_KEY" | jq '.data | length'
```

The count is 90. A request that should reach a channel, asked by hand:

```sh
curl -s https://aikey4k.mengxa.com:8443/v1/messages \
  -H 'content-type: application/json' -H 'anthropic-version: 2023-06-01' \
  -H "x-api-key: $AIKEY4K_API_KEY" \
  -d '{"model":"MiniMax-M3.1-Flash-Preview","max_tokens":32,
       "messages":[{"role":"user","content":"say OK"}]}'
```

Answering `OK` means the channel is reachable.
