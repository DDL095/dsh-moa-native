# relay chain 维护规范

本文件是 `moa-native` relay chain 形态的**唯一操作指南**。目标：本地修订可追溯、升级后可重放、换模型（含换到 deepseek flash）后行为稳定。

> 纪律：文档写**现状与规则**，不写演变史。演变史在 git commit message 与 `docs/RELAY-REVISION-LOG.md`。

---

## 1. 一句话模型

relay = 会话内把同一串请求按「段」串行派给不同模型，**每段内部是正常多轮对话**（保留上下文与工具），**段间切模型时把上一段的 reasoning 交接给下一段**。

```
chain = [ {model, turns, effort}, {model, turns, effort}, ... ]
```

- 段内续步 = 同模型 ⇒ **保留原生 reasoning 块**，走 pi-ai 的签名重放（厂商要求原样回传）。
- 段间切换 = 跨模型 ⇒ **flatten 成纯文本**注入历史。
- 段的顺序循环执行，段边界由 `turns` 计数与用户轮次共同决定。

---

## 2. 三处代码的职责边界（改之前先认清自己在改哪一层）

| 层 | 位置 | 职责 | 升级风险 |
|---|---|---|---|
| **L1 moa-native** | `host.mjs` `relayFlattenReasoning` / `relayTagEscapeProbe` | 段间 reasoning 交接、泄漏检测 | 低（自有代码，升级不受影响）|
| **L2 DSH 适配层** | `dsh-llm-pi-ai` `src/replay.ts` | 把 DSH 历史转成 pi-ai 消息；决定「原生重放 or 降级」 | **中**（npm 包，升级被覆盖）|
| **L3 上游 pi-ai** | `dist/api/transform-messages.js` | 决定「跨模型的 thinking 是否丢弃」 | **高**（上游库，自维护 fork 成本高）|

### 2.1 L3 的丢弃闸（**为什么跨模型必须 flatten**）

`pi-ai/dist/api/transform-messages.js` L87-96：

```js
const isSameModel = assistantMsg.provider === model.provider &&
                    assistantMsg.api === model.api &&
                    assistantMsg.model === model.model;
...
if (!isSameModel) return [];   // ← thinking 块被整段丢弃
```

`isSameModel` 比 **provider + api + model 三元组全等** ⇒ **跨模型必假** ⇒ thinking 全丢。

**已实测：pi-ai 1.7.0 → 1.10.0 五个版本该文件 sha256 完全一致** ⇒ 上游不做这件事 ⇒ 不要改上游。

### 2.2 L2 的降级闸（**改这里最窄**）

`dsh-llm-pi-ai/src/replay.ts`：

```ts
// L262-278 入口
export function toPiAssistant(message, onDegrade?, prefixDigests?) {
  const source = message.source
  if (source.replayState === undefined) return foreignAssistant(message)   // ①无 replayState ⇒ 降级
  try { return replayedAssistant(message, source, source.replayState, prefixDigests) }
  catch (error) {
    if (!(error instanceof LlmError) || error.code !== 'INVALID_REPLAY_STATE') throw error
    onDegrade?.(error.message)                                          // ②校验失败 ⇒ 降级 + 回调
    return foreignAssistant(message)
  }
}

// L200-206 三道校验
if (state.response.provider !== source.provider) return invalidReplay('provider does not match assistant source')
if (state.response.model !== source.model) return invalidReplay('model does not match assistant source')
if (state.blocks.length !== message.content.length) return invalidReplay('block count does not match assistant content')

// L160-190 foreignAssistant：api 硬编码 'dsh-foreign'
// 官方注释：Deliberately never equals a catalog API: absent replay state is foreign
//   even if source names the same provider/model as this request.
```

**⇒ 放宽「同 provider 跨模型」的降级条件（保留 thinking + 清签名）即可让跨模型走原生通道，不必碰 L3。**

---

## 3. 决策表：跨模型推理怎么交接

| 方案 | 机制 | 跨模型推理 | 缓存 | web_search | 代价 | 何时选 |
|---|---|---|---|---|---|---|
| **A 现状** | anthropic-messages + flatten 成纯文本 | 降级（可读，但丢指代）| ✅ | ✅ | 无 | 默认兜底，永远能跑 |
| **B** | anthropic-messages + `allowEmptySignature:true` | **原生 thinking** | ✅ | ✅ | 改 `cordis.patch.yml`（受保护→沙箱七步）| 要原生能力且不想写 wire 层 |
| **C** | Responses 端点 + `encrypted_content` 跨模型沿袭 | **原生 + 加密** | ✅ | ✅ | 需 relay 自建 wire 或改 L2 | 长期形态 |
| **D** | 直接改上游 pi-ai | 同 B/C | ✅ | ✅ | 自维护 fork，每次升级 rebase | **不推荐**（上游不做）|

### 3.1 方案 B 的开关语义

`pi-ai/dist/api/anthropic-messages.js`：

- L156：`allowEmptySignature: model.compat?.allowEmptySignature ?? false`
- L1142 `convertMessages(..., allowEmptySignature = false, ...)`
- L1249-1259：**无签名 thinking 块** ⇒ `allowEmptySignature=false` 时降级成 `{type:'text'}`；`true` 时保留 `{type:'thinking', thinking, signature:""}`

配合 `dsh-llm-pi-ai/src/prefix-binding.ts` 的 `signed()`（`thinkingSignature.length > 0` 才算 signed）：
**⇒ 清空签名同时避开「适配器降级」与「prefix-binding 剥离」两道闸。**

**前置条件**：`catalog.ts` L810-816 会拒把该 compat 配到非 anthropic 路由 ⇒ **只对 anthropic-messages 生效**。

### 3.2 ★ 「两两交换」的四种交接形态（跨模型 reasoning 的四种载体）

跨模型交接**不只有一种实现**，四种各有代价。**选哪种取决于厂商支持哪种**，而不是我们偏好哪种。

| 形态 | 载体 | 完整性 | 跨厂商 | 需自建 wire |
|---|---|---|---|---|
| **T1 原生签名** | anthropic `thinking` + `signature` | 由厂商定（Kimi/MiniMax 实测不校验）| ❌ | ❌ |
| **T2 加密 ec** | Responses `encrypted_content` | **由厂商定**（MiniMax 绑内容；Qwen 待测）| ❌（实测静默丢弃）| **需要** |
| **T3 明文注入** | assistant 消息里的纯文本 | ❌ **无任何保护** | ✅（可加标记）| ❌ |
| **T4 服务端保留** | `previous_response_id` | **最强**（服务端持有上下文）| ❌（厂商内）| 需要 |

**★ T4 是被忽视的最优解**（GLM 已实测支持 `previous_response_id`，turn2 `input_tokens=33`）：**不需要回传任何 reasoning，服务端自己保留 ⇒ 跨模型交接天然完整 + 天然命中缓存**。
**⇒ 探针任务三专门在查 GLM 的 T4 能否跨模型续。**

### 3.3 ★ 交接形态的选择规则（**按厂商能力查表，不猜**）

```
若厂商支持 previous_response_id 且可跨模型  → T4（最优：完整 + 缓存）
否则若厂商 ec 可跨模型沿袭                   → T2（完整 + 加密）
否则若厂商签名不校验且同厂商                 → T1（省事）
否则                                        → T3 + 显式分隔标记 + 完整性校验
```

**★ T3 的必备防线**（因 Qwen/Kimi 都不校验）：
1. **显式分隔标记** —— 已实测 MiniMax 会把外来明文当「用户输入」复述（输出 `Need ignore prefix?`）
2. **完整性校验** —— 跨厂商无法用厂商签名 ⇒ 需自带摘要/哈希，否则篡改会**被照着继续推理**（Qwen 实测：篡改为 `LN-9999` ⇒ 答 `LN-9999` 3/3）
3. **`input_tokens` 增量验证** —— HTTP 200 ≠ 生效，必须确认推理真进了输入

---

## 4. ★ 厂商能力矩阵（全部实测，2026-12）

> 每格都注明口径。**未实测的写「未测」，不要凭印象填。**

### 4.1 前缀缓存（同一前缀重复请求的命中情况）

