# 参数台账（parameters.md）

> 按 `dsh-plugin-dev` skill 六条纪律第 6 条：一切非显然字面量必须 ①命名常量 ②登记本台账 ③档位四选一。
> **档位定义**：`设计值`（按设计意图确定，不随实测调整）/ `实测调优值`（由实测数据确定）/ `初版占位值`（待审视，后续开发者可挑战）/ `官方参数引用`（跟随上游官方值）。
> 改参数先查本台账；新增参数同 commit 同步本表。

## relay 模式

| 名称 | 值 | 位置 | 档位 | 依据 | 变更 |
|---|---|---|---|---|---|
| `RELAY_FLAGSHIP_TURNS_DEFAULT` | 3 | host.mjs 常量区 | 初版占位值 | 缺省旗舰拍长；未做长链路拐点验证 | 2026-12-11 初版 |
| `RELAY_FLASH_TURNS_DEFAULT` | 7 | host.mjs 常量区 | 初版占位值 | 缺省 flash 拍长；同上 | 2026-12-11 初版 |
| `RELAY_CHAIN_MAX_SEGS` | 12 | host.mjs 常量区 | 设计值 | 面板/横幅一行放不下更多段 | 2026-12-11 |
| `RELAY_CHAIN_MAX_SEG_TURNS` | 64 | host.mjs 常量区 | 设计值 | 防手滑写 `turns:100000` | 2026-12-11 |
| `RELAY_CHAIN_MAX_TOTAL_TURNS` | 256 | host.mjs 常量区 | 设计值 | 周期总拍长上限，同上 | 2026-12-11 |
| `RELAY_TURNS_MAP_MAX` | 512 | host.mjs 常量区 | 设计值 | 会话计步表上限（插入序淘汰，与 `subagentGateCounts` 同档） | 2026-12-11 |
| `RELAY_RESET_ON_USER_TURN` | true | host.mjs 常量区 | 实测调优值 | 新真实 user 消息 ⇒ 计步归零，该轮第一步走旗舰（2026-12-11 用户裁定） | 2026-12-11 |
| **`RELAY_SUBAGENT_MODES`** | `["inherit","segment","cheapest","recipe"]`（cheapest 保留仅向后兼容，UI 已下线） | host.mjs 常量区 | **设计值** | relay 不扇出 refs ⇒ 与并发模式 `subagent_policy` 五档（passthrough/full/replica/beat/every_n）无语义对应，独立成档 | **2026-12-14** |
| **`RELAY_EFFORT_RANK`** | `{"":0, low:1, medium:2, high:3, xhigh:4, max:5}` | host.mjs 常量区 | **设计值** | `cheapest` 档判据（该档 UI 已下线，常量保留供存量配置）；档位序与 `cordis.patch.yml` 的 `reasoningEfforts` 一致。未知/空串视为最低（= 未声明 effort 按模型默认） | **2026-12-14** |

### 配置健壮性与界面声明（2026-12-14 应修三项）

| 问题 | 修复 | 界面声明 |
|---|---|---|
| **应修-6** `relay.subagent` 笔误导致**整条 relay 被丢弃**（静默退回 refs/agg 全扇出，成本意外放大而面板仍显示 relay 已启用） | `loadConfig`：完整归一化失败且存在 `subagent` 时，去掉 `subagent` 重新归一化 —— chain 合法则**保留 relay**、档位降级 `inherit`，并 push warning；只有 chain 本身非法才整条丢弃 | 面板既有「⚠ 配置警告」区块显示降级原因 |
| **应修-3** 面板保存对非法 `relay.subagent` 值「半清洗半不洗」（越界段号/空配方名静默丢键 → 语义悄悄变 inherit；悬空配方名原样落盘） | `outRecipe`：非法值**原样落盘**，不再静默清洗 —— 交由 host 侧 fail-loud / 降级判定 | 保存按钮旁红字清单「⚠ 配置问题 N 项（保存后由 host 判定）」逐条列出后果 |
| **应修-4** 配方重命名/删除不维护其它配方的 `relay.subagent.recipe` 引用（产生悬空引用 → 子代理侧闸门拒绝） | `doRename` / `delRecipe` 调用 `syncSubagentRefs`：重命名同步改为新名，删除清空并回落 `inherit` | 操作后 `st.saved` 提示「已重命名/删除并把 N 处 relay.subagent.recipe 引用同步/清空（需保存生效）」 |

