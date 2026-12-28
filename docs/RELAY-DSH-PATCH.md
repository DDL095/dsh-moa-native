# RELAY-DSH-PATCH — relay 串行模式对 DSH 依赖模块的唯一修改

> **一句话**：relay 模式**只改 DSH 依赖链上的一个文件**（`pi-ai` 的 `transform-messages.js`），32 行、单个 hunk。
> 不打这个补丁 relay **仍能跑**，但跨模型 reasoning 会退化成压平文本——这是「能跑」与「思考完整交接」的分界线。
>
> 生成时间：2026-12-14 10:50 北京 · 维护者：lead

---

## 一、为什么必须改（根因）

pi-ai 的 `transform-messages.js` 有一条上游规则：

> **Thinking from another model is dropped.** Signatures and encrypted reasoning are only valid for the model that produced them, and sending readable thinking as plain text makes the new model treat it as part of the visible reply.

上游用 `isSameModel` 判定——**provider、api、model 三者全等才保留 thinking**。

而 relay 的本质就是**同 provider + 同 api 下换 model**（如 `MiniMax-M4` → `MiniMax-M3.1-Flash`）。按上游规则，这种情况下 thinking 会被整块丢弃，relay 的「完整 reasoning 跨模型传递」就落空了。

### 补丁改了什么

在 `isSameModel` 旁新增 `isSameRoute`（只比 provider + api，不比 model），并给跨模型分支加一条**带守卫的放行**：

```js
// [dsh-relay-patch] 同一 provider+api 的跨模型路由(仅模型不同)仍可复用服务端加密推理(ec)
const isSameRoute = assistantMsg.provider === model.provider &&
    assistantMsg.api === model.api;
```

```js
if (!isSameModel) {
    // [dsh-relay-patch] 跨模型: 仅当同一 provider+api 且携带 Responses 的加密推理
    // (reasoning item 内 encrypted_content 非空)时保留, 由服务端解密校验;
    // 其他厂商/协议的签名跨模型无效, 仍按上游原逻辑丢弃。
    if (!isSameRoute || !block.thinkingSignature) return [];
    try {
        const parsedSig = JSON.parse(block.thinkingSignature);
        if (parsedSig && parsedSig.type === "reasoning" && parsedSig.encrypted_content)
            return block;                       // ← 唯一放行点
    }
    catch (e) { /* 非 JSON 签名: 跨模型无效, 按丢弃处理 */ }
    return [];
}
```

### 三重守卫（为什么是安全的）

| 守卫 | 作用 |
|---|---|
| `isSameRoute` | 只放行**同 provider + 同 api** 的换模型；跨厂商一律按上游原逻辑丢弃 |
| `block.thinkingSignature` | 没有签名的 thinking 块不放行（签名是服务端加密推理的载体） |
| `parsedSig.encrypted_content` 非空 | 只放行**Responses API 加密推理**；`JSON.parse` 失败静默丢弃 |

**其余厂商/协议的签名跨模型无效，仍走上游原逻辑丢弃** —— 补丁不放大信任面。

---

## 二、资产清单

| 资产 | 路径 | 说明 |
|---|---|---|
| 补丁本体 | `moa-native/patches/pi-ai-cross-model-ec.patch` | 32 行，单 hunk |
| 应用脚本 | `moa-native/scripts/apply-pi-ai-relay-patch.mjs` | 幂等，锚点 A=1 B=1 |
| 目标文件 | `…/@deepseek-ai/dsh/node_modules/@earendil-works/pi-ai/dist/api/transform-messages.js` | 运行位 |
| 运行位备份 | `transform-messages.js.bak-dsh-relay-<时间戳>` | 由应用脚本生成 |

**源码定位**：`host.mjs` 侧配套逻辑是 `relayFlattenReasoning`（L1016-1095），三段判定：

1. **同模型**（`rr.provider === tp && rr.model === tm`）⇒ `keepNative` 整条保留
2. **跨模型 + 同 provider + `piAiEcPatchPresent()`** ⇒ 逐块带 ec 原生保留（R-6/R-7）
3. **其余**（无 ec 块 / 补丁不在位 / source 缺失）⇒ 压平成无标签纯文本（**fail-safe，不会报错**）

> ⚠️ **第 2 条依赖补丁在位**。`piAiEcPatchPresent()` 探测不到补丁时自动走第 3 条 —— 这就是「不打补丁也能跑」的实现。

