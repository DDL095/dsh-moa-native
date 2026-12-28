# relay chain 修订日志

本文件记录**本地修订**（相对上游/原始实现）。目的：DSH 或 pi-ai 升级后，能按日志逐条重放，不用凭记忆。

> 纪律：每条 = 一个可独立回滚的变更。演进过程不写在本文件（那是 git 的职责）；本文件写**当前生效的修订清单**。

## 修订条目格式

```
### R-<序号> <一句话标题>
- 状态: active | superseded | reverted
- 落点: <文件> :: <函数名> :: <稳定定位字符串>
- 改了什么: 一句话
- 为什么: 一句话（含证据）
- 怎么验: 可执行命令或可观测信号
- 怎么撤销: 一句话（git revert 该 commit，或按本条反向改）
- 关联: 相关文档章节 / commit hash
```

---

## R-1 跨模型 flatten 只在换模型时发生

- 状态: active
- 落点: `host.mjs` :: `relayFlattenReasoning` :: `const canKeep = !!(tp && tm);`
- 改了什么: 加同模型/跨模型分流 —— 同模型**保留原生 reasoning 块**（带 `thinkingSignature`），跨模型才 flatten 成文本。
- 为什么: 同模型 flatten 会把原生 reasoning 降级成 text ⇒ 绕过 pi-ai 签名保真重放（厂商要求原样回传）⇒ 签名保真全程失效；且每步把全部历史推理以 text 注入（生产实测 60 块/步）。
- 怎么验: 生产日志 `原生保留=N条 转text=M块`；`node scripts/verify-relay-chain.mjs` 26/26
- 怎么撤销: git revert `bdd20fa`
- 关联: §1、§2.1；commit `bdd20fa`

## R-2 跨模型 flatten 输出不带标签

- 状态: active
- 落点: `host.mjs` :: `relayFlattenReasoning` :: `"\n" + b.text + "\n"`
- 改了什么: flatten 出来的文本从 `<reasoning>\n...\n</reasoning>\n` 改为**无标签纯文本**。
- 为什么: 模型会模仿注入历史里的标签，用闭合标签 `</reasoning>` 把正文写进 thinking 通道（泄漏）。实测修复前 376 块中 8 个含 `</reasoning>`（2.1%），启用后 228 块中 60 个（26.3%）。依据 pi-ai `openai-completions.js` L920-930 注释 *"no tags to avoid model mimicking them"*。
- 怎么验: 生产日志无 `relay 标签逃逸` warn；`node scripts/verify-relay-chain.mjs` 26/26
- 怎么撤销: git revert `4746211` 的该 hunk（**注意：撤销会恢复泄漏**，不建议）
- 关联: §6；commit `4746211`

## R-9 Kimi 跨模型可读摘要放行

- 状态: active
- 落点: `pi-ai/dist/api/transform-messages.js` :: `transformMessages` :: `[dsh-kimi-reasoning-replay]`
- 改了什么: 跨模型 thinking 的放行条件由「`encrypted_content` 非空」扩为「`encrypted_content` 非空 **或**(`kimi-coding` + `openai-responses` 且 reasoning item 的 `summary`/`content` 非空)」。
- 为什么: Kimi 不签发加密思考(响应无 `encrypted_content`),但实测会采用回放的可读摘要(代号探针 Pro/Flash 均命中)⇒ 原条件对 Kimi 永远不放行,跨模型思考必丢。
- 怎么验: `node scripts/apply-pi-ai-relay-patch.mjs --selftest`(27 例,Kimi 3 例+其它 24 例);`node tests/relay-relabel-production-test.mjs`(7/7)。
- 怎么撤销: `node scripts/apply-pi-ai-relay-patch.mjs --revert`,或 git revert 本次 commit。
- 关联: `docs/2026-12-22-kimi-responses-reuse.md`;manifest id `pi-ai-relay-ec-r6`

## R-10 Kimi 缓存 TTL 映射(禁 24h/30m)

- 状态: active
- 落点: `pi-ai/dist/api/openai-responses.js` :: `getPromptCacheRetention` / `getPromptCacheOptions` :: `[dsh-kimi-cache-ttl]`
- 改了什么: 两函数增加 `model` 形参;`kimi-coding` ⇒ `prompt_cache_retention` 恒不发,`prompt_cache_options` = `{mode:"implicit", ttl: long?"1h":"5m"}`;其它 provider 行为逐字不变。
- 为什么: Kimi 只接受 implicit/5m/1h;通用映射会把 `long` 译成 OpenAI 专有的 `24h`(实测 400「prompt_cache_retention is not supported」)或 `30m`。
- 怎么验: `node scripts/apply-pi-ai-relay-patch.mjs --selftest`(TTL 6 例);另用一次性出网探针实测(short=5m / long=1h)。
- 怎么撤销: `node scripts/apply-pi-ai-relay-patch.mjs --revert`。
- 关联: R-9；`docs/2026-12-22-kimi-responses-reuse.md`

