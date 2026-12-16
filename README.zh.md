# dsh-moa-native

**[English](README.md)** · 中文

<p>
  <a href="https://www.npmjs.com/package/dsh-moa-native"><img src="https://img.shields.io/npm/v/dsh-moa-native?style=flat-square&color=cb3837" alt="npm version"></a>
  <a href="https://github.com/DDL095/dsh-moa-native/blob/master/LICENSE"><img src="https://img.shields.io/badge/license-MIT-10b981?style=flat-square" alt="MIT License"></a>
  <a href="https://github.com/topics/dsh-plugin"><img src="https://img.shields.io/badge/DSH-Plugin-8b5cf6?style=flat-square" alt="DSH Plugin"></a>
  <img src="https://img.shields.io/badge/Node-%3E%3D22.19-f59e0b?style=flat-square" alt="Node >= 22.19">
</p>

面向 DeepSeek Harness 的原生 Mixture-of-Agents 插件——**generation-time fusion**：参考模型每轮并行产出预演草稿，唯一行动模型带完整工具循环执行。

<img src="docs/banner.svg" alt="dsh-moa-native banner" width="720">

![推荐模式速览](docs/recommended-mode.svg)

## 它解决什么

单一模型有视角盲区。长会话里，你希望每一轮回答背后都有几个模型先审视过局面——但不想为此切换工具、复制粘贴、或放弃工具调用能力。dsh-moa-native 把这条链路内生化：**选一个模型条目 = 整条 MoA 流水线常驻该会话**。

```
用户消息 ──► refs 并行咨询(私有草稿, 互不知晓)
                │
                ▼
          guidance 默认锚点插入(拍点消息处; guidance_anchor:false 才尾随)(不污染会话历史, 不破坏 KV 前缀缓存)
                │
                ▼
          aggregator(行动模型)带完整工具循环执行 ──► 回答用户
```

## 推荐模式(进阶)

**F 镜像 + 3-4 路异构空白 ref + 单一 aggregator + 平行预案纪律**——即上图速览：

- refs 全部用 `__blank__` 空白注入（零指令纯续写=纯模型家族差异，无 persona 干扰）；
- agg 注入选 `agg_forrefsblank`（平行预案纪律：与你判断一致处更可参考、分歧处由你独立裁决、一切行动亲自执行）；
- 出厂 `default` 保持 Hermes 对齐（默认注入的评审式 refs）——新手从 default 开始，熟悉后切推荐组合。

完整架构逐部件逐参数详解见 [architecture.svg](docs/architecture.svg)。

## 节拍模式（v4.4.0）

**重模型每 *m* 步定调，flash 每 *n* 步巡检，其余步骤复用上一拍——缓存有效时零成本（缓存失效则按巡检阵容复燃兜底）。**

![节拍模式](docs/tiered-rhythm.svg)

- **cadence 是第四档**——`user_turn`（每用户轮一次，最省）、`per_iteration`（每步）、`every_n×N`（扇出后跳 N 步再算，周期 = N+1 步）、`tiered`（本节节拍）；
- **两类角色、两种周期**：*定调拍*问重模型（`@max` / `@xhigh`）「方向对不对」——每 *m* 步一次；*巡检拍*问 flash refs「执行有没有漂」——每 *n* 步一次；
- **非拍步即冻结**：复用最近一拍的 guidance，零 refs 调用成本；
- **一拍一事**：某步恰逢定调 + 巡检重叠时，只发定调拍（定调压制当位巡检）；
- **阵容落点**：重模型放 `cadence_tiered.steering`，flash 放 `cadence_tiered.patrol`（省略 = 沿用 `refs`）；节拍档下配方自己的 `refs` 只是巡检回落池；
- **模型看不到节律本身**：拍位/拍型/失败/规模只存在于宿主侧（trace + 面板），注入文本零拍位词汇、零失败明示、零计数（块数仍是一阶投影，设计文档 §四 已诚实列明）。

## relay 模式——串行换模型 + 跨模型 reasoning 交接