---

## 三、应用与验证

```bash
# 应用（幂等，可重复执行）
node scripts/apply-pi-ai-relay-patch.mjs

# 验证 1：标记在位
grep -n "dsh-relay-patch" \
  "$APPDATA/npm/node_modules/@deepseek-ai/dsh/node_modules/@earendil-works/pi-ai/dist/api/transform-messages.js"
# 期望：第 90 行与第 99 行附近各一处 [dsh-relay-patch]

# 验证 2：relay 跑起来看日志
# 切到 Flash 段那一拍应出现「原生保留=N条 转text=0块」（ec 沿袭生效）
# 若出现「转text=N块」且 Native 保留为 0 ⇒ 补丁未生效或被升级覆盖
```

**日志判读**：

| 现象 | 含义 |
|---|---|
| `原生保留=N条 转text=0块` | 补丁在位，跨模型 reasoning 沿袭成功 ✅ |
| `原生保留=0条 转text=N块` | 补丁不在位或跨厂商（跨厂商本来就只能压平） |
| `转text=0块` 但计数不随步数增长 | 异常，需查 `relayFlattenReasoning` |

---

## 四、升级失效与重放

**改的是上游 npm 包 ⇒ 升级 pi-ai / DSH 即失效。**

### 升级后必做

1. 升级完成后**重跑** `node scripts/apply-pi-ai-relay-patch.mjs`
2. 若脚本报锚点缺失（上游改了 `transform-messages.js` 结构）：
   - 用新的运行位文件重新生成补丁（`diff -u` 原版 vs 改动版）
   - 核对**锚点是否仍唯一**（脚本依赖 A=1 B=1，即锚点在文件中只出现一次）
   - 更新 `patches/pi-ai-cross-model-ec.patch`
3. 重启后按 §三 验证 2 检查日志

### 版本兼容史

| pi-ai | 状态 |
|---|---|
| 1.7.0 | 首次打补丁（2026-12-12 19:40） |
| **1.10.0**（随 DSH 0.3.0-rc.1） | **已重放**（备份时间戳 `20261213001359`）；补丁标记在位；跨模型 reasoning 沿袭已实测 working |
| **1.10.0**（随 DSH 0.3.0-rc.2） | **已重放**（备份时间戳 `20261214140824`）；补丁标记在位（`[dsh-relay-patch]` ×2） |

### 回滚

```bash
# 恢复未打补丁的原版
cp transform-messages.js.bak-dsh-relay-<时间戳> transform-messages.js
```

回滚后**relay 会被启用闸门拒绝**(`RELAY_PREFLIGHT_FAILED`，fail-closed)；只有在配置里显式设 `relayPreflight: false` 才会退回旧的「压平文本」降级模式。

---

## 五、与其他机制的关系

| 机制 | 与本补丁的关系 |
|---|---|
| **R-7 块级 ec 放行** | 同一处逻辑的块级细化 |
| **R-8 真路由标注** | `relayFlattenReasoning` 保留 `replayState.response` 真路由——否则伪 provider `moa-native` 被 `forAdapter` 剥掉 `replayState` ⇒ pi-ai 判为 foreign ⇒ thinking/ec 全丢。**与本补丁互补，两处都要在位** |
| **KV 缓存分桶** | **无关**。本补丁传的是**推理内容（ec）**，不是共享 KV 缓存。MiniMax 缓存按模型分桶、跨模型不共享（`cache-bucket-test.mjs` 两次确证） |

> ⚠️ **易混边界**：`ec` 跨模型沿袭 = 推理内容传递；KV 缓存 = 前缀复用。**两者是不同机制，勿混为一谈**。

---

## 六、发布时的注意事项

1. **补丁需用户自己应用** —— 用户装了 `dsh-moa-native` 后必须自己跑一次 `apply-pi-ai-relay-patch.mjs`，否则 relay 会被启用闸门拒绝（fail-closed，不静默降级）。详见 ec）
2. **README 需明示** —— 已在 `release/README.md` / `README.zh.md` 的 relay 章节写明
3. **升级文档需提醒** —— 每次 DSH/pi-ai 升级后重放
4. **本文件随包发布** —— 路径 `docs/RELAY-DSH-PATCH.md`

---

## 七、Kimi 扩展(2026-12-22):可读摘要跨模型 + 5m/1h 缓存 TTL