## R-3 标签逃逸检测

- 状态: active
- 落点: `host.mjs` :: `relayTagEscapeProbe` :: `thinkingSignature === "reasoning_text"`
- 改了什么: ①扫历史 replayState，发现 `reasoning_text` 字段即 warn + `guardLedger(event="reasoning-text-field")`；②流结束后三条件判定（reasoning 含 `</reason` 或成对 `<reasoning>` ∧ 无正文 ∧ 无工具调用）⇒ warn + `guardLedger(event="tag-escape")`。
- 为什么: R-2 的泄漏需要可观测手段才能确认修好、才能发现复发。
- 怎么验: 触发条件满足时日志出现 `relay 标签逃逸`；guard ledger 出现对应 event
- 怎么撤销: git revert `4746211`
- 关联: §6

## R-4 段级 effort 接实时档位源

- 状态: active
- 落点: `host.mjs` :: relay 段 effort 解析（`pick.effort` 附近）
- 改了什么: 段级思考强度改从 provider 实时可用档位取值，不再用静态列表。
- 为什么: 档位随 provider/模型变动，静态列表会给出该模型不存在的档位。
- 怎么验: 段配置里选一个实时不存在的档位时应报错或回退，而非静默发送
- 怎么撤销: git revert `34a4bc4`
- 关联: §10-3；commit `34a4bc4`

## R-5 段级 effort 单一控件

- 状态: active
- 落点: `client.mjs` :: 段级 effort 控件
- 改了什么: 双控件改单一控件，消除控件打架。
- 为什么: 两个可写同一字段的控件会产生不确定状态。
- 怎么验: UI 手测
- 怎么撤销: git revert `d0d9fad`
- 关联: commit `d0d9fad`

## R-6 放行同 provider 跨模型的加密推理(ec)沿袭

- 状态: active
- 落点: `pi-ai/dist/api/transform-messages.js` :: `transformMessages` :: `[dsh-relay-patch]` 标记（两处：`const isSameRoute = ...` 与 thinking 分支的 `if (!isSameModel) { ... }`）
- 改了什么: 上游只要「provider+api+model 三元组」不完全相等就整体丢弃 thinking 块。改为：**同一 `provider`+`api`、仅 `model` 不同，且 `block.thinkingSignature` 能解析出 `{type:"reasoning", encrypted_content:非空}` 时保留该块**；其余一切跨模型情形（跨 provider / 跨 api / ec 为 null 或空 / 非 JSON 签名）**保持上游原样丢弃**。
- 为什么: relay chain 的核心诉求是跨模型传递推理，而 Responses 路径把整个 reasoning item 存进 `thinkingSignature`、回传时原样 push（`openai-responses-shared.js` L653-662 与 L254-256），**唯一阻断点就是这个三元组闸**。实测 MiniMax 的 ec 是「同 provider 跨模型自足」的（M4 ↔ M3.1-Flash 双向 8/8 命中、自足 24/24），故对同 provider 跨模型放行；而 GLM 的 ec 恒 `null`、Kimi 无该键、Qwen 跨模型 ec 实测 0/8（服务端整块丢弃），这些厂商天然不满足条件，自动落回上游丢弃语义 —— **不需要在 pi-ai 里做厂商分支**。
- 怎么验: `node scripts/apply-pi-ai-relay-patch.mjs --selftest` **13/13 PASS**（含 4 例同模型回归、9 例跨模型边界）；`--check` 报「已打」；`node --check` 语法通过。离线单测断言：跨模型同 provider+api 带非空 ec → 保留；ec=null / 无 ec 字段 / ec="" / 非 JSON 签名 / 跨 provider / 跨 api / 无签名明文 → 全部丢弃；同模型 4 例行为与上游完全一致。
- 怎么撤销: `node scripts/apply-pi-ai-relay-patch.mjs --revert`（自动取同目录最新 `.bak-dsh-relay-*`）→ 重启。
- 关联: §4.8、§8 重放规程；脚本 `scripts/apply-pi-ai-relay-patch.mjs`。**升级注意**：本补丁改的是 npm 包内文件，`npm i -g @deepseek-ai/dsh` 会覆盖 ⇒ 升级后先跑 `--check`，报「未打」且锚点各命中 1 次则 `--apply` 重放；报锚点异常说明上游结构已变，须人工复核脚本锚点后再应用。

