# 🧩 dsh-moa-native

<div align="center">

**Native Mixture-of-Agents for DeepSeek Harness — generation-time fusion**: reference models produce pre-run drafts in parallel every turn; the single acting model executes with full tooling.

<p>
  <a href="https://www.npmjs.com/package/dsh-moa-native"><img src="https://img.shields.io/npm/v/dsh-moa-native?style=flat-square&color=cb3837" alt="npm version"></a>
  <a href="https://github.com/DDL095/dsh-moa-native/blob/master/LICENSE"><img src="https://img.shields.io/badge/license-MIT-10b981?style=flat-square" alt="MIT License"></a>
  <a href="https://github.com/topics/dsh-plugin"><img src="https://img.shields.io/badge/DSH-Plugin-8b5cf6?style=flat-square" alt="DSH Plugin"></a>
  <img src="https://img.shields.io/badge/Node-%3E%3D22.19-f59e0b?style=flat-square" alt="Node >= 22.19">
</p>

<p><b>English</b> | <a href="README.zh.md"><b>中文说明</b></a></p>

<img src="docs/banner.svg" alt="dsh-moa-native banner" width="720">

</div>

---

## What it solves

A single model has blind spots. In long sessions you want a few models reviewing the situation behind every reply — without switching tools, copy-pasting, or giving up tool use. dsh-moa-native internalizes that loop: **picking one model entry runs the whole MoA pipeline for the session**.

```
user message ──► refs consulted in parallel (private drafts, mutually unaware)
                      │
                      ▼
                guidance anchored at the beat message (default; guidance_anchor:false
                → trailing) — never pollutes session history, never breaks KV prefix caching
                      │
                      ▼
                aggregator (acting model) executes with full tooling ──► reply
```

## Recommended mode (advanced)

**F mirror + 3-4 heterogeneous blank-injection refs + a single aggregator + the parallel-plan discipline** — one glance:

![Recommended mode](docs/recommended-mode.svg)

- Every ref uses the `__blank__` injection (zero instruction, pure continuation — pure model-family signal, no persona noise);
- The aggregator uses `agg_forrefsblank` (candidate action plans: where a draft agrees with your own judgement it is worth more weight, disagreements are judged independently, all actions executed by the aggregator itself);
- The factory `default` stays Hermes-aligned (review-style refs with the default injection) — start there, switch to the recommended combo once familiar.

Full part-by-part, parameter-by-parameter walkthrough: [architecture.svg](docs/architecture.svg).

## Tiered rhythm (v4.4.0)

**Heavy models steer every *m* steps, flash models patrol every *n* steps, and every other step reuses the last beat — free while that beat is still cached (a cache miss refills with the patrol roster).**

![Tiered rhythm](docs/tiered-rhythm.svg)

- **Cadence is the fourth tier** — `user_turn` (once per user turn, cheapest), `per_iteration` (every step), `every_n×N` (skip N steps after each fan-out, so the period is N+1 steps), and `tiered` (the rhythm below);
- **Two roles, two periods**: the *steering* beat asks heavy models (`@max` / `@xhigh`) whether the direction is still right — every *m* steps; the *patrol* beat asks flash refs whether the execution has drifted — every *n* steps;
- **Non-beat steps are frozen**: the previous beat's guidance is reused verbatim, at zero ref cost;
- **One beat, one job**: when a step is due for both, steering wins and the patrol beat is suppressed;
- **Where the rosters live**: `cadence_tiered.steering` (the heavy models) and `cadence_tiered.patrol` (the flash models — omit it to keep patrol following `refs`); under the tiered cadence a recipe's own `refs` are just the patrol fallback pool;
- **The model never sees the rhythm itself**: beat vocabulary, failures and scale stay host-side (trace + console only) — the injected text carries no beat words, no failure notices and no counts (block *count* remains a first-order proxy, as the design doc states honestly).

## Relay mode — serial model rotation with cross-model reasoning carry-over

**The parallel mode above is about breadth: several models think about the same step. Relay mode is about cost: one model thinks hard for the first few steps, then a cheaper model executes the rest — and the full reasoning carries across the model boundary.**