**上面的并行模式买的是「广度」：多个模型同时思考同一步。relay 买的是「成本」：旗舰模型先深想几步，然后由廉价模型接手执行，而完整 reasoning 跨模型边界传递。**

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

- **单一 MiniMax（`minimax-cn-direct`）的 `openai-responses`（OpenAI Responses API）接口模式**——两段同属一个 provider、同一个 `api: openai-responses`（baseURL `https://api.minimaxi.com/v1`），正是「跨模型 reasoning 原生沿袭」的适用形态。`relayFlattenReasoning` 只在**同 provider + 同 api** 的换模型时保留 reasoning（需携带 Responses API 的加密推理 `encrypted_content`）；跨 provider 或换接口协议只能压平成文本。该沿袭依赖 pi-ai 的 `transform-messages.js` 补丁——**修订 pi-ai 的引导文件**：[docs/RELAY-DSH-PATCH.md](docs/RELAY-DSH-PATCH.md)。
- **不扇出 refs**——relay 配方每步只跑一个模型，按 `off = 步序 % 周期`（`周期 = Σ turns`）在 `chain` 里轮换；
- **每条真实用户消息都让步序归零**（只有 `source.kind === "user"` 的消息算——goal 自续轮与注入快照不归零），所以每一轮都从旗舰段起步；
- **reasoning 跨模型传递**：`relayFlattenReasoning` 在目标模型能接受时原生保留（同 provider + 同 api 且携带加密推理），否则压平成文本——**不截断、不摘要**。这句「不截断、不摘要」只描述 `passReasoning`（默认 true）路径；`passReasoning:false` 时跳过 flatten 变换，消息原样送出——已有的 reasoning 块不强制剥离，仍可能随上下文发出；
- **上限**：>12 段或周期总拍长 >256 会 fail-loud 拒绝；单段 `turns` 超界则**钳制**到 1–64（<1 取 1、>64 取 64，不报错）；
- **日志**：`relay 第 <步> 步 → segN(<模型>@<effort>) 平移= 历史reasoning=<块数> 原生保留=<条数> 转text=<块数> 轮=<用户轮序号>`。
- **节拍可观测**：dock 徽标与轨迹面板显示 `第N步·segX/Y·轮M`（新轮首拍附「新轮旗舰」标）；`live.json` 的 `entry.relay` 带 `{step, seg, segCount, turnSeq, reset}`，trace 条目带 `relay.reset`。

### relay 与并行模式怎么选

| | 并行（refs 扇出） | relay（串行轮换） |
|---|---|---|
| 每步 LLM 调用 | 1 个 aggregator + N 路 refs 并行 | **恰好 1 次** |
| token 成本 | N 路全额上下文 | 单次调用，且廉价段占多数步 |
| 买到什么 | 思考广度 / 跨家族复核 | 前期旗舰级思考 + 成本下降 |
| **subagent 行为** | 受 `subagent_policy` 门控（默认 `passthrough` → 直转 aggregator，零 refs） | 由 **`relay.subagent`** 决定（默认 `inherit` → 沿袭 relay 链）；`subagent_policy` 不生效 |
| **subagent 计拍** | 不适用 | `inherit`：每个子代理有自己的 `sessionId`，**独立从第 1 段起步**，不与主会话共享节拍 |

**`relay.subagent` —— 子代理档位**（2026-12-14），独立于 `subagent_policy`：**`inherit`**（默认）——子代理沿袭整条 relay 链，按自身 session 从 seg1 独立计步；**`segment:N`**——固定用 chain 第 N 段的模型+effort（不轮换、不消耗计步）；**`recipe:<name>`**——子代理改走另一个 relay 配方的整条链（如 `recipe:relay-Qwen轮换`；目标须存在且带非空 chain，不递归解析）。`relayChainNormalize` 对非法 `relay.subagent` 会 fail-loud 拒绝；配方加载时单独去掉 `subagent` 再归一次 —— chain 合法就保留并把这档降级为 `inherit` 加一条配置警告（只有 `chain` 非法才整条忽略）；`cheapest` 已下线（仍可解析，面板不再提供）。