## R-7 跨模型 ec 沿袭的 relay 侧放行（R-6 联动）

- 状态: active
- 落点: `host.mjs` :: `relayFlattenReasoning` :: `if (rr && rr.provider === tp && typeof rr.api === "string" && rr.api) {` 内新增 `else if (piAiEcPatchPresent() && allReasoningHasEc(rs)) keepNative = true;`；新增辅助 `piAiEcPatchPresent()` / `allReasoningHasEc(rs)`
- 改了什么: 原判定要求 `provider` **和** `model` 全等才保留原生 reasoning，跨模型一律 flatten 成 text。新增一支：**同 provider、仅 model 不同、该消息全部 reasoning 块都带非空 `encrypted_content`、且 pi-ai 侧已打 R-6 补丁**时也保留原生。
- 为什么: **R-6 的 pi-ai 补丁在 relay 链里永远不会被触发** —— relay 先把跨模型 reasoning flatten 成 text 块，到 pi-ai 时已经没有 thinking 可丢/可留。生产日志实测 `第 8/9 步 → seg2(MiniMax-M3.1-Flash) 原生保留=120条 转text=24块` ⇒ 跨模型段仍在 flatten。不补这一侧，R-6 只对「非 relay 的直接跨模型」（用户手切模型、subagent 换模型）有效。
- 怎么验: 抽取 `host.mjs` 真代码做离线单测 **8/8 PASS** —— 同模型回归保留 / 跨模型全带 ec 保留(★) / ec=null → flatten / 部分带 ec → flatten / 跨 provider → flatten / 无 replayState → flatten / 空文本仍带 ec 保留 / 无目标 → flatten。生产侧看 relay 日志：跨模型段 `原生保留` 应显著上升、`转text` 应下降。
- **fail-safe 三条（绝不比原来差）**：
  1. **探测不到 pi-ai 补丁 ⇒ 保持 flatten** —— 否则保留的 thinking 会被 pi-ai `return []` 丢弃，比 flatten 更差；
  2. **部分 reasoning 块带 ec ⇒ 整条退回 flatten** —— 整条保留会让无 ec 的块被丢弃（而非转 text）；
  3. 跨 provider / 无 replayState / 无目标 ⇒ 一律 flatten（原行为）。
- **不需要厂商白名单**：判据是「ec 是否非空」这个客观数据 —— MiniMax（跨模型自足 8/8）自动放行；GLM（ec 恒 null）、Kimi（无该键）、Qwen（跨模型 ec 0/8，必须删 ec 只走明文）天然落回 flatten。
- 怎么撤销: git revert 本条 commit；撤销后自动回到「跨模型一律 flatten」的 R-1 行为。
- 关联: §4.8；与 R-6 **必须成对存在**（只上 R-7 不上 R-6 = 推理全丢）。

---

## R-8 修 relay 轮换步序归零（永远停在 seg1）

- **现象**：单轮内连续多次调用**全部** `第 0 步 → seg1(旗舰)`，`轮=` 计数每步 +1 ⇒ 链上的 Flash 段一次都跑不到。
- **根因**：`relayPickAgg` 判定「新用户轮」后只更新 `e.hash`，**漏了 `e.seq`**：
  ```js
  e.hash = b.hash; e.s = 0; e.turnSeq++;   // ← 缺 e.seq = b.seq
  ```
  `e.seq` 永远停在初始 0，而 `b.seq` 是真 user 累计数（单调不减，实测 94）⇒ `b.seq > e.seq` 恒成立 ⇒ **每一步都被判成新轮** ⇒ `e.s` 每步归零。
- **为什么潜伏这么久**：2026-12-11 同类 bug（`lastRealUserIndex` 把无 `source` 的消息也算真 user）修掉后，`relayTurnBoundary` 改成严格判据「只认 `source.kind === "user"`」；当 messages 里找不到真 user 时返回 `null`，**绕过了这个重置分支** ⇒ bug 一直未暴露，直到会话里真 user 累积到 94 条才触发。
- **修复**：重置时同步 `e.seq = b.seq`。
- **验证**：`relay-pickagg-test.mjs` 6/6 PASS（抽取真代码离线跑）—— 单轮 10 次调用前 3 次 seg1 之后切 seg2；新真 user 回到 seg1；真 user seq>0 时步数单调递增；无真 user 时单调计步；period=10 循环；不同 sessionId 独立。
- **生产验证**（2026-12-12 21:23-21:25）：步序 `第 2 步 seg1 → 第 3~9 步 seg2(Flash) → 第 10 步回 seg1 → 第 13 步 seg2`，完全符合 `turns=3 + turns=7`。
- **怎么撤销**：git revert 本条 commit ⇒ 回到「永远 seg1」的缺陷行为。
- **关联**：§10 待办第 4 项。