```jsonc
"relay-M4轮换": {
  "refs": [],
  "aggregator": "minimax-cn-direct/MiniMax-M3.1-Flash@max",
  "relay": {
    "chain": [
      { "model": "minimax-cn-direct/MiniMax-M4",        "turns": 3, "effort": "max" },
      { "model": "minimax-cn-direct/MiniMax-M3.1-Flash", "turns": 8, "effort": "max" }
    ],
    "passReasoning": true
  }
}
```

- **A single-provider MiniMax (`minimax-cn-direct`) `openai-responses` (OpenAI Responses API) setup** — both segments share one provider and the same `api: openai-responses` (baseURL `https://api.minimaxi.com/v1`): the exact shape where cross-model reasoning carries over natively. `relayFlattenReasoning` keeps reasoning native only for a **same-provider + same-api** model change (with Responses-API encrypted reasoning, `encrypted_content`); across providers or API protocols it is flattened to text. This carry-over depends on the pi-ai `transform-messages.js` patch — the pi-ai revision guide: [docs/RELAY-DSH-PATCH.md](docs/RELAY-DSH-PATCH.md).
- **No ref fan-out** — a relay recipe runs exactly one model per step, rotating through `chain` by `off = step % period` (`period = Σ turns`);
- **Step counter resets on every real user message** (only `source.kind === "user"` messages count — goal continuation rounds and injected snapshots do not reset), so every turn starts at the flagship segment;
- **Reasoning carries across models**: `relayFlattenReasoning` keeps reasoning native when the target model accepts it (same provider + API, encrypted reasoning present), and flattens it to text otherwise — nothing is truncated or summarised. That no-truncation statement describes the `passReasoning` (default true) path; with `passReasoning:false` the flatten step is skipped and messages are sent as-is — an existing reasoning block is not force-stripped and may still travel;
- **Limits**: >12 segments or >256 turns per period are rejected fail-loud; per-segment `turns` is **clamped** to 1–64 (<1 becomes 1, >64 becomes 64) — not an error;
- **Logs**: `relay 第 <step> 步 → segN(<model>@<effort>) 平移= 历史reasoning=<blocks> 原生保留=<messages> 转text=<blocks> 轮=<turnSeq>` — `step` is the session-wide counter, `轮` is the user-turn sequence.
- **Beat observability**: the dock badge and the trace panel show `第N步·segX/Y·轮M` (a new-turn first beat is tagged 新轮旗舰); `live.json` `entry.relay` carries `{step, seg, segCount, turnSeq, reset}` and trace entries carry `relay.reset`.

### Relay vs. parallel mode — pick by intent

| | Parallel (refs fan-out) | Relay (serial rotation) |
|---|---|---|
| LLM calls per step | 1 aggregator + N refs in parallel | exactly 1 |
| Token cost | N full-context ref calls | one call, and the cheap segment takes most steps |
| What you buy | breadth of thought / cross-family review | cost reduction with flagship-grade thinking up front |
| Subagent behaviour | gated by `subagent_policy` (default `passthrough` → straight to aggregator, zero refs) | governed by **`relay.subagent`** (default `inherit` → follows the relay chain); `subagent_policy` does not apply |
| Subagent step counting | n/a | `inherit`: each subagent has its own `sessionId`, so **it restarts from segment 1 independently** — no shared cadence with the main session |

**`relay.subagent` — the sub-agent tier** (2026-12-14), independent of `subagent_policy`: **`inherit`** (default) — the sub-agent walks the same chain, independently from segment 1 on its own session counter; **`segment:N`** — pin the sub-agent to segment N's model and effort (no rotation, no counter consumption); **`recipe:<name>`** — route the sub-agent through another relay recipe's chain (e.g. `recipe:relay-Qwen轮换`; the target must exist and carry a non-empty relay chain, no recursive resolution). `relayChainNormalize` rejects an invalid `relay.subagent` fail-loud; at recipe load the subagent field alone is retried without `subagent` — a valid chain is kept and the tier degrades to `inherit` with a config warning (only an invalid `chain` drops the whole relay). `cheapest` is retired (still parses, no longer offered).