| 厂商 / 端点 | 同模型重复 | 跨模型：旗舰→Flash | 跨模型：Flash→旗舰 | 字段 |
|---|---|---|---|---|
| **MiniMax** `/v1/chat/completions` | 2 次命中 2408 | ❌ 首次 **0~197** | ❌ 首次 **128~197** | `usage.prompt_tokens_details.cached_tokens` |
| **MiniMax** `/v1/responses` | 命中 9432 | ❌ 首次 **197** | ❌ 首次 **128** | `usage.input_tokens_details.cached_tokens` |
| **MiniMax** `/anthropic/v1/messages` | 命中 2408 | ❌ 首次 **0~197** | ❌ 首次 **128** | `usage.cache_read_input_tokens` |
| **GLM** `/api/coding/paas/v4/chat/completions` | ✅ 第 2 次起 **6400/6464** | ❌ 首次 **0** | ❌ 首次 **0** | `usage.prompt_tokens_details.cached_tokens` |
| **GLM** `/api/anthropic/v1/messages` | 待测 | 待测 | 待测 | `usage.cache_read_input_tokens` |
| **Kimi** `/coding/v1`（三协议互通）| ✅ 命中 | ❌ 首次 **0** | ❌ 首次 **0** | `prompt_tokens_details.*` / `input_tokens_details.*` / `cache_read_input_tokens` |
| **Qwen** Token Plan `/chat/completions` | ✅ 第 2 次起 **2048~2315** | ❌ 首次 **0** | ❌ 首次 **0** | `usage.prompt_tokens_details.cached_tokens` |

**Qwen 缓存细节**（2026-12-12 实测，6 方向 × 2 重复）：

- **跨模型完全不共享且方向对称** —— `qwen4-max` ↔ `qwen3.8-flash` ↔ `deepseek-v4.1-flash-1017` 三者两两双向，切换后首次 `cached` **恒为 0**。
  ⇒ **Qwen 缓存按模型分区** ⇒ **relay 段序不影响命中率，换模型必然清零重预热**（与 MiniMax 的不对称共享不同）。
- **阈值 1024 token**（实测 964 ✗ / 1037 ✓，命中量按 1024 对齐块，与官方文档吻合）。
- **显式缓存可用**（`cache_control:{type:ephemeral}` / `prompt_cache_breakpoint:{mode:explicit}` / 顶层 `prompt_cache_options`）⇒ 命中量更大（2275~2315），usage 增补 `cache_creation` / `cache_write_tokens` / `cache_type` 字段；**显式缓存同样不跨模型**。
- **流式不影响统计口径**（非流式 2048 = 流式 2048）⇒ GLM 排查里的「流式假设」在 Qwen 不成立。
- **响应头无任何缓存头**（只有 `x-dashscope-*` trace id）。
- `cached_tokens` **非占位字段**（`prompt = cached + miss` 精确自洽）。

**Qwen Token Plan 模型清单**：可用 = `qwen4-max`（旗舰）/ `qwen3.8-flash` / `deepseek-v4.1-flash-1017`（DS Flash 走 Qwen 通道）。
**`qwen4` 这个 id 不存在**（404 `Model not exist`）⇒ 口语的「qwen4」实指 `qwen4-max`。
`/compatible-mode/v1/models` 实测 200 返回 25 个模型，但含 `wan2.7-image`（图像）/ `qwen-audio-3.0-tts-plus`（音频）⇒ **不宜作权威枚举**，直接用上述已知 id。

**★关键规律（三轮修正后的当前结论，2026-12-12 16:55）**：

1. **★ 跨模型缓存普遍不共享；「首次命中 128~197」是系统前缀，不是模型前缀。**
   - MiniMax：跨模型首触 **0~197**（≈系统前缀长度），无论前缀 1k/4k/9k 都一样 ⇒ **每个模型必须各暖一次自己的前缀**。
   - GLM：跨模型首触 **0**。
   - Kimi：跨模型首触 **0**（7 组复现，串行）。
   - Qwen：跨模型首触 **0**。
2. **同模型二次命中**才是「缓存生效」的正常形态（MiniMax 9432/9439、GLM 6400、Kimi/Qwen 均是）。
3. **Kimi 三协议缓存互通**（chat ↔ responses ↔ anthropic 同一前缀换协议即命中，6/6 组 × 3 reps）—— 唯一实测跨协议互通的。
4. **GLM 有 `prompt_cache_key` 时命中率显著更稳**（主会话复核：有 key 5/6 vs 无 key 1/6），但**跨模型首触仍可为 0**，且**换 key 值同前缀仍命中** ⇒ key 是「路由提示」不是「隔离键」，**不能打破模型分区**。
   **Qwen 侧 `prompt_cache_key` 完全无效** ⇒ **该行为是 GLM 特有，非通用规律**。

> **★ 修正记录（重要，本条曾两次被误判）**：
> - 本会话早前记「MiniMax responses/anthropic 旗舰→Flash 首次即命中 2304，方向不对称」—— **错**。该次观测的序列是 `M4, M4, Flash`，读数 2304 来自 **M4 的二次命中**，被误读成 Flash 的首触。
> - 前序 Kimi 报告「缓存跨模型完全共享且方向对称（21/21）」—— **错**，复测 7 组一致为**跨模型首触必 miss**。
> - **⇒ 每次声称「跨模型共享」前，必须单独打印「切过去那一次」的值，不能用整段序列的读数推断。**

> **⇒ 对「同厂家缓存联动」目标的当前结论**：
> **四家厂商的跨模型缓存都不共享**（GLM 的 `prompt_cache_key` 只提高稳定性，不消除首触重预热）。
> ⇒ **换模型必然重预热 ⇒ 「旗舰续接 Flash 恢复缓存」这个想法在当前实测下不成立（除 GLM 可用 key 缓解抖动外）。**
> ⇒ **真正能省消耗的是：让同一模型在同一段内多干（拉长段），而不是靠换模型继承缓存。**

### 4.1.1 ★★ 测缓存命中率的用例设计陷阱（**我的踩坑记录**）

**高度重复的前缀永远不会命中缓存。**

实测对照（GLM，同一 endpoint、`max_tokens=2000`）：

| 前缀 | token | 第 1 次 | 第 2 次 | 第 3 次 |
|---|---|---|---|---|
| `"固定填充文本。" * 300`（同句重复）| 3625 | 0 | **0** | **0** |
| 随机串 9000 字符 | 6387 | 0 | **6336** | 6336 |
| 低重复中文（120 个不同句子）| 2386 | 0 | **2368** | **0**（回落）|

**⇒ 原因推断**：缓存键按 token 序列对齐；高度重复内容 token 序列高度自相似 ⇒ 块边界无法稳定对齐 ⇒ 命中不稳定或为 0。
**⚠️ 这意味着「同模型第二次就命中」也不是绝对的**（低重复中文那组第 3 次回落到 0）⇒ **判缓存能力必须多组、多前缀、多次，不能单次下结论。**

**★铁律：测缓存必须用「随机串」或「低重复且逐条不同的内容」做前缀，绝不用 `同一句 * N`。**
（最初判「GLM 无缓存」的错误结论，就是被 `"固定填充文本。" * 200/300` 这个坏用例误导的。）

### 4.1.2 GLM 缓存的其他事实（实测）

- **阈值**：~500 token 不稳（2/8），~1500 起稳定（7/8），与官方「建议 500 Token 以上」一致。
- **块粒度 64**（命中量全是 64 的整数倍：192…46016）。
- **12 组参数变体全部命中** ⇒ **没有任何请求参数是缓存开关**（`cache_control` 非官方 schema 字段，静默接受但无效；`prompt_cache_key` 不影响命中率）。
- **响应头无任何 cache 头**（仅 `X-Request-ID` / `X-LOG-ID` / `ga-traceid`）。
- **标准端点 `open.bigmodel.cn/api/paas/v4` 用这把 Coding Plan key 返回 HTTP 429**「余额不足或无可用资源包」⇒ **该通道无法用本机 key 测**；且 429 响应体**没有 `usage` 字段** ⇒ 取 `usage.prompt_tokens_details.cached_tokens` 的默认值 0 会把 429 误读成「缓存不命中」。
  ⇒ **★判缓存必须同时看 HTTP 状态码。**
- **GLM Responses 支持 `previous_response_id`**（实测 turn2 `input_tokens=33`，服务端保留并复用前缀）—— 与 Kimi 的「显式报错不支持」正相反。

### 4.2 reasoning 传递形态