---

## R-9 subagent 沿袭 relay 链（门控让路）

- **需求**：主会话用 relay 配方时，subagent 默认继承同一路由 ⇒ 应沿袭 relay 链，而不是被门控截走直转 aggregator。
- **根因**：`gateBypass` 的判定**早于** relay 分支 ⇒ 配方带 relay 时，subagent 在门控里就 `return aggregator`，永远走不到 relay 分支。
- **解法（不改分支顺序）**：在 `gateBypass` 内加让路判定 —— 配方带 `relay.chain` 时 `return false`（不走 bypass）⇒ 下游 relay 分支自然接管。
  - **为什么不用「把 relay 分支整体提前」**：relay 分支体量大且含 trace/flatten/平移逻辑，整体提前会动主会话路径；只在门控里让路 = 最小改动，主会话行为完全不变（主会话本就不受门控约束）。
- **配置侧无需改动**：`allowedModels` 是 `{provider, model}` 对格式且主会话默认路由已是 `moa-native/relay-M4轮换`（`agent-default-model`）⇒ subagent 省略 provider/model 即继承 ⇒ 无需把 relay 配方加进白名单。
- **语义**：subagent 有自己的 sessionId ⇒ relay 按其自身 session 计段序 ⇒ 每个子代理从 seg1 起步独立轮换，不与主会话共享节拍。
- **验证**：单测 `gate-relay-bypass-test.mjs` 7/7（抽取真代码离线跑）；生产日志 `subagent 门控: 配方带 relay ⇒ 沿袭 relay 链(不直转 aggregator)`。
- **怎么撤销**：git revert 本条 commit ⇒ 回到「subagent 直转 aggregator」。
- **关联**：§10 待办第 1 项。

---

## R-10 relay 轮 abort 后 trace 永久 running（dock 残留）

- **现象**：用户中止 MoA relay 轮（abort，常用于切模型）后，dock 横幅「⭕ AGG 流式中」一直不消失（1s 快轮询，20min 兜底才隐）。
- **根因**：relay 分支只有 try/catch 无 finally（fanout 分支 v25.1 的同款 finally 漏移植）。消费方 for-await 在 `signal.throwIfAborted()` 抛错 ⇒ 对 generator 调 `return()` ⇒ generator 停在 `yield chunk` 被关闭，catch 不触发 ⇒ `traceAggDone/traceFinish` 未执行 ⇒ trace entry 永久 `status:"running"`，live.json 永回该条。
- **修法**：`host.mjs` relay 分支 catch 后补 finally：`if (tr && tr.status === "running") { traceAggDone(tr, false, chars, "interrupted(消费方断开)"); traceFinish(tr, "failed"); }`（与 fanout 分支同款幂等兜底）。
- **验证**：`tests/relay-abort-finally.test.mjs` 6/6；relay 五套件全绿；重启后 live.json 该 session 回 seq 55337 done（原 55338 running 消失）、trace ring running=0。
- **怎么撤销**：git revert 0e3a56f。
- **关联**：2026-12-15 session-<id> 实测（09:53:07 起 running、09:53:09 turn/end aborted(user)）。

---

## 未修改但需知的上游事实（非本地修订，供重放时判断）

| 事实 | 位置 | 结论 |
|---|---|---|
| 跨模型 thinking 被丢弃 | `pi-ai/dist/api/transform-messages.js` L87-96 | ~~上游不改~~ **已被本地补丁 R-6 覆盖**（上游确实不改，但我们自己打补丁放行 ec；见 R-6） |
| 签名降级闸 | `pi-ai/dist/api/anthropic-messages.js` L156 / L1249-1259 | 由 `compat.allowEmptySignature` 控制 |
| thinking 降级为 text | `pi-ai/dist/api/openai-completions.js` L920-930 | 由 `compat.requiresThinkingAsText` 控制 |
| 降级闸本体 | `dsh-llm-pi-ai/src/replay.ts` L262-278 / L200-206 / L160-190 | **方案 B/C 的改动落点**（放宽「同 provider 跨模型」的降级） |
| prefix-binding 剥离 | `dsh-llm-pi-ai/src/prefix-binding.ts` L51-53 | `signed()` 要求签名非空 ⇒ 清空签名即不剥离 |
| 服务端工具 | `pi-ai` `Tool` 接口无 `type` 字段 | 入站 server_tool_use / web_search_call 全丢弃 ⇒ 当前用不了 |