**Why `subagent_policy` does not apply here**: relay exists to save quota, and that saving holds inside subagents too — a subagent that inherits the relay route (by omitting `provider`/`model`) gets the same cost profile. The gate check for relay recipes sits *before* the main/subagent origin check, so `subagent_policy` does not apply.

### ⚠️ Relay requires one patch to a DSH dependency

**This is the only DSH-side module the relay feature touches**, and it is what separates "relay works" from "relay works with reasoning intact":

| | |
|---|---|
| File | `@earendil-works/pi-ai` → `dist/api/transform-messages.js` |
| Size | 32-line patch, one hunk |
| Patch | `patches/pi-ai-cross-model-ec.patch` |
| Applier | `node scripts/apply-pi-ai-relay-patch.mjs` (idempotent, anchors A=1 B=1) |
| Effect | allows a reasoning block to survive a **same-provider + same-API model change** when it carries Responses-API encrypted reasoning |
| Without it | **relay is refused** (`RELAY_PREFLIGHT_FAILED`): the enable gate is fail-closed. Run `apply-pi-ai-relay-patch.mjs --apply`, then restart dsh web. (Only if you explicitly set `relayPreflight: false` does relay run in the legacy flattened-text fallback.) |

The patch modifies an **upstream npm package**, so **any DSH / pi-ai upgrade invalidates it** — re-run the applier after upgrading. Full details, verification steps and rollback: **[docs/RELAY-DSH-PATCH.md](docs/RELAY-DSH-PATCH.md)**.

## Install

```bash
dsh plugin --profile web add dsh-moa-native
```

> ⚠ **npm notice** — the npm registry's `latest` may lag behind this README; this README documents the source-repo 4.7.5. If the command above installs an older version, use the GitHub Release tarball `dsh-moa-native-4.7.5.tgz` (or a source checkout) and install from that path.