| 厂商 | 端点 | 推理原文位置 | `encrypted_content` | 回传是否被校验 |
|---|---|---|---|---|
| **MiniMax** | `/v1/responses` | `content[].reasoning_text`（**明文全文**）| ✅ 有（base64url）| ❌ 不校验（改 1 字符 → HTTP 200 静默失效）|
| **MiniMax** | `/anthropic/v1/messages` | `thinking` 块 | n/a（有 signature）| 待测 |
| **GLM** | `/api/v1/responses` | `content[].reasoning_text`（明文）| 键存在但**空** | 待测 |
| **GLM** | `/api/coding/paas/v4/chat/completions` | `reasoning_content` | 无 | 待测 |
| **Kimi** | `/coding/v1/responses` | `summary[].text`（`content` 是 `null`）| **键根本不存在** | ❌ 不校验（`summary[].text` 换成任意明文仍续推正确）|
| **Kimi** | `/coding/v1/chat/completions` | `reasoning_content` **和 `reasoning` 都生效**；`reasoning_text` 静默丢弃（+0 token，HTTP 200 无报错）| 无 | ❌ 不校验 |
| **Kimi** | `/coding/v1/messages`（baseURL `https://api.kimi.com/coding/`）| 标准 `thinking` 块 + `signature` | n/a | ❌ **不校验**（清空/伪造/删除均 200 接受，与 MiniMax 一致）|
| **Qwen** | Token Plan `/chat/completions` | **`reasoning_content`**（明文纯文本；三模型 message 键集均 `['content','reasoning_content','role']`）| 无 | ❌ **不校验**（见下）|
| **Qwen** | Token Plan `/responses` | reasoning item `{type,id,summary,encrypted_content,content}` | ✅ **有且非空**（242~918 字节，**须 `reasoning.summary="auto"`**；用 `reasoning.effort` 时 ec 长度 0、summary 空数组）| 待测 |
| **Qwen** | Token Plan `/apps/anthropic/v1/messages` | `thinking` 块 | n/a | `signature` **恒为空字符串**（实测 sig_len=0）|

**★ Qwen 回传沿袭实验（注入式设计，每组 ×3）**：

| 做法 | 结果 |
|---|---|
| A. 不带推理（基线）| 答不出 **3/3** |
| B. 注入 `记号=LN-4242` | 答 LN-4242 **3/3** |
| C. **篡改为 `LN-9999`** | 答 **LN-9999 3/3** |

`prompt_tokens` 从 105/134 升至 147/177 ⇒ 推理确实进入输入。

**⇒ 结论：Qwen 接受回传并续推，但完全不校验签名** ⇒ 推理可被任意注入/篡改，模型会照着编造的中间量继续推理。

**⚠️ 安全含义**：Qwen 的 reasoning 通道**没有任何完整性保护**。跨模型交接时若中间层出错（ec 被改写、字段名不匹配），**不会有任何报错**，只会静默传递错误内容。
**⇒ 与 MiniMax 形成对比**：MiniMax 的 ec 改 1 字符 → 静默失效（丢弃）；Qwen 是**照着错的继续推**。前者是「信息丢失」，后者是「信息污染」。

**跨模型沿袭（Qwen）**：

- `qwen4-max` ↔ `qwen3.8-flash` **双向可行**（6/6 命中真值）。
- **`deepseek-v4.1-flash-1017` 完全不可行** —— 作为消费者 10 种字段名/参数变体全试，`prompt_tokens` 恒为基线 92；作为生产者其推理被高度压缩（根本没写出可传递内容）。
  ⇒ **DS Flash 不能进 relay 的任何一端**（既不能当生产者也不能当消费者）。

**⚠️ 静默丢弃确认存在**：`preserve_thinking=false` ⇒ **HTTP 200、无错误无警告**，但推理被丢（`prompt_tokens` 回到基线）。
**⇒ relay 实现必须显式检测「推理是否真的进了输入」**：用 `prompt_tokens` 增量判定，**不要信 HTTP 200**。

> **★ 本节（chat 端点）的结论已被 §4.3.2 的 Responses 实测部分修正**：Qwen 在 **chat** 端点零校验，但 **Responses** 端点有真 ec 且 ec 优先、明文被无视。**两处口径不同，勿混用。**

**⚠️ Qwen 关思考必须用 `none` 而非 `off`**：错误原文 `'reasoning_effort' must be one of: 'none','minimal','low','medium','high','xhigh','max'`。
实测：`qwen3.8-flash` 与 `deepseek-v4.1-flash-1017` 传 `off` → **400**；`qwen4-max` 容忍 `off`（200）。
⇒ **本机 `cordis.patch.yml` 中这三个模型都配了 `reasoningEfforts.off: off`，其中两个会 400** ⇒ 配置缺陷，见 §11。

**方法学（复用本结论做其他厂商对比时必读）**：前两版实验（算术题 137×3/7 非整数；模型自选「幸运编号」集中在 38xx/48xx 致对照组瞎猜命中）**均有缺陷已作废**。
只有「**由测试方注入 assistant 轮 reasoning_content**」的注入式设计能无歧义判定 —— 对照组必须**答不出**，且篡改组必须**答篡改值**，两个条件都满足才算「沿袭成功且不校验」。

### 4.3 `encrypted_content` 的性质（Responses 端点，三家实测，2026-12-12）

#### 4.3.1 产生条件

| 厂商 | ec 最小必要配置 | 备注 |
|---|---|---|
| **MiniMax** | **什么都不带** | M4/M3.1-Flash 的 reasoning **always on**；`reasoning.summary` 恒为 `[]`（未实现摘要）；`include`/`store`/`stream` 对 ec 无影响；流式下 ec 在 `response.output_item.done` 一次性给出 |
| **Qwen** | `model=qwen4-max` + `reasoning.summary="auto"` | `summary` ∈ {auto,concise,detailed} 均可；**只给 `effort` 不给 `summary` ⇒ ec=0**；`effort=none` ⇒ 不产生 reasoning item；**8 个模型里只有 qwen4-max 产 ec** |
| **GLM** | **不可能** | 75 组参数穷尽 ⇒ **42/42 个 reasoning item 的 `encrypted_content` 全为 `null`** |
| **Kimi** | **不可能** | 30+ 种参数组合 ⇒ **键根本不存在**（`'encrypted_content' in item` 为 False）|

#### 4.3.2 ★ 语义对照（**三家两极，V 变体实测**）

| 判据 | **MiniMax** | **Qwen** | **GLM** | **Kimi** |
|---|---|---|---|---|
| ec 是否存在 | ✅ | ✅（仅 qwen4-max）| ❌ 恒 null | ❌ 键不存在 |
| **V6 ec-only 能否自足** | ✅ **24/24 命中** | ✅ **6/8 命中** | 不适用 | 不适用 |
| **V7 ec vs 明文谁赢** | **ec 优先**（ec 有效选 ec 6/7；ec 篡改则**回落明文** 6/6）| **ec 优先**（明文被彻底无视 0/8 提到注入值）| **明文优先** | 明文 |
| **V3 篡改 ec** | ⇒ **静默丢弃回落明文**（HTTP 200 不报错）| ⇒ **整块 item 静默丢弃**（`in=121`=V0 基线）| — | — |
| 明文可注入 | V2/V7 注入后 **0 次**出现该记号 | **仅在不带 ec 时**（无 ec + LN-4242 ⇒ 4/4 答出）| ✅ **无条件可注入**（V5n 5/5）| ✅ 可注入 |
| ec 结构 | `02 19 "normal-reasoning-20261011"`（27 B 定长头）| `DSC1 01 000000 07 9d f0`（11 B 定长头）| — | — |
| ec 长度公式 | `27 + 40 + len(reasoning_text_utf8)`（overhead 恒 67，r=0.996）| ec_len vs reasoning_tokens pearson **0.9753**（vs summary 仅 0.7563）| — | — |

#### 4.3.3 ★★ 三个必须记住的机制事实

1. **★ ec 优先于明文，且 ec 被篡改时静默失效**（MiniMax/Qwen 都是）⇒ **「HTTP 200 + 答案正确」不能证明 ec 生效**。
   **校验 ec 的唯一可靠办法：ec-only 形式（V6）对照。**
2. **★ ec 是真加密（Qwen）或真 AEAD（MiniMax）⇒ 改 1 字符即整块丢弃，且服务端解密出的 CoT 会替换客户端明文**（Qwen：明文填 0/50/200/800 个 x，有 ec 时 `input_tokens` **恒定 211**，无 ec 时严格线性 126/133/151/226）。
   ⇒ **⇒ MiniMax/Qwen 的 ec 比明文更完整**（Qwen 实测：明文 summary 里 regex 找不到 6 位数，但 ec-only 仍答出真值 ⇒ **数字只在 ec 里**）。
3. **★ GLM/Kimi 的推理是纯明文、零完整性保护** ⇒ **跨信任边界绝不可回传 reasoning，只回传 body**。

#### 4.3.4 ★ 跨模型 ec 沿袭（**全部不成立**）