本节是 R-9 / R-10 的正文;补丁脚本已把两处改动合并进同一个幂等脚本。

### 7.1 为什么 Kimi 需要单独一条通道

Kimi 的 Responses 端点**不签发加密思考**:即使请求带 `include:["reasoning.encrypted_content"]`,响应的 reasoning item 也只有
`id/status/summary/type`(官方文档另写明 `encrypted_content` 固定为 `null`)。因此 §一的「`encrypted_content` 非空才放行」
这条守卫对 Kimi 永远为假 ⇒ 跨模型思考必丢。

Kimi 的可复用载体是**可读**的 `reasoning.summary` / `reasoning.content`。实测(2026-12-22,Coding Plan):只回传第一轮的
reasoning item(不带原问题、不带最终回答),Pro 与 Flash 都能准确回答摘要中的代号 ⇒ 摘要确实进入后续上下文。
代价:可读=可编辑=可能损真,**不等价于 MiniMax 的加密推理状态沿袭**。

放行条件因此写成:

```js
// [dsh-kimi-reasoning-replay] Kimi 不签发 encrypted_content，但端点实测会采用
// 回放的 summary/content；只放行 kimi-coding/openai-responses 的非空可读推理。
const isKimiResponses = model.provider === "kimi-coding" && model.api === "openai-responses";
const hasReadableReasoning = [parsedSig.summary, parsedSig.content]
    .some((parts) => Array.isArray(parts) && parts.some((part) =>
        part && typeof part.text === "string" && part.text.trim()));
if (isKimiResponses && hasReadableReasoning)
    return block;
```

守卫不变式:跨 provider、跨 api、空摘要、非 JSON 签名 ⇒ 一律丢弃(与 MiniMax 分支同一套纪律)。

### 7.2 缓存 TTL:Kimi 只认 implicit/5m/1h

pi-ai 的通用映射把 `cacheRetention:"long"` 译成 OpenAI 专有的 `prompt_cache_retention:"24h"`,
Kimi 端点直接 400(`prompt_cache_retention is not supported`)。修订后:

| cacheRetention | Kimi 出网 | 其它 provider |
|---|---|---|
| `short`(默认) | `prompt_cache_options {mode:"implicit",ttl:"5m"}` | 原样不变 |
| `long` | `prompt_cache_options {mode:"implicit",ttl:"1h"}` | 原样不变(24h/30m) |
| `none` | 只省略 `prompt_cache_key`(Kimi 无 `explicit` 枚举,不伪造) | 原样不变 |

`prompt_cache_retention` 对 Kimi **恒不发**。

### 7.3 配置侧的兜底(补丁未生效也不炸)

`cordis.patch.yml` 的 `kimi-coding` 同时声明:

```yaml
        cacheRetention: long
        compat:
          supportsLongCacheRetention: false
```

未打补丁的旧模块因 `supportsLongCacheRetention=false` 而不会发 `24h` ⇒ 配置与补丁谁先落地都安全。
(`supportsExplicitPromptCacheMode` 在 DSH 侧是 `withhold`,无法配出会发 `30m` 的形态。)

### 7.4 资产与验证

| 资产 | 路径 |
|---|---|
| 应用脚本 | `scripts/apply-pi-ai-relay-patch.mjs`(`--check/--apply/--revert/--selftest`,可加 `--pi-ai-dir` 在 fresh 目录预演) |
| 补丁本体 | `patches/pi-ai-cross-model-ec.patch`、`patches/pi-ai-kimi-cache-ttl.patch` |
| 修订日志 | `docs/RELAY-REVISION-LOG.md` R-9 / R-10 |
| 全案 | `docs/2026-12-22-kimi-responses-reuse.md` |

```bash
node scripts/apply-pi-ai-relay-patch.mjs --check     # 0=完整 1=待应用 2=漂移
node scripts/apply-pi-ai-relay-patch.mjs --apply     # 幂等;语法失败自动回滚本次写入
node scripts/apply-pi-ai-relay-patch.mjs --selftest  # 27 例
```

⚠️ **升级即失效**:补丁打在 DSH npm 闭包内的 pi-ai ⇒ DSH/pi-ai 升级必被覆盖,须按
`dsh-mcp-governance/scripts/local-patch-manifest.json`(id `pi-ai-relay-ec-r6`)重放;且**补丁靠重启生效**(pi-ai 模块常驻内存)。