**为什么 `subagent_policy` 不生效**：relay 的存在意义就是省额度，而这个节省在子代理里同样成立——子代理继承 relay 路由（省略 `provider`/`model`）就得到同样的成本画像。relay 配方的门控判定**排在主/子判定之前**，所以 `subagent_policy` 对它不生效。

### ⚠️ relay 需要给 DSH 的一个依赖打补丁

**这是 relay 唯一触碰的 DSH 侧模块**，也是「relay 能跑」与「reasoning 完整交接」的分界线：

| | |
|---|---|
| 文件 | `@earendil-works/pi-ai` → `dist/api/transform-messages.js` |
| 大小 | 32 行补丁，单个 hunk |
| 补丁 | `patches/pi-ai-cross-model-ec.patch` |
| 应用脚本 | `node scripts/apply-pi-ai-relay-patch.mjs`（幂等，锚点 A=1 B=1） |
| 作用 | 允许 reasoning 块在**同 provider + 同 api 的换模型**时保留（前提是携带 Responses API 加密推理） |
| 不打补丁 | **relay 会被拒绝**（`RELAY_PREFLIGHT_FAILED`）：启用闸门是 fail-closed。先跑 `apply-pi-ai-relay-patch.mjs --apply` 再重启 dsh web。（只有显式设 `relayPreflight: false` 才会退回旧的压平文本降级模式） |

补丁改的是**上游 npm 包**，所以**任何 DSH / pi-ai 升级都会让它失效**——升级后重跑应用脚本。完整说明、验证步骤与回滚：**[docs/RELAY-DSH-PATCH.md](docs/RELAY-DSH-PATCH.md)**。

## 安装

```bash
dsh plugin --profile web add dsh-moa-native
```

> ⚠ **npm 提示** —— npm registry 的 `latest` 可能落后于本 README；本 README 写的是源仓 4.7.4。若上面的命令装到旧版，请用 GitHub Release tarball `dsh-moa-native-4.7.4.tgz`（或源仓检出）从该路径安装。

重启实例并刷新浏览器。配置文件位于 `<DSH_HOME>/profiles/<profile>/moa-native.config.json`——**每个 profile 持有独立配置**（v4.5.3 起按 profile 隔离；更早版本固定读 web profile 的文件，桌面 Desktop profile 的面板会写穿生产 web 配置）。

## 快速开始

1. 设置 → **MoA-Native 控制台**：在默认配置里选 3-4 路 ref（建议各家 flash 档，快且便宜）与 1 路 aggregator（你想常驻的主模型）。**首次安装必须先做这一步**——出厂默认阵容只是示例，须指向你自己已配置的 provider/model；由于 refs 与 agg 被框定为"你自己的预运行草稿"，阵容里可不放与 aggregator 同模型的 ref（省一路成本）。下拉里看到**「模型名（表外）」**标注？= 该条目被当前配置引用但不在本环境模型目录——多为跨 profile/跨机器迁移的阵容，或出厂示例指向你没有的 provider。控制台顶部警告条会一次性汇总全部表外项；把这些路重选为目录内模型即可，警告条自动消失。
2. 保存（热生效）后，在会话输入框的模型选择器里选 **moa-native** 组的条目——`default` 或你保存的任何配方。
3. 正常对话。每轮融合自动发生；`/moaR` `/moaF` 临时切换**参考视野**（阵容/agg/节奏沿用当前条目；控制台首屏有「斜杠生效预览」实时显示实际组合）。subagent 会话默认直转 aggregator（零扇出），可在「subagent 门控」改为每 N 次扇一次（3/5/8/10/15/20/30 七档）或同权全扇。

## 核心特性

**配置即模型**——default 与每个配方都是 provider 页的模型条目；配方 = 阵容+模式+节奏+参数的完整预设包，选谁=该会话常驻谁。

**三级模型选择**（与会话 UI 同构）——每路 ref 与 aggregator 都是 provider → model → effort 三级下拉。

**注入文本模块**——每路 ref 的尾注是可见可编辑的文本模块：默认（类 Hermes）/空白（零注入）/任意自建。没有隐藏角色、没有输出长度契约。