**闸门状态上界面**：`panel.json` 新增 `relayGate: { patchOk, enforced }`（`patchOk` = `piAiEcPatchPresent()` 进程级缓存结果）。relay 编辑区顶部据此显示绿/红状态行 —— 绿色「✅ 启用闸门: pi-ai 补丁已应用」/ 红色「⛔ 未应用 ⇒ relay 会被拒绝」+ 修复命令。


### relay 启用闸门（2026-12-14 新增）

**fail-closed 前置检查**：`relayPreflight(cfg, rc, isSubagent)` 在**每次进入 relay 分支前**执行（不缓存 —— 各配方校验结果不同，全局缓存会互相掩盖）。任一检查失败 ⇒ **拒绝进入 relay**（`RELAY_PREFLIGHT_FAILED`），不做静默降级。

| 检查 id | 判据 | 失败后果 |
|---|---|---|
| `pi-ai-patch` | `piAiEcPatchPresent()`：`transform-messages.js` 内含 `[dsh-relay-patch]` 标记 | 拒绝（除非 `relayPreflight:false`）；给出 `apply-pi-ai-relay-patch.mjs --apply` 指引 |
| `chain` | `relayChainNormalize()` 全部既有校验（段数 ≤12 / 单段拍长钳制 ≤64 / 总拍长 ≤256 / 模型非空） | 拒绝 |
| `sub-recipe` | 仅当 **`isSubagent` 为真**且 `relay.subagent.mode="recipe"`：目标配方存在且自身配了非空 relay.chain。**主会话不做此检查**（relay.subagent 是子代理专属配置，主会话不受其影响） | 拒绝（仅子代理会话） |

**为什么必须 fail-closed**：relay 的跨模型 reasoning 沿袭依赖 DSH 侧的 pi-ai 补丁；补丁缺失时保留的 thinking 块会被 pi-ai 直接丢弃 ⇒ 推理全丢，**比不开 relay 更差**，且现象极难归因（"relay 跑了但思维链断了"）。DSH 升级会覆盖 pi-ai 包 ⇒ 补丁即失效，所以这个检查必须每次运行都做。

| 配置键 | 取值 | 缺省 | 说明 |
|---|---|---|---|
| `relayPreflight` | `true` / `false` | `true` | **顶层键**（非 relay 内）。`false` = 跳过 pi-ai 补丁强制检查（其余检查仍生效），仅供已确认前置条件的进阶用户/自动化测试 |

**与既有 fail-safe 的关系**：`piAiEcPatchPresent()` 原本只用于**降级**（探测不到 ⇒ `relayFlattenReasoning` 压平成纯文本，绝不比原来差）；闸门在同一探测之上加**拒绝**语义，两者不冲突：闸门关（`relayPreflight:false`）时仍会走原来的 flatten 降级。


### `relay.subagent` 配置键（2026-12-14 新增）

| 键 | 取值 | 缺省 | 说明 |
|---|---|---|---|
| `subagent` | `"inherit"` \| `"segment:N"` \| `"recipe:<配方名>"` \| `{mode,segment?,recipe?,effort?}` | `"inherit"` | 子代理在 relay 配方下的路由策略（三档的字符串简写：`segment:N` / `recipe:名称`） |
| `subagent.mode` | `inherit` / `segment` / `recipe`（`cheapest` 仅向后兼容） | `inherit` | 未知值 **fail-loud**（不静默退回 inherit） |
| `subagent.segment` | 整数 `1..chain.length` | — | 仅 `segment` 档；越界 fail-loud |
| `subagent.effort` | 任意合法 effort 串 | `""` | 覆盖该段的 effort；空 = 用段内声明的 effort |