| 方向 | ec 沿袭 | 明文沿袭 |
|---|---|---|
| MiniMax M4 ↔ M3.1-Flash | ✅ **成立**（M4→Flash V6 8/8；Flash→M4 V6 7/8；篡改跨模型同样被丢弃 0/6）| ✅ 成立 |
| Qwen qwen4-max → qwen3.8-flash | ❌ **0/8**（item 整块丢弃，`in=158`=V0 基线）| ✅ 6/8 |
| Qwen qwen3.8-flash → qwen4-max | 不适用（3.8 不产 ec）| ✅ 6/8 |

**⇒ MiniMax 的 ec 可跨模型沿袭（同厂商）；Qwen 的不可（⇒ 跨模型必须删掉 `encrypted_content` 只走明文）。**
**⇒ 跨厂商一律不可**（ec 头结构完全不同：MiniMax 27 B vs Qwen 11 B vs 无）。

#### 4.3.5 ★ 回传最小载荷

**MiniMax**：`{"type":"reasoning","encrypted_content": ec}`（**2 字段即可**）—— `id` 不参与校验（可省/可伪造，6/6 命中）；但 **`type:"reasoning"` 必需**（缺了它 ec 被当普通对象丢弃，`input_tokens` 掉到无-item 水平）。



- **绑定内容**，不绑会话 / 模型 / 账号 / 域名 / rs_id / 时间 ⇒ **可跨模型沿袭**（M4 的 ec → M3.1-Flash 实测命中）。
- 结构：`0x02 | len(0x19) | "normal-reasoning-20261011" | "O9" | AEAD 密文`（235 字节）。
- **★铁律：不得对 ec 做任何字符串变换**（改写即静默失效，HTTP 200 无错误码）。

### 4.4 ★ `previous_response_id`（服务端保留上下文，T4 交接形态）

| 厂商 | 支持 | 跨模型可续 | 硬约束 | 有效性 |
|---|---|---|---|---|
| **Qwen** | ✅ | ✅ | **每跳前驱必须 `store:true`**，否则 400 `Not found previous_response_id` | ★ **最优**：链式 **5 跳全中**（旗舰→Flash→旗舰→Flash→旗舰，每跳答对真值）；`input` 只放新问题，**零 reasoning 搬运** |
| **GLM** | ✅ | ✅ | **第一跳必须 `store:true`**（`store:false` ⇒ 400 not_found）；**只能续一跳**（第 3 跳 ⇒ 400）| ✅ 服务端保留了 reasoning（模型自述「之前的思考过程仍在当前对话上下文里」）；≥95 秒有效 |
| **MiniMax** | ✅（HTTP 200）| ⚠️ **不还原内容** | — | ❌ **事实回忆 6/6 失败**（模型明说「我看不到之前的对话内容」）；`store:false`+prev_id 也不报错（即什么都不做）⇒ **不能替代显式回传** |
| **Kimi** | ❌ 显式报错 | — | — | — |

**★ 测 prev_id 的方法学铁律**：
**必须用「只带 `previous_response_id` + 新问题」的最小 payload**。
⇒ 若 `input` 数组里混入显式历史项，**prev 的效果会被淹没**（本轮曾因此误判「GLM 两条路径都不通」，主会话亲自复验后推翻）。

**★ 跨模型 prev_id 的限制**（主会话实测 Qwen）：`qwen4-max` 的 response_id 给 `qwen3.8-flash` ⇒ HTTP 200、`input_tokens=212`（**服务端确实保留了上下文**），但**答出的不是原随机数** ⇒ **跨模型 prev 只恢复「可见对话历史」，不恢复「隐藏 reasoning」**。
⇒ **⇒ prev_id 适合「同模型多轮续接」与「跨模型继承可见上下文」，不能替代 reasoning 的跨模型交接。**

### 4.5 ★ 跨厂商交换矩阵（12 格实测定案）

| 项 | 结论 |
|---|---|
| **ec 直喂跨厂商** | **真沿袭 0 格 / 静默丢弃 6 格 / 报错 0 格 / N/A 6 格** |
| MiniMax ec → GLM/Kimi/Qwen | 全 HTTP 200 但 `input_tokens` **Δ=0**（39→39 / 141→141 / 129→129）⇒ **静默丢弃** |
| Qwen ec → MiniMax/GLM/Kimi | 同样 **Δ=0**（n=9）|
| **ec 的唯一有效作用域** | **MiniMax 自家 M4 ↔ M3.1-Flash**（V6 7/8 命中；V7 真值胜 6/8 ⇒ ec 优先；篡改 1 字符 0/4 ⇒ 签名有效）|
| **明文降级跨厂商** | **12/12 格至少一形态可行**，但**形态须逐对选**：Kimi→Qwen 只认 V4 原样 item（V1 0/3）；Qwen→GLM 只认 V1（V3/V4 全灭）；Kimi→GLM 只认 V1/V2 |

**★ 明文降级的两个真实风险**：
1. **下游推理流被污染**（用户可见 ANSWER 层面 0 例）：下游 reasoning 里复述上游指令措辞（`只回答这个数字` 248 次 / `已记住` 371 次 / `不要在正文里写出` 18 次）⇒ **会被下游当成对自己的指令执行，长链路累积**。
2. **★ 零鉴权 ⇒ 伪造 reasoning item 被采纳 25/30 = 83%**（GLM 是唯一会主动识别并拒绝注入的厂商）。
⇒ **⇒ 跨厂商交接必须：①剥离上游指令式措辞 ②自带完整性校验（消费端不验签）。**

**★ `prompt_cache_key` 判决性实验**（2s/25s 两等待档 × 2 方向 × 2 次 = 8 组/家，长前缀 19k~21k token 复核）：
X 预热成功但 **Y 首触跨模型命中 0/8（四家全部）**；Y 热后 X 仍热 ⇒ **四家缓存全部按模型分区，已排除写延迟**。
⇒ **`prompt_cache_key` 只让首触从「部分命中」变「全量命中」，不改变分区边界。**
⇒ **不要指望它打通跨模型缓存。**

### 4.6 ★★ 用户核心目标的诚实答案

> **「同厂商换模型不重建缓存」做不到** —— 四家缓存全部按模型分区（判决性实验 0/8）。

**能做到的替代目标是「不丢推理」**：

| 场景 | 推荐配置 | 依据 |
|---|---|---|
| **Qwen 内部换模型** | `store:true` + `previous_response_id` | 跨模型 8/9 命中，链式 5 跳全中，零 reasoning 搬运 |
| **MiniMax 内部换模型** | 原样回传自家 reasoning item（含 ec）| V6 7/8，ec 优先于明文，签名不可伪造 |
| **GLM / Kimi 内部换模型** | 明文降级（**须自带完整性校验**）| GLM 零校验且**会主动拒绝注入**；Kimi 纯明文无签名 |
| **一切跨厂商** | 明文降级 + **逐对选形态** + 剥离指令措辞 + 自带校验 | 12/12 格可行但形态各异 |
| **不要指望** | ec 跨厂商（0/12）、`prompt_cache_key` 打通缓存（0/4）| — |

**★ 省消耗的正确做法**：既然换模型必然重预热 ⇒ **拉长同模型段**（让同一模型在同一段内多干），而不是指望换模型继承缓存。

### 4.6.1 ★★ 各家「最优模式」的完整参数表（照抄即可用）

> 每家的**最优交接形态 + 端点 + 请求参数 + 回传体 + 缓存键**。
> **★ 通用铁律：换模型必然重建缓存（四家全部，实测 0/8）⇒ 下面每套配置都包含「各模型各暖一次」的说明。**

#### ◆ 本机现役协议：四家**全部** `api: openai-responses`

| provider | api | baseURL |
|---|---|---|
| `minimax-cn-direct` | `openai-responses` | `https://api.minimaxi.com/v1` |
| `zai-coding-cn` | `openai-responses` | `https://open.bigmodel.cn/api/v1` |
| `qwen-token-plan-openai` | `openai-responses` | `…/compatible-mode/v1` |
| `kimi-coding` | `openai-responses` | `https://api.kimi.com/coding/v1`（内置默认）|

**★ 切协议的连带铁律（踩过坑，必读）**：改 `api` 的值**必须同步清理该 api 不接受的 `compat` 字段**，否则 DSH 的 catalog 闸会在**每一次 LLM 调用**上拒绝，报
`provider "X" model "Y" sets compat "Z", but its api is "openai-responses", which does not take it`。
它不影响启动、沙箱探针照样 200，**只在实际调用时炸** —— 这是「HTTP 200 ≠ 能用」的典型形态。