**双参考模式**（默认 F；输入账单更重时选 R）：
- **F · 全量镜像**（默认）—— refs 看到与行动模型完全相同的上下文；KV 前缀缓存命中率 90%+。**成本最高**：每路 ref 每个拍点都按完整 system + tools + 历史计费，输入花销随会话长度增长。推荐阵容（F + 空白注入 flash refs + tiered cadence + 锚点 guidance）正是为压低这笔账：flash 档 refs、拍间冻结复用、比尾随形态少 36% 未缓存 token。
- **R · 裁剪视图**—— Hermes 式工具结果裁剪：去掉 system prompt、折叠工具结果。经济档。其总预算 **per-model 动态**（4.5.2）：每路预算来自各自注册的 context window —— `(window × 0.9 − 8192) × 1.5` 字符，全队按最小值飞，所以 64k ref 会把视图收紧而 1M ref 能看到更多。工具结果截到 Hermes 自己的 4,000 字符（`ref_tool_result_budget`）；`ref_input_char_budget` 若设置则封顶动态预算。未知 window 走保守 128k 基准（警告一次；在 `DSH-MoA-model-registry.json` 填 `contextWindow` 启用精确适配）。

**subagent 门控**——`subagent_policy` 五态：`passthrough`（默认 —— 子会话直转 aggregator，零 refs）、`{every_n: N}`（每第 N 次子会话请求放一次完整扇出）、`full`（子会话与主会话同权全扇）、`replica`（子会话按自身节律跑完整引擎）、`{mode:"beat", lane:"patrol"|"steering", every:N}`（每 N 步单 lane 拍）。设计取舍详见 [SUBAGENT-GATING-DESIGN.md](docs/SUBAGENT-GATING-DESIGN.md)。

**运行轨迹**——四级下钻面板：会话（工作区隔离）→ 轮次 → 各路模型卡片 → advisory 原文全文。重启自动回填；**输入永不落盘**。

**fail-loud**——参考路失败如实标注，绝不静默换路。

## 理论定位

与论文 MoA（arXiv:2406.04692）、Hermes `/moa`、社区第三方 dsh-moa 插件的对比与超越形式：[THEORY-POSITION.md](docs/THEORY-POSITION.md)。

## 配置

配置文件 `~/.dsh/profiles/web/moa-native.config.json`（面板保存热生效）：

```jsonc
{
  "refs": [                                 // 直配阵容; 或用 recipes 命名配方
    "provider-a/model-flash@high",          // 字符串 = 默认注入
    { "model": "provider-b/model-x@max", "injection": "__blank__" } // 对象 = 指定注入模块
  ],
  "aggregator": "provider-c/main-model@max",
  "aggInjection": "agg_forrefsblank",       // 平行预案纪律(推荐组合); 缺省 agg_default
  "mode": "F",                              // F 全量镜像 | R 裁剪视图
  "cadence": "user_turn",                   // user_turn | per_iteration | {every_n: 2} | "tiered"(见上节)
  "subagent_policy": "passthrough",         // 子会话门控: passthrough | {every_n: 5} | full
  "injections": { "critic": "你的首要职责是审视……" },
  "recipes": { "my-lineup": { "refs": ["..."], "aggregator": "...", "mode": "F" } },
  "prices": { "provider-a/model-flash": { "in": 0.2, "out": 0.8 } },  // 可选成本估算
  "trace": true
}
```

## HTTP 接口

| 端点 | 说明 |
|---|---|
| `GET /moa-native/panel.json` | 配置+模型表 |
| `GET /moa-native/trace.json?limit=&ws=` | 运行轨迹 |
| `GET /moa-native/trace-archive.json?date=YYYYMMDD` | 按日归档读取 |
| `GET /moa-native/efforts.json?provider=&model=` | effort 档位查询 |

## 设计边界

- guidance 是**请求级注入**，不写会话历史——会话 UI 里看不到 refs 原文属正常（去面板轨迹看）。
- 参考模型是纯顾问：无工具执行；其建议由行动模型自行采纳。
- 与"比稿式" MoA（多模型各写完整方案再裁决）互补：本插件面向**每轮对话的持续增质**。

## License

MIT