**三档语义**：

| 档位 | 子代理行为 | 适用 |
|---|---|---|
| `inherit`（默认） | 沿袭整条 relay 链，**每个子代理独立从 seg1 起步**按自身 session 计步轮换 | 长任务（实测 64% 的子代理 ≥22 拍，完整走链最优） |
| `segment:N` | **固定用 chain 第 N 段**的模型+effort，不轮换、不消耗计步 | 短/轻任务（实测 36% 的子代理 ≤8 拍，避免重复支付旗舰定调成本） |
| `recipe` | 子代理**改走另一个 relay 配方的整条链**（如 `relay-Qwen轮换`），按自身 session 计步轮换；**主会话不检查此项**(relay.subagent 是子代理专属, 主会话不受它影响); 子代理会话目标缺失 ⇒ 闸门拒绝 | 想让子代理用不同模型组合（如主链 M4DS、子代 Qwen） |
| ~~`cheapest`~~ | **已于 2026-12-14 下线**（用户裁定：自动档没必要） | 存量配置仍解析，UI 不再提供 |

**为什么默认 `inherit`**：向后兼容（零行为变化）。relay 配方在 2026-12-12 起就是"子代理无条件沿袭链"，改默认会静默改变所有现有配方的子代理成本画像。

**实测依据（2026-12-14，trace-20261214 / 28 会话 1578 拍）**：
- 子代理 14 会话 570 拍，M4 占比 **30.2%**（≈主会话 31.7%）⇒ 长子代理确实走完链
- 子代理拍数分布 `1,4,4,5,8,22,23,25,42,55,79,80,102,120` ⇒ **36% ≤8 拍**（这些在 `inherit` 下 62-100% 落在 M4 段）
- 成本结构：M4@max output 占单步成本 **83.9%**；M4 段占 `relay-M4轮换` 总成本 **86.5%**（仅 30.6% 步数）
- 执行质量（工具结果错误率）：M4 **3.4%** vs DeepSeek-Flash **4.0%**（差 0.6pt，短板效应不显著）

### relay 的其它非显然字面量

| 名称 | 值 | 位置 | 档位 | 依据 |
|---|---|---|---|---|
| `RELAY_QUADRANT_*`（象限记录器） | 见 `scripts/relay-quadrant-recorder.mjs` 顶部常量 | 脚本内 | 设计值 | 口径表见 `GUIDE.md` §5.9 |
| pi-ai 补丁锚点期望 | A=1 / B=1 | `scripts/apply-pi-ai-relay-patch.mjs` | 实测调优值 | 锚点须在目标文件中唯一；见 `docs/RELAY-DSH-PATCH.md` |


### Kimi / relay 统一探针参数（2026-12-22，`scripts/verify-kimi-relay-probes.mjs`）