`openai-responses` 接受的 compat 只有 4 个：`supportsDeveloperRole` / `supportsMaxOutputTokens` / `supportsStrictMode` / `supportsLongCacheRetention`。
切换时需删除的典型字段：`thinkingFormat`（completions 方言）、`supportsReasoningEffort`（completions 开关）、`forceAdaptiveThinking`（anthropic 概念）。
**删除不丢功能**：Responses 的思考档走 `reasoning.effort` + `thinkingLevelMap`（由 `reasoningEfforts` 映射），`include:["reasoning.encrypted_content"]` 由 pi-ai 自动加。

---

#### ▣ MiniMax（`minimax-cn-direct`，本机现役）

| 项 | 值 |
|---|---|
| **端点** | `https://api.minimaxi.com/v1/responses` |
| **最优形态** | **T2 原样回传自家 reasoning item（含 ec）** —— ec 自足（V6 24/24）、ec 优先于明文（V7 真值胜 6/8）、签名不可伪造（篡改 1 字符 0/4）|
| **请求参数** | `{"model":"MiniMax-M4","input":[...]}` —— **什么都不带就有 ec**；`reasoning.effort` **不是开关**（48/48 非空）；`reasoning.summary` 恒 `[]`（未实现摘要，别指望）|
| **回传体** | `{"type":"reasoning","encrypted_content":"<原样 ec>"}` —— **2 字段即可**；`id` 可省/可伪造；**`type:"reasoning"` 必需**（缺了 ec 被当普通对象丢弃）|
| **回传时机** | 段内同模型续步 ⇒ 也可回传（ec 优先于明文）；跨模型 M4↔M3.1-Flash ⇒ **同样可回传 ec**（V6 8/8 / 7/8）|
| **缓存** | 同模型二次命中（9432/9439）；**跨模型首触仅 0~197（系统前缀）⇒ 每模型各暖一次**；三端点 chat/responses/anthropic 缓存**互通**（实测 chat 预热后 responses 命中 6168）|
| **⚠️ 不用** | `previous_response_id` —— 接受但**不还原内容**（事实回忆 6/6 失败）⇒ 不能替代显式回传 |

---

#### ▣ GLM（`zai-coding-cn`）

| 项 | 值 |
|---|---|
| **端点** | `https://open.bigmodel.cn/api/v1/responses`（⚠️ 不是 `/api/coding/paas/v4/responses`，那个 404）|
| **最优形态** | **T4 `store:true` + `previous_response_id`**（服务端保留 reasoning，**不可伪造**）⇒ 次选 T3 明文降级 |
| **请求参数** | 第 1 跳：`{"model":"glm-5.4","input":...,"store":true}`；第 2 跳：`{"model":"glm-5.3-Flash","input":"<只放新问题>","previous_response_id":"<resp_...>"}` |
| **回传体** | **不用回传任何 reasoning** —— `input` 只放新问题 |
| **硬约束** | ①**第一跳必须 `store:true`**（否则 400 not_found）②**只能续一跳**（第 3 跳 ⇒ 400）③有效期 **≥95 秒**（边界未探到）|
| **★ 双向实测（2026-12-12 矩阵）** | `glm-5.4 → glm-5.3-Flash` 答对（`in=374` 远大于源 `in=25` ⇒ 服务端确实还原了前驱上下文）；**反向 `Flash → 5.4` 也答对**（`in=239`）⇒ **单跳双向均成立**，与旧记录「只续一跳」不矛盾（那指多跳，第 3 跳仍 400）。明文降级双向亦可行。 |
| **缓存** | 同模型二次命中（6400/6464）；**跨模型首触 0 ⇒ 每模型各暖一次**；`prompt_cache_key` 只提高稳定性（有 key 5/6 vs 无 1/6），**不改变分区**；chat↔Responses 缓存互通 |
| **ec** | **不存在**（75 组穷尽，42/42 全 null）⇒ 不要指望 |
| **⚠️ 特性** | GLM 是**唯一会主动识别并拒绝注入**的厂商（其余三家零校验）|
| **⚠️ 跨厂商** | 收外厂 `previous_response_id` ⇒ **400 `not_found`**（不是静默失败）；收外厂 ec ⇒ HTTP200 但 `in_tokens` 明显低于源（静默丢弃）|

---

#### ▣ Qwen（`qwen-token-plan-openai`）—— **本机现役 flash 通道**

| 项 | 值 |
|---|---|
| **端点** | `https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/responses` |
| **最优形态** | **T4 `store:true` + `previous_response_id`** —— 链式 **5 跳全中**（旗舰→Flash→旗舰→Flash→旗舰，每跳答对真值），**零 reasoning 搬运** |
| **请求参数** | 第 1 跳：`{"model":"qwen4-max","input":...,"store":true,"reasoning":{"summary":"auto"}}`；第 2 跳：`{"model":"qwen3.8-flash","input":"<只放新问题>","previous_response_id":"<resp_...>","store":true}` |
| **ec 产生条件** | **只有 `qwen4-max` 产 ec**（8 模型里仅它）；**必须 `reasoning.summary="auto"`**（只给 `effort` 不给 `summary` ⇒ ec=0；`effort=none` ⇒ 连 reasoning item 都不产生）|
| **ec 回传** | **同模型** ⇒ 原样回传（ec-only 即可，明文会被 ec 替换；ec 一字不能改，改 1 字符 ⇒ 整块 item 丢弃，`in=121`=V0 基线）|
| **⚠️ 跨模型** | **必须删掉 `encrypted_content` 只走明文**（带 ec 会被丢弃：0/8，`in=158`=V0）；实测跨模型 prev_id 只恢复可见上下文（`in=212`）**不恢复隐藏 reasoning**（答非真值）|
| **缓存** | 同模型二次命中（5120/2315）；**跨模型首触 0 ⇒ 每模型各暖一次**；**`prompt_cache_key` 完全无效**（不改变分区）；显式缓存参数 `cache_control` / `prompt_cache_breakpoint` / `prompt_cache_options` 可用但同样不跨模型 |
| **⚠️ 档位** | 关思考必须用 **`none`**（`off` 会 400）—— 已修，见 §11.1 |
| **⚠️ 不可用** | `deepseek-v4.1-flash-1017` —— 推理**既不可消费也不可生产** ⇒ 不得进 relay 任一段 |

---

#### ▣ Kimi（`kimi-coding`）

| 项 | 值 |
|---|---|
| **端点** | `https://api.kimi.com/coding/v1/responses`（⚠️ `/coding/anthropic` 是 404；anthropic 兼容是 `/coding/v1/messages`）|
| **最优形态** | **T3 明文降级**（`summary[].text`）—— **无 ec、无签名、无加密、零校验** |
| **请求参数** | `{"model":"k3.1-pro","input":[...]}` —— 无特殊参数要求；**思考档位不可中途切换**（官方明说会使缓存失效）|
| **回传体** | `{"type":"reasoning","id":"...","status":"completed","summary":[{"type":"summary_text","text":"..."}]}` —— **键集恒为这四个**；`encrypted_content` 与 `content` **键根本不存在** |
| **缓存** | 同模型内共享 + **三协议完全互通**（chat↔responses↔anthropic，6/6 组 × 3 reps）；**跨模型不共享**（7 组复现）|
| **⚠️** | **不支持 `previous_response_id`**；多轮必须把 `output` 原样回填 `input`；**无 Flash 模型**（6 个 ID 里没有 flash/mini/turbo/lite）|
| **★ 根因（2026-12-12 实测）** | **Kimi 拒绝 `store:true`** —— `400 store=true is not supported: this service does not retain responses, set store to false`。⇒ prev_id 路线**根本不可用**：不是「不支持 prev_id」，而是「**不保留响应**」⇒ 无法作为任何 prev_id 的前驱。收外厂 prev_id 也是 `400 previous_response_id is not supported`。**⇒ Kimi 只剩明文降级一条路。** |

---

#### ▣ 四家横向对照（一眼选型）