Restart the instance and refresh the browser. The config file lives at `<DSH_HOME>/profiles/<profile>/moa-native.config.json` — each profile keeps its own lineup (per-profile isolation since v4.5.3; earlier releases always read the `web` profile's file, so a Desktop-profile panel could overwrite your web config).

## Quick start

1. Settings → **MoA-Native console**: pick 3-4 reference routes (flash tiers work well — fast and cheap) and one aggregator (the model you want to keep). **This step is mandatory on first install** — the factory lineup is only an example and must point at your own configured providers/models. Since references are framed as the aggregator's own pre-run drafts, you can skip a ref that shares the aggregator's model (saves one route). Seeing a model tagged **（表外 / off-catalog）** in a dropdown? That entry is referenced by the current config but absent from this environment's model catalog — typically a lineup migrated from another profile/machine, or the factory example pointing at providers you don't have. The console's top warning banner lists all off-catalog entries at once; re-pick those routes from in-catalog models and the banner clears itself.
2. Save (hot-reloads), then select a **moa-native** entry in the session model picker — `default` or any recipe you saved.
3. Chat normally. Fusion happens every turn; `/moaR` `/moaF` temporarily switch the **reference view** (lineup, aggregator, and cadence stay with the current entry; the console shows the live *slash preview*). Subagent sessions stream straight through the aggregator by default (zero fanout) — switch via the *subagent gating* dropdown (7 tiers: 3/5/8/10/15/20/30).

## Highlights

**Config as model** — `default` and every recipe appear as model entries on the provider page; a recipe is a full preset (lineup, mode, cadence, params).

**Three-level model picker** (identical to the session UI) — provider → model → effort for every route.

**Injection modules** — each route's trailing note is a visible, editable text module: built-in default (Hermes-style), blank (zero injection), or any custom one. No hidden personas, no output-length contracts.

**Two reference modes** — the default is **F**; pick R when the input bill matters more than perfect fidelity:
- **F · full mirror** *(default)* — references see exactly what the acting model sees; KV prefix cache hit rates above 90%. **Costs the most**: every reference route bills the full system + tools + history on every beat, so the input spend scales with conversation length. The recommended lineup (F + blank-injection flash refs + tiered cadence + anchored guidance) exists precisely to keep this bill low — flash-tier refs, frozen reuse between beats, −36% uncached tokens vs the trailing form.
- **R · trimmed view** — Hermes-style tool-result trimming; drops the system prompt, folds tool results. The economy lane. Its overall window is **per-model dynamic** (4.5.2): each route's budget comes from its own registered context window — `(window × 0.9 − 8192) × 1.5` chars, the whole fleet flying on the minimum, so a 64k ref tightens the view and a 1M ref sees more. Tool results truncate at Hermes' own 4,000 chars (`ref_tool_result_budget`); `ref_input_char_budget`, when set, caps the dynamic budget. Unknown windows ride the conservative 128k baseline (warned once; fill `contextWindow` in `DSH-MoA-model-registry.json` to enable exact adaptation).

**Subagent gating** — `subagent_policy` has five states: `passthrough` (default — subagent sessions pass straight through the aggregator, zero refs), `{every_n: N}` (every Nth subagent request gets a full fan-out), `full` (subagent sessions get the same full fan-out as the main session), `replica` (the subagent runs the full engine at its own cadence), and `{mode:"beat", lane:"patrol"|"steering", every:N}` (a single-lane beat every N steps). Design rationale: [SUBAGENT-GATING-DESIGN.md](docs/SUBAGENT-GATING-DESIGN.md).

**Run traces** — four-level drill-down: sessions (workspace-isolated) → turns → per-model cards → full advisory text. Cold-start backfill from daily zstd archives; **inputs are never persisted**.

**Fail-loud** — a failing reference route is reported as-is, never silently replaced.

## Theory positioning

Comparison with the MoA paper (arXiv:2406.04692), Hermes `/moa`, and community dsh-moa plugins — inheritance, superseding forms, and honest boundaries: [THEORY-POSITION.md](docs/THEORY-POSITION.md).

## Configuration

`~/.dsh/profiles/web/moa-native.config.json` (panel saves hot-reload):

```jsonc
{
  "refs": [                                 // direct lineup; or use named recipes
    "provider-a/model-flash@high",          // string = default injection
    { "model": "provider-b/model-x@max", "injection": "__blank__" } // object = explicit injection module
  ],
  "aggregator": "provider-c/main-model@max",
  "aggInjection": "agg_forrefsblank",       // parallel-plan discipline (recommended); default agg_default
  "mode": "F",                              // F full mirror (default, zero info gap, highest input cost) | R trimmed view (economy)
  "ref_tool_result_budget": 4000,           // R only: per-tool-result truncation budget (chars; Hermes lineage default 4000)
  "ref_input_char_budget": null,            // R only: cap on the per-model dynamic budget (unset = purely dynamic; window-derived)
  "cadence": "user_turn",                   // user_turn | per_iteration | {every_n: 2} | "tiered"(see above)
  "subagent_policy": "passthrough",         // subagent gating: passthrough | {every_n: 5} | full
  "injections": { "critic": "Your first duty is to scrutinize…" },
  "recipes": { "my-lineup": { "refs": ["..."], "aggregator": "...", "mode": "F" } },
  "prices": { "provider-a/model-flash": { "in": 0.2, "out": 0.8 } },  // optional cost estimates
  "trace": true
}
```

## HTTP endpoints

| Endpoint | Description |
|---|---|
| `GET /moa-native/panel.json` | Config + model tables |
| `GET /moa-native/trace.json?limit=&ws=` | Run traces |
| `GET /moa-native/trace-archive.json?date=YYYYMMDD` | Daily archive read |
| `GET /moa-native/efforts.json?provider=&model=` | Effort tiers |

## Design boundaries

- guidance is a **per-request injection** and never enters session history — refs originals are invisible in the session UI by design (see the trace panel instead);
- references are pure advisers with no tool execution; the acting model decides what to adopt;
- complementary to "competitive draft" MoA (multiple full answers then a verdict): this plugin targets **per-turn continuous quality lift**.

## License

MIT