| 名称 | 值 | 位置 | 档位 | 依据 | 变更 |
|---|---|---|---|---|---|
| `API_TIMEOUT_MS_DEFAULT` | 90000 ms | 脚本常量区（可 `--timeout-ms` 覆盖，下限 5000） | 设计值 | 单次 pi-ai 流式请求硬超时（`withTimeout` + `AbortSignal` 双保险），防升级脚本无限挂起 | 2026-12-22 |
| `SUBPROC_TIMEOUT_MS` | 120000 ms | 脚本常量区 | 设计值 | `--static` 子脚本（patch-check/selftest/anchor）单次超时上限 | 2026-12-22 |
| `TURN1_MAX_ATTEMPTS` | 3 次 | 脚本常量区 | 实测调优值 | Pro 首轮未自发调用 `read_file` 时的重试上限（pi-ai 工具走 system `toolsAdded`，仍给 3 次容错） | 2026-12-22 |
| `TURN1_REASONING_EFFORT` / `FLASH_REASONING_EFFORT` | `high` / `low` | 脚本常量区 | 实测调优值 | Pro 用 high 保证产 summary + toolCall；Flash 验收与缓存探针用 low 省 token | 2026-12-22 |
| `PROBE_MAX_TOKENS` | 8192 | 脚本常量区 | 设计值 | 单次响应 maxTokens（覆盖思考+正文） | 2026-12-22 |
| `CACHE_FILLER_REPEATS` | 50（约 2200+ tokens 前缀） | 脚本常量区 | 实测调优值 | 前缀必须超过隐式缓存最小分块粒度（实测 114 tok 不命中、1951 tok 命中），且开头带随机 nonce 防跨次缓存污染 | 2026-12-22 |
| `CACHE_HIT_MIN_TOKENS` | 1000 tokens | 脚本常量区 | 实测调优值 | 第 2 发 `usage.cacheRead` 下限（实测命中 1749~1951） | 2026-12-22 |
| `TRACE_MAX_SESSIONS_REPORT` | 5 个 | 脚本常量区 | 设计值 | `--trace` 无 `--sid` 时最多报告最近 N 个候选会话 | 2026-12-22 |
| 退出码 `0 / 1 / 2 / 64` | `0` 全过 / `1` 补丁 MISSING 或断言失败 / `2` DRIFT 或切片环境错（`--trace` 单跑时含「无样本」）/ `64` 参数错 | 脚本约定 | 设计值 | 与 `local-patch-manifest.json` `script.exitMap`（`0→APPLIED,1→MISSING,2→DRIFT`）严格对齐 | 2026-12-22 |
| 升级脚本探针状态文件 | 正式 `~/.dsh/kimi-relay-probe-last.json`（报告 `*-last-report.json`）；DryRun `kimi-relay-probe-dryrun*.json` | `update-web-unattended.ps1` | 设计值 | DryRun 与正式状态文件隔离，防测试覆盖线上验收凭据 | 2026-12-22 |


## toolUpdate / systemPromptUpdate 能力声明（2026-12-25，§三十）

| 名称 | 值 | 位置 | 档位 | 依据 | 变更 |
|---|---|---|---|---|---|
| `TOOL_UPDATE_OBS_MAX` | 40 | host.mjs §三十 常量区（文件末尾） | 初版占位值 | 每请求透传观测 ring 容量；`toolupdate.json` 只回显最近 20 条 | 2026-12-25 初版 |
| `TOOL_UPDATE_MODES` | `["addition-only","in-history"]` | 同上 | 官方参数引用 | dsh-llm `LlmResolvedModelInfo.toolUpdate` 合法取值（types.ts:442-465） | 2026-12-25 |

| 配置键 | 取值 | 缺省 | 说明 |
|---|---|---|---|
| `toolUpdateOverride` | `{"<provider>/<model>": "addition-only"｜"in-history"｜"off"}` | `{}`（auto） | **顶层键**。逐真实 route 覆盖**伪模型声明**：off=撤 toolUpdate；补值=改/补声明；`systemPromptUpdate` 始终随真实路由。非法值/坏键只 warn 不拒绝启动。⚠ 只改伪模型声明（元数据层），**不改变发往 provider 的请求** |

- 伪模型声明 = 全部 serving 段一致才声明（非 relay 取 aggregator；relay 取 chain 交集；不一致或任一段解析失败 → 不声明）；refs 各自 route 单列，仅观测。
- 观测：三条转发分支（bypass / relay / fanout）逐请求记 `toolUpdateObsRecord`（tools / deferLoading / developer 消息 / tool-addition / tool-removal / toolHistory 计数）；`GET /moa-native/toolupdate.json` 输出静态表 + 最近请求。