| | MiniMax | GLM | Qwen | Kimi |
|---|---|---|---|---|
| **最优形态** | **T2 原样回传 ec** | **T4 prev_id** | **T4 prev_id** | **T3 明文** |
| ec 存在 | ✅ 自足 24/24 | ❌ 恒 null | ✅ 仅 qwen4-max | ❌ 键不存在 |
| ec 跨模型 | ✅ M4↔Flash | — | ❌ 必须删 ec | — |
| prev_id 跨模型 | ❌ 不还原内容 | ✅ 但只续一跳 | ✅ 链式 5 跳 | ❌ 不支持 |
| 明文可伪造 | ❌ 有 ec 保护 | ✅ **会主动拒绝** | ⚠️ 不带 ec 时可 | ✅ 零校验 |
| 缓存跨模型 | ❌ | ❌ | ❌ | ❌ |
| 缓存跨协议 | ✅ 三端点互通 | ✅ chat↔Responses | — | ✅ 三协议互通 |
| **旗舰↔Flash 可用** | ✅ M4↔M3.1-Flash | ✅ glm-5.4↔glm-5.3-Flash | ⚠️ qwen4-max↔qwen3.8-flash（**但 qwen3.8-flash 不产 ec** ⇒ 跨模型只能明文或 prev_id）| ❌ **无 Flash** |
| **★同厂双向实测**（2026-12-12 矩阵）| ec ✅双向答对 / prev_id ❌双向失败 / plain ✅双向 | ec 无 / prev_id ✅**双向答对**(`in=374/239`≫源 25) / plain ✅双向 | ec 仅旗舰产 / prev_id ✅双向 / plain ✅双向 | ec 无 / prev_id 跳过(store 被拒) / plain ✅单向 |
| **★收外厂 prev_id** | 200 但答"无法确定"(不还原) | **400 `not_found`** | **400 not_found** | **400 `not supported`** |
| **★收外厂 ec** | — | 200 静默丢弃(`in=67` < 源 210) | 200 静默丢弃(`in=130` < 源 210) | 200 静默丢弃(`in=168` < 源 210) |

**★ 2026-12-12 全矩阵实测（`tests/relay-matrix-sandbox.mjs`，commit `c478f09`）**：
同厂 7 组有向 × 三形态 + 跨厂 12 组（4×3）× 三形态，每组 ≤4 次真实 API 调用。
**跨厂结论**：prev_id **全部不可用**（GLM/Qwen 收外厂 id → 400 `not_found`；Kimi → 400 `not supported`；MiniMax 收外厂 → 200 但不还原内容）；ec **全部静默丢弃**（三家 HTTP200 但 `in_tokens` 明显低于源）；**明文降级 12/12 全部可行**。

**⚠️ 判据局限（读这张表前必读）**：矩阵用例的答案 `391` **同时出现在正文里** ⇒ 「答对」只证明**上下文可见**，**不证明隐藏推理被还原**。严格判定需要「只存在于推理里的信息」—— MiniMax `reasoning.summary` 恒 `[]` 无法校验推理内容，故当前无法构造这类判据。`in_tokens` 差值是唯一能区分「ec 被静默丢弃」与「ec 被采纳」的客观信号。

**★ 选型建议**：
- **想要「不丢推理 + 零搬运」** ⇒ **Qwen**（prev_id 链式 5 跳全中）或 **GLM**（prev_id，单跳双向已实测成立）
- **想要「同厂商换模型时保留完整 CoT」** ⇒ **MiniMax**（唯一 ec 可跨模型沿袭）
- **Kimi** 只在「三协议互通」上有独特价值，且**无 Flash**、**prev_id 因 store 被拒而完全不可用**，不进 relay 链
- **跨厂商只能走明文降级**（12/12 实测可行），且 GLM 会主动识别并拒绝注入

**★ 注意「API 层能」≠「DSH 里能」**：上表「ec 跨模型 ✅」是**服务端能力**的实测。要让它在 DSH 里真正兑现，还必须绕过 pi-ai 的跨模型丢弃闸 —— 需要 R-6 补丁（见 **§4.8**）。没打补丁时，跨模型 reasoning 一律被 `transformMessages` 丢弃，relay 只能走 R-1 的明文 flatten。

### 4.7 服务端工具（web_search）

| 厂商 | anthropic | responses | chat |
|---|---|---|---|
| MiniMax | ✅ | ✅ | ❌ 400 `function is empty (2013)` |
| GLM | ✅ | ✅ | ✅ |
| Kimi | ❌ | ✅ | ❌ 400 |

**★DSH 现状：pi-ai 的 `Tool` 接口无 `type` 字段** ⇒ 入站 `server_tool_use` / `web_search_tool_result` / `web_search_call` **全静默丢弃**（全仓 0 命中）⇒ **服务端工具在 DSH 里当前用不了**，除非改造 `Tool` 类型。

### 4.8 ★★ 跨模型加密推理(ec)沿袭：唯一的阻断点与本地补丁

**问题**：Responses 路径已经把整条推理链做得很干净 —— 把整个 reasoning item `JSON.stringify` 进 `block.thinkingSignature`（`openai-responses-shared.js` L653-662），回传时 `JSON.parse` 后原样 push（同文件 L254-256），`include:["reasoning.encrypted_content"]` 由 pi-ai 自动加（`openai-responses.js` L293）。**但这一切在跨模型时全部作废**，因为所有协议共用一道闸：

```js
// pi-ai/dist/api/transform-messages.js —— transformMessages()
const isSameModel = assistantMsg.provider === model.provider &&
                    assistantMsg.api === model.api &&
                    assistantMsg.model === model.id;
...
if (block.type === "thinking") {
    if (!isSameModel) return [];       // ← 跨模型整体丢弃
```

这道闸是**所有协议的公共路径**（`openai-responses-shared.js` L128、`anthropic-messages.js`、`google-shared.js`、`bedrock-converse-stream.js` 都调它），所以 DSH 适配层管不到，**只能改 pi-ai**。上游注释的立场是「签名只对产出它的模型有效」，对 Anthropic 签名确实如此，**但对 Responses 的 ec 不成立**（实测见 §4.3）。

**本地补丁（R-6）**：只放行「同 `provider`+`api`、仅 `model` 不同、且 ec 非空」这一种情形，其余保持上游丢弃。

| 厂商 | ec 跨模型可复用? | 补丁后的实际走向 |
|---|---|---|
| MiniMax | ✅ 8/8（M4 ↔ M3.1-Flash 双向） | ec 保留 → 原生沿袭 |
| Qwen | ❌ 0/8（服务端整块丢弃 item） | ec 非空但服务端丢 ⇒ 退化为「无推理」，不优于也不劣于上游 |
| GLM | — ec 恒 `null` | 不满足条件 ⇒ 走上游丢弃；GLM 靠 §4.6.1 的 prev_id |
| Kimi | — 无该键 | 同上；Kimi 靠明文降级(T3) |

**⇒ 关键设计收益：不需要在 pi-ai 里写厂商分支**。判据是「ec 是否非空」这个客观数据，各厂商天然落入正确分支。

**维护命令**（升级后必跑）：

```bash
cd <插件目录>
node scripts/apply-pi-ai-relay-patch.mjs --check     # 升级后先查：报"未打"且锚点各 1 次 → 可 --apply
node scripts/apply-pi-ai-relay-patch.mjs --apply     # 幂等；语法闸失败自动回滚
node scripts/apply-pi-ai-relay-patch.mjs --selftest  # 13 例离线单测
node scripts/apply-pi-ai-relay-patch.mjs --revert    # 取最新 .bak-dsh-relay-* 还原
```

**⚠ 三个必须知道的事实**：
1. 补丁改的是 **npm 包内文件**，`npm i -g @deepseek-ai/dsh` 会覆盖 ⇒ 升级后必须重放；
2. 改完**必须重启**才生效（pi-ai 已加载进内存，热改文件无效）；
3. 锚点若报「命中次数异常」= 上游结构变了，**不要硬改**，先人工复核再更新脚本锚点。

#### 4.8.1 ★★ relay 侧必须配套（R-7）——只打 pi-ai 补丁在 relay 链里无效

**反直觉但关键**：R-6 只改 pi-ai，**在 relay 链里永远不会被触发**。原因链：

```
relayFlattenReasoning 跨模型 ⇒ 先把 reasoning 块 flatten 成 text 块
        ⇒ 到 pi-ai 时已无 thinking 块可留可丢
        ⇒ R-6 的放行分支根本走不到
```

生产日志实证：`第 8/9 步 → seg2(MiniMax-M3.1-Flash) 原生保留=120条 转text=24块` ⇒ 跨模型段仍在 flatten。

**所以必须成对改**：

| 改动 | 落点 | 覆盖的场景 |
|---|---|---|
| **R-6** | pi-ai `transform-messages.js` | 「非 relay 的直接跨模型」：用户手切模型、subagent 换模型 |
| **R-7** | moa-native `host.mjs` `relayFlattenReasoning` | relay 链内的跨模型段（seg1→seg2 等）|

**R-7 的三条 fail-safe（绝不比原来差）**：
1. **探测不到 pi-ai 补丁 ⇒ 保持 flatten** —— 只上 R-7 不上 R-6，保留的 thinking 会被 pi-ai 丢弃，推理全丢，比 flatten 更差；
2. **部分 reasoning 块带 ec ⇒ 整条退回 flatten** —— 整条保留会让无 ec 的块被丢弃（而非转 text）；
3. 跨 provider / 无 replayState / 无目标 ⇒ 一律 flatten（原行为）。

**两侧都不需要厂商白名单** —— 判据统一为「ec 是否非空」这个客观数据，各厂商天然落入正确分支。

**生产侧怎么确认 R-7 生效**：重启后看 relay 日志，跨模型段（`seg2(...)` 当 seg1 是另一个模型时）的 `原生保留` 应显著上升、`转text` 应下降；MiniMax 段间（M4↔M3.1-Flash）最明显。

---

## 5. ★ 假阴性陷阱（判「没有 X」前必读）

0. **★ 测「跨模型缓存共享」必须单独打印「切过去那一次」的值** —— 不能用整段序列的读数推断。本会话因此误判两次（把同模型二次命中读成跨模型首触；把前序 Kimi 报告的错值当真）。
1. **`reasoning.effort` 是触发开关** —— MiniMax M3 不带该参数就不产 reasoning item。
   **⚠️ 但对 M4/M3.1-Flash 不成立**：实测 48/48 次 ec 恒非空，官方文档写 "reasoning is always on, including when reasoning is omitted"。Qwen 侧则是 **只给 `effort` 不给 `summary` ⇒ ec=0**。
2. **prompt 前缀 100% 命中缓存时，服务端可能不产 reasoning item** ⇒ **判「这个模型没有 ec / 没有 reasoning」前必须重试 ≥3 次**。
3. **`max_tokens` 被 thinking 吃满** ⇒ `stop_reason=max_tokens`、`output_tokens_details.thinking_tokens` 吃满、内容只有 thinking 块没有 text 块 ⇒ 看起来像「正文为空 / 注入不可见」。**测试时 `max_tokens` ≥ 800 并留正文余量。**
4. **厂商侧的假阴性/超时**（实测）：Qwen Token Plan 在 ~2400 token 前缀下**读超时**，而短请求正常 ⇒ 探针要**前缀从短到长逐级试**（300 / 800 / 1500 / 2500 / 5000），遇超时或内容审核失败（`DataInspectionFailed`）立即降一级并记录，不要卡死在长前缀。
5. **★ HTTP 200 ≠ 生效**：跨厂商传推理时，MiniMax 的 `encrypted_content` 喂给 Kimi/GLM → HTTP 200，但 `input_tokens` 169 vs 明文路径 363 ⇒ **静默丢弃而非兼容**。
   ⇒ **判「推理是否真进输入」必须看 `prompt_tokens` / `input_tokens` 增量，不能信状态码。**
6. **★ 重复前缀是坏用例**（见 §4.1.1）：同一句 × N 的前缀**永远不会命中缓存** ⇒ 用它测缓存会得出「这厂商无缓存」的错误结论。
7. **★ 429/错误响应没有 `usage` 字段**（GLM 标准通道实测）：取 `usage.*.cached_tokens` 的默认值 0 会把错误响应当成「缓存不命中」⇒ **判缓存必须同时看 HTTP 状态码。**
8. **★ ec 被篡改时静默失效**：MiniMax ⇒ 静默丢弃并**回落明文**（HTTP 200、答案仍对 ⇒ **不能据此认为 ec 生效**）；Qwen ⇒ 整块 item 丢弃（`input_tokens` 掉回无-item 基线）。⇒ **校验 ec 唯一可靠办法是 ec-only（V6）对照。**
9. **★ 测 `previous_response_id` 必须用最小 payload**（只带 `previous_response_id` + 新问题）—— 混入显式历史项会把 prev 的效果淹没 ⇒ 曾因此误判「GLM 两条路径都不通」。
10. **★ 同一 prompt 下模型会挑同一个数**（实测 MiniMax 三次都挑 `482917`）⇒ 注入式实验**必须加一次性字母盐**，否则 V0 对照出现假阳性（实测 1/12）。
11. **★ 6 位数正则不能用 `\b`** —— 数字紧邻中文会被漏掉 ⇒ 须用 `(?<!\d)\d{6}(?!\d)`。

---

## 5.1 ★ 跨厂商 reasoning 传递的两种失败形态（必须分开治）

| 厂商 | 篡改/不匹配后果 | 性质 | 治理 |
|---|---|---|---|
| **MiniMax** | ec 改 1 字符 → 静默失效**丢弃** | **信息丢失** | 丢错但不误导；`encrypted_content` 原样透传 |
| **Qwen** | 篡改值**被照着继续推理** | **信息污染** | **必须加完整性校验**（摘要/哈希），不能只透传 |
| **Kimi** | 任意明文都能续推，`signature` 不校验 | **信息污染** | 同 Qwen |
| **GLM** | 待测 | 待测 | 待测 |

**跨厂商实测**：Kimi 明文 reasoning → MiniMax/GLM 均 HTTP 200 且答对，但 **MiniMax 会把它当「用户输入」复述**（输出 `Need ignore prefix?` / `Must output only number`）⇒ **污染下游推理流，需加显式分隔标记**。

**★ 结论**：跨厂商只能走**明文降级 + 显式分隔标记**；`encrypted_content` **不可跨厂商**（密钥体系不同，实测静默丢弃）。

---

## 6. ★ 泄漏事件：标签模仿（已修复，防复发）

**现象**：模型在 thinking 通道写出 `</reasoning>`，模仿注入历史里的标签，用闭合标签把正文写进思考通道。

**根因**：跨模型 flatten 原本用 `<reasoning>...</reasoning>` 包裹注入文本 ⇒ 模型模仿。

**实测对比**：修复前 relay 启用前 376 块中 8 个含 `</reasoning>`（2.1%）；启用后 228 块中 **60 个（26.3%）**。

**修复**（commit `4746211`）：**跨模型 flatten 输出无标签纯文本**。

**依据**：pi-ai `dist/api/openai-completions.js` L920-930 `requiresThinkingAsText` 分支注释 —— *"no tags to avoid model mimicking them"*。

**现状守卫**（`host.mjs`）：
- `relayTagEscapeProbe`（L1033）：扫历史 `source.replayState.blocks[].thinkingSignature === "reasoning_text"` ⇒ warn + `guardLedger(event="reasoning-text-field")`。
- 流结束后三条件判定（L2926-2930）：reasoning 含 `</reason` **或** 成对 `<reasoning>` ∧ 无正文 ∧ 无工具调用 ⇒ warn + `guardLedger(event="tag-escape")`。

---

## 7. 验证规程（改完必须跑）

```bash
cd <插件目录>
node scripts/verify-relay-chain.mjs     # 26/26
node scripts/verify-relay-beat.mjs      # 19/19
node scripts/run-all-suites.mjs         # 基线 25/29
```

**已知基线失败（非本次引入）**：`verify-v13` / `verify-v28` / `verify-v46-production-canary` / `verify-v49-citations` —— **stash 掉改动后同样失败** ⇒ 既有基线，不阻塞。

**生产侧验证信号**：relay 日志里的 `原生保留=N条 转text=M块`（2026-12-22 更正旧口径：旧文写「跨模型转 text 应增加」是未打补丁时代的预期）。
- 同模型续步 ⇒ N 随历史增长
- **跨模型切换那一步**（MiniMax 带 ec / Kimi 带非空 summary 且补丁在位）⇒ **原生保留增加、转text 不增加**（对应 `relayFlattenReasoning` 返回 `flattened=0`）；
- 若跨模型切换时 `转text` 增加 ⇒ 说明补丁未在位（L1 fail-safe 自动降级压平防丢）或该块缺 ec / summary 为空。注意：L1 保留不等于 pi-ai 内存模块已打补丁——pi-ai 补丁靠重启加载（详见 `KIMI-RELAY-PROBE-MAINTENANCE.md`）。

> ⚠️ **升级后首启必须重验这个计数**：`DIGEST_SEED` v1→v2 会让历史 prefix digest 失效 ⇒ 计数可能掉 ⇒ 掉了说明 prefix-binding 行为变了，要查。

---

## 8. ★ 修订闭环（本地修订 → 升级后重放）

**你的原则**：插件都在本地，只要修订日志与规范文档齐全，官方改了就下个版本更新后改回来。

**⇒ 三件套缺一不可**：

| 资产 | 位置 | 作用 |
|---|---|---|
| **规范文档** | 本文件 `docs/RELAY-MAINTENANCE.md` | 规则、矩阵、决策表、陷阱 |
| **修订日志** | `docs/RELAY-REVISION-LOG.md` | 每条本地修订：改了什么 / 为什么 / 在哪一行 / 怎么验 / 怎么撤销 |
| **锚点体检脚本** | `scripts/relay-anchor-check.mjs` | 升级后一键查「我改的锚点还在不在、上下文有没有漂移」 |
| **统一维护/感受探针 + 手册** | `scripts/verify-kimi-relay-probes.mjs` + `docs/KIMI-RELAY-PROBE-MAINTENANCE.md` | `--static`（已挂 manifest script 靶随每次 `replay --check` 自动跑）/ `--live`（真 API 交接暗号 + 5m 缓存命中）/ `--trace` / `--all` |

**升级后重放流程**：

1. `node scripts/relay-anchor-check.mjs` ⇒ 列出所有失效锚点（**不要凭记忆找行号**）。
2. 读 `docs/RELAY-REVISION-LOG.md`，对每条失效修订按日志里的「定位锚点（函数名 + 稳定字符串）」重新定位。
3. 改完跑第 7 节的验证规程。
4. 提交时 commit message 写清「重放哪几条修订」。

**锚点定位纪律**：**用「函数名 + 稳定字符串」而不是行号**。行号每次 upstream 改动都会漂移；`relayFlattenReasoning` + `isSameModel` 这类字符串才稳定。

---

## 9. 当前本机配置（可复现）

**生产配置**：`~/.dsh/profiles/web/moa-native.config.json`

当前生产有 5 个 relay 配方（`relay-M4轮换` / `relay-GLM轮换` / `relay-Qwen轮换` / `relay-M4DS轮换` / `relay-Kimi轮换`），以运行位文件实时内容为准。示例 `relay-Kimi轮换`（2026-12-22 核对）：

```json
{
  "relay-Kimi轮换": {
    "refs": [],
    "aggregator": "kimi-coding/k3.2-flash@high",
    "mode": "F",
    "debug": true,
    "relay": {
      "chain": [
        { "model": "kimi-coding/k3.1-pro", "turns": 3, "effort": "max" },
        { "model": "kimi-coding/k3.2-flash", "turns": 7, "effort": "high" }
      ],
      "passReasoning": true
    }
  }
}
```

**本机 provider 协议**（`cordis.patch.yml`）：

| provider | api | baseURL |
|---|---|---|
（2026-12-22 按运行位 `cordis.patch.yml` 实测更正：下列四家 relay provider 当前均为 `openai-responses`；`RELAY-MAINTENANCE.md` 早前 `anthropic-messages`/`openai-completions` 记载为历史状态）

| provider | api（当前实测） | baseURL |
|---|---|---|
| `minimax-cn-direct` | openai-responses | `https://api.minimaxi.com/v1` |
| `qwen-token-plan-openai` | openai-responses | `https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1` |
| `kimi-coding` | openai-responses | `https://api.kimi.com/coding/v1` |
| `zai-coding-cn` | openai-responses | `https://open.bigmodel.cn/api/v1` |

**★ 同一 provider 下可用的其他端点**（实测 200，2026-12-12）：

| provider | 端点 | 状态 | 备注 |
|---|---|---|---|
| `qwen-token-plan-openai` | `/compatible-mode/v1/responses` | ✅ 200 | reasoning item 带**非空** `encrypted_content`；须 `reasoning.summary="auto"` |
| `qwen-token-plan-openai` | `/apps/anthropic/v1/messages` | ✅ 200 | thinking block；`signature` **恒空串** |
| `qwen-token-plan-openai` | DashScope 原生 `/api/v1/services/aigc/text-generation/generation` | ❌ 401 | Token Plan key 不通用 |
| `qwen-token-plan-openai` | Token Plan 原生纯文本路径 | ❌ 400 | url error |

---

## 10. 待办（决策项，非缺陷）

1. ~~**subagent 可选 relay**（用户需求）~~ ✅ **已完成**（commit `a8ed0c0` + 单测 `ba9b2b0`，2026-12-12）：
   - 代码半：`gateBypass` 判定早于 relay 分支 ⇒ subagent 走不到 relay。**解法＝在门控内让路**，不改分支顺序：门控命中后先查配方是否带 `relay.chain`，带则 `return false`（不走 bypass）⇒ 主会话行为完全不变。
   - 配置半：**无需改 `allowedModels`**。主会话默认路由已是 `moa-native/relay-M4轮换`（`agent-default-model`），subagent 省略 provider/model 即继承该路由 ⇒ 门控让路后自动沿袭 relay 链。**（2026-12-14 更正：默认路由现已切至 `moa-native/relay-GLM轮换`；机制结论不变——默认是哪个配方无关紧要，subagent 省略 provider/model 即继承当前默认路由。）**
   - 语义：subagent 有自己的 sessionId ⇒ relay 按其自身 session 计段序 ⇒ 每个子代理从 seg1 起步独立轮换，不与主会话共享节拍。
   - 生产验证：日志 `subagent 门控: 配方带 relay ⇒ 沿袭 relay 链(不直转 aggregator)`。
2. **跨模型 reasoning 走原生通道**：见第 3 节决策表。**C 路线已实测可行并落地**（R-6 补丁 + R-7 块级放行，见 §4.8）；A/B 路线未做。
3. **段级 effort 对齐实时档位**：已做（commit `34a4bc4`），但档位源随 provider 变动 ⇒ 升级后需抽查。
4. **relay 轮换步序归零缺陷**：✅ **已修**（commit `35835da`）。根因＝`relayPickAgg` 判「新用户轮」后只更新 `e.hash` 漏了 `e.seq` ⇒ `b.seq > e.seq` 恒成立 ⇒ 每步判新轮 ⇒ 永远停在 seg1。回归单测 `relay-pickagg-test.mjs` 6/6。

---

## 11. 已知配置缺陷

### 11.1 ✅ 已修：`reasoningEfforts.off: off` 对 Qwen 无效（会 400）

**位置**：`~/.dsh/profiles/web/cordis.patch.yml` → `qwen-token-plan-openai` 段

| 模型 | 修前 `off` 档位 | 实测 `reasoning_effort=off` | 修后 |
|---|---|---|---|
| `qwen3.8-flash` | `off: off` | **400** `invalid_parameter_error` | `off: none` |
| `deepseek-v4.1-flash-1017` | `off: off` | **400** | `off: none` |
| `qwen4-max` | `off: off` | 200（容忍）| `off: none`（统一更稳）|

**厂商合法档位**：`none / minimal / low / medium / high / xhigh / max`。

**影响**：修前用户在 DSH 里把 Qwen 模型的思考强度调到「关」⇒ 该次请求直接 400 失败。

**修复记录**（沙箱七步全过）：
- ①基线 sha256 `9fae51decf28fcfeaa7d9fc5d4c690bcb36341a6aaed11d704cd8ca0923818af` + 备份 `cordis.patch.yml.bak-20261212-172915`
- ②脚本生成改动（Python 二进制安全读写；**原文件纯 LF，字节级只动 3 行**）
- ③结构断言：模型 id 唯一 ✓、每模型 `reasoningEfforts` 键无重复 ✓、值域合法 ✓
- ④沙箱闸：test 实例启动成功、**拦截行 0**、qwen 段正常解析
  ⚠️ **脚本 `patch-preflight.py sandbox` 判红是脚本自身缺陷** —— 它写死探测 3081，而 test 档案配置把端口覆盖成 **3082**（脚本注释已记此坑，2026-12-07）。人工改探 3082 → HTTP 200、拦截行 0 ⇒ 通过。
- ⑤hash 对账：`9fae51decf28` → `9c00101deb2166a4af95ac9cf925b853567688e9de0e6b718f376834eed2dbc3`，diff 恰为 3 行
- 台账：`patch-preflight.py verify --verdict sandbox-manual-pass`，issue `QWEN-OFF-400`
- **⑥生产重启待做**（用户暂缓）⇒ 改动已落盘但**运行位未加载**，需重启生效

**⚠️ 同类但未修**：`internlm-discovery` provider 有 9 处 `'off': 'off'`（带引号形式：`intern-s2` / `Agents-A1` / `Atria-Dawn` / `Atria-Dawn-Preview` / `Sage-A1.5` / `Sage-S2.1-Flash` / `deepseek-v4.1-flash-1017` / `kimi-k3.1-pro` / `qwen3.8-27b`）—— **未测该厂商是否也不接受 `off`**，不在本次范围。

### 11.2 `deepseek-v4.1-flash-1017` 不可进 relay

**理由**：推理**既不可消费也不可生产**（§4.2）⇒ 进 relay 只会制造「以为传了其实没传」的假象。
**⇒ 若要用 DS Flash，只能作单模型直连，不得进 relay 链的任一段。**
