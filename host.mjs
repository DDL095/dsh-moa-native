// moa-native — DSH 内生 MoA(路 2 / M1):refs advise + aggregator acts
// 设计文档: ../docs/DSH-MoA-v4-native-design.md(正文 v1 + 附录 A 接缝契约 + 附录 B 施工图)
// 形态照搬 Hermes agent/moa_loop.py(v0.22.5):参考模型只看裁剪视图给建议, 行动模型(aggregator)
// 带完整工具循环条件生成。三事件分工(附录 B):
//   agent/pre-step  → /moa 前缀检测+剥除(唯一能看/改 messages 的点)+ 记 pendingMoa(WeakMap)
//   agent/request   → 查 pendingMoa 改路由 provider='moa-native'(model='standard' 占位)
//   llm/stream      → 条件拦截(仅伪路由)→ turn 指纹缓存(user_turn cadence)→ refs 并行直调
//                     → guidance 独立尾随 user message 注入(#112358 铁律:绝不 merge)
//                     → 改写为真实 aggregator 路由 → 返回聚合流
// 递归防线(铁律4): 条件拦截只认 PSEUDO; refs/aggregator 解析出 PSEUDO = 配置错误硬拒。
// M1 范围: /moa 斜杠一次性 + user_turn cadence + 全败跳过注入降级。
// M2 预留: STALE 标注/every_n/中断 settle 窗口(常量已埋)。

import { readFileSync, writeFileSync, mkdirSync, appendFileSync, renameSync, readdirSync, statSync } from "node:fs";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
/* M4.2 client 面板数据通道(TypertRemoteService, v25.1 P0 纯净安装修复):
 * 面板 ↔ host nativeCfg service(readFileSync config + llm 模型表合并)。
 * 原为静态 import 且硬编码本机绝对路径——官方 dsh 不直接依赖 dsh-typert-protocol
 * (仅存在于嵌套 node_modules), 纯净安装/换机/升级布局变化即 ERR_MODULE_NOT_FOUND 且全插件
 * (斜杠/拦截链/adapter)陪葬。改动态 import + 失败降级: typert 通道挂不上只损失面板数据,
 * client 本就有 HTTP 回退(fetch /moa-native/panel.json), 斜杠与拦截链完全不受影响。 */
let __TypertRemoteService = null;
const ensureTypert = async () => {
	if (__TypertRemoteService) return __TypertRemoteService;
	try {
		const mod = await import("@deepseek-ai/dsh-typert-protocol") /* bundle 形态: 裸名经 peerDependencies 于 DSH 安装内解析; 开发仓为绝对路径动态 import, 两种形态在此处分叉 */;
		__TypertRemoteService = mod && mod.TypertRemoteService ? mod.TypertRemoteService : null;
	} catch { __TypertRemoteService = null; }
	if (!__TypertRemoteService) console.warn("[moa-native] dsh-typert-protocol 动态加载失败(面板 typert 通道不可用, HTTP 通道兜底; 斜杠/拦截链不受影响)");
	return __TypertRemoteService;
};

const name = "moa-native";
const PSEUDO = "moa-native";
const __pseudoWinWarned = new Set(); // v25.1: prepareCall contextWindow 未解析一次性告警(防每次调用刷屏)
const __refWinWarned = new Set(); // v4.5.2: R 视图预算的 registry 窗口缺失一次性告警(每 provider/model 一次)

// ── 配置与槽位(与 moa 三件套共享槽位体系: registry + moa.config.json 覆盖层) ──
/* v4.5.3: 配置路径随 profile 解析——apply() 首行按 ctx.profileContext.dir 重指(桌面 desktop profile
 * 与 web 各持独立配置, 杜绝跨 profile 读写串扰; v4.5.2 及以前硬编码 profiles/web, 桌面面板保存会
 * 直接写穿生产 web 配置, 2026-11-09 桌面实测实锤: recipes 2→4)。ctx.profileContext 仅 dsh 启动的
 * profile 挂载(dsh-app-boot profile-context.d.ts 的 Cordis Context 模块增强); 模块加载时回落
 * web 路径=4.5.2 行为不变(旧版宿主/verify 脚本沙箱重放注入 NATIVE_CONFIG_PATH 参数均兼容)。 */
let NATIVE_CONFIG_PATH = join(homedir(), ".dsh", "profiles", "web", "moa-native.config.json");
const MODEL_REGISTRY_PATH = join(homedir(), ".dsh", "DSH-MoA-model-registry.json");

// ── Hermes 常量(原文语义照录, 参考 docs/hermes-ref/moa_loop.py) ──
const REF_TOOL_RESULT_BUDGET = 4000; // R 侧单条工具结果截断预算(头尾各半保留+省略注记)——对齐 Hermes 谱系原值 4k(docs/hermes-ref/moa_loop.py _REFERENCE_TOOL_RESULT_BUDGET); 要更宽的工具结果预览可经 ref_tool_result_budget 放宽(v4.5.1 曾短暂放宽到 8000, v4.5.2 用户裁定回滚对齐谱系, 键保留=调整通道仍在)
const ADVISORY_INSTRUCTION =
	"[The conversation above is the current state of the task. Give your " +
	"most intelligent judgement: what is going on, what should happen next, " +
	"what risks or mistakes you see, and how the acting agent should " +
	"proceed.]";
const REF_PERSONA =
	"You are a reference advisor embedded in a Mixture-of-Agents system.\n" +
	"- You are an advisor only. You have no tools and you have executed nothing. NEVER claim to have executed anything.\n" +
	"- Your output is private guidance for the acting model, not an answer to the user. Do not format it as a user-facing reply.\n" +
	"- Never emit tool-call JSON or function-call syntax. The acting model replays any tool call you suggest; describe actions in plain words instead.";
/* R 侧回滚(2026-11-04 用户裁决「hermes 应该回滚, R 侧也要回滚——那是 R 侧而不是 F 的 blank 侧」):
 * REF_PERSONA/ADVISORY_INSTRUCTION 恢复 23c611c 前原文(Hermes 谱系逐字忠实, docs/hermes-ref/moa_loop.py)。
 * 已知代价(裁定接受): R 模式 system 层重新携带 Mixture-of-Agents/acting model/acting agent 字样——
 * 零框架词不变式收窄到 F 模型面(verify B18 同步改判), R=Hermes 复刻不受辖。 */
// M2 预留: STALE 逻辑见 v3.9 §四——标注已迁宿主侧(trace stale 位+debug 日志), 注入面零 STALE 文本。

/* v4.4.0 用户裁定(2026-11-03「不要让有的模型因为产出太慢而被抛弃」): 两道闸分工必须分清——
 * deadline(单路总耗时上限)=慢滴流闸: 放宽到 600s。旧值 180s 对 @max/@xhigh 重模型偏紧(实测 qwen3.8-max@xhigh
 *   贴死线 180004ms 险胜)。放宽后慢而持续产出的重模型可自行完成, 不被半路掐掉。
 * idle(连续无 chunk 静默)=挂死闸: 放宽到 240s。注意 idle 不是总耗时闸——touch() 每个 chunk(含 reasoning-delta)
 *   都重置, 故它只防真挂死与长输入首前摇(TTFT); 一路总耗时再长(期间持续出流)也不触发。
 *   取 240s 而非 120s: 给 120k 字符镜像的 TTFT 留量, 减少误杀慢思考路。
 * 超时不"整路静默丢弃": 看门狗 abort 带结构化码(REF_DEADLINE/STREAM_IDLE)→ trace 独立 timeout 终态+
 *   账本独立 timeout 桶+面板 ⏱ 标记(宿主侧可见, 模型面零痕迹)。
 * 生效值=refOpts 透传(全局 ref_deadline_ms/ref_idle_ms 优先, 逐槽 ref_overrides[label].deadline_ms/idle_ms 再优先),
 *   缺省落本常量; 超时类不再盲重试(见 classifyRefErr: 看门狗=本地确定性判死, 重发大概率再超时)。 */
const CHUNK_IDLE_MS = 240000; // refs 单路活性看门狗: 连续无 chunk 判挂死(moa 同款语义)
const REF_DEADLINE_MS = 600000; // [盲审 P1] refs 单路总超时: 慢滴流(每 119s 吐一字可无限续命看门狗)拖死整轮的硬上限
const REF_INPUT_CHAR_BUDGET = 160000; // [铁律3 输入侧] refs 视图总字符预算【回落值】(≈128k 窗模型的动态值; 仅当某路 ref 的窗口解析不到时兜底)。v4.5.2 起主路径=per-model 动态预算, 见 refFleetCharBudget
const REF_TRIM_SAFETY_FRACTION = 0.10; // Hermes 同款(docs/hermes-ref/moa_loop.py): 窗口安全系数——动态预算 = 窗口 token×(1−此值)−输出预留
const REF_OUTPUT_RESERVE_TOKENS = 8192; // Hermes 同款(_REFERENCE_DEFAULT_OUTPUT_RESERVE): 动态预算再减的输出预留 token
const REF_CHAR_PER_TOKEN = 1.5; // token→字符保守折算系数(中文≈1.5-2 char/token 最贵, 英文≈4; 取保守小系数=宁可多裁不超窗)
/* ── §五 v3.9 退化守卫(节律化序1, TIERED §5) ── */
const GUARD_CHECK_STEP = 4096;  // 流内检测步长(双通道合并字符预算: 思考+正文累计达此值即检)
const GUARD_LEN_WARN = 16000;   // reasoning 长度预算: 仅 warn 不 abort(kimi 合法长思考不可按长度杀)
/* [用户裁决 2026-12-09 13:2x 北京·撤回输出总量闸, 改为「留痕优先」]
 * 裁决原话要点:「600s 是可以接受的, 只是如果还没有输出就需要记录。然后截断后可以记录文档, 然后后续查看相关的内容。」
 * ⇒ 原 GUARD_OUT_CAP(输出总量闸, 主动 abort)与该裁决冲突, **已撤回**(commit 12a06c9/c455e8a/e140930/aa6bce0 引入, 本次撤回)。
 * 【撤回前的分析, 保留作机构记忆——它解释了「为什么无限续写需要另一套办法」】
 *   detectDegeneration 只判「复读」(同一段反复出现)⇒ 天然查不出「每段都新」的**无限续写**。
 *   12-08 17:19 / 12-09 00:39 / 12-09 09:27 三次终稿路 600s 超时的真实形态就是后者:
 *   usage-ledger 记 outChars=155655/146963/162797 而 outTok=0 + finish=aborted
 *   (上游一直在吐字、但**永不发结束**)⇒ 600s 看门狗 REF_DEADLINE 判死 ⇒ trace 记 chars=0。
 *   守卫台账 12-08/12-09 该时段只有 ref/warn/thinking(reasoning 超 16K 仅 warn)与 ref/timeout,
 *   **零 abort** ⇒ 自相似判据一次没命中(每段都是新的)。
 *   闸值口径曾两次修正: 64000(错, 取自 trace chars=只含正文)→ 128000(同口径 refs 路正常完成最大 108922;
 *   三次失败样本最小 146963 ⇒ 有效区间 (108922,146963))。撤回后不再需要该区间。
 * 【撤回后的处置】不再提前杀流, 改由两道**非破坏性**机制兜住:
 *   ①模型侧 maxTokens(REF_DEFAULT_MAX_TOKENS=32768)⇒ 上游自己收尾(实测上游尊重上限, finish=max_tokens);
 *   ②本地 600s 看门狗(REF_DEADLINE)⇒ 到点判死; **两条路的内容全部落盘留痕**(见 dumpRefArtifact),
 *     落盘内容**不作为终稿采用**(用户裁决) ⇒ 终稿仍走既有回落(v1)。 */
/* [生产实测 2026-12-09] refs 直调的默认输出上限(结构性成因之一):
 * refs 直调**不传 maxTokens** ⇒ 适配器落模型默认(M4=262144)⇒ 模型有 26 万 token 预算可无限续写;
 * 对照: agg 侧恒见 finish=max-tokens 且 outTok=4096 ⇒ 只有 refs 路无上限。
 * 32768 高于全部成功样本(终稿路 stop 的 outTok p95=7563/max=11472; refs tool-calls max=9721)⇒ 不截断正常输出。 */
const REF_DEFAULT_MAX_TOKENS = 32768;
/* [2026-12-09 复核加固] refs 的 maxTokens 必须**钳制在模型自身上限之内**:
 * ①dsh-llm 的 resolveCallWithInfo(index.js:2242)**只在 maxTokens===undefined 时套 defaultMaxTokens,
 *   不做钳制** ⇒ 越界值原样出网, 上游按 "does not support max tokens > N" 拒(400)。
 * ②实测 web profile 有 10 个模型 maxTokens 恰=32768(Agents-A1 / Atria-Dawn / Atria-Dawn-Preview /
 *   Sage-A1.5 / Sage-A1.5-Taiyi / Sage-S2.1-Flash / glm-5.3 / kimi-k3.1-pro / qwen3.8-27b /
 *   deepseek-v4.1-flash-1017)⇒ 缺省值 32768 恰卡边界。
 * ③取值途径: ctx.llm.resolveModelInfo(provider, model) 的 info.defaultMaxTokens
 *   **就是**适配器从 cordis.patch.yml 登记的 maxTokens(dsh-llm-pi-ai index.js:2094
 *   configuredMaxTokens → defaultMaxTokens)⇒ 拿它当上限。
 *   ⚠ normalizeModelInfo 会丢弃 resolved.maxTokens, 只保留 defaultMaxTokens ⇒ 用 defaultMaxTokens 而非 model.maxTokens。
 * ④resolveModel 是**纯查表**(dsh-llm-pi-ai index.js:2077 Promise.resolve().then(快照查表), 不发网络)⇒ 零往返开销。
 * 语义: 只在**越界**时下调(钳制), 不改变任何当前有效配置的取值 ⇒ 零行为变更。 */
function clampRefMaxTokens(mt, modelCap) {
	if (!Number.isFinite(mt) || mt <= 0) return mt;
	if (!Number.isFinite(modelCap) || modelCap <= 0) return mt;
	const cap = Math.floor(modelCap);
	return mt > cap ? cap : mt;
}
const GUARD_HEALTH_DIR = join(homedir(), ".dsh", "moa-native-health"); // §5.3 守卫账本目录(纯 append JSONL)
/* §十一 v15 注入文本模块化(2026-10-25 用户裁决): F 模式尾注不再硬编码单一 hint, 由注入模块系统提供——
 * 三形态: __default__(类 Hermes 修订版, 🔒内置不可编辑)/__blank__(空=零尾注纯镜像)/自建(config.injections);
 * 修订版删除"勿调用工具/不得自称执行/不是给用户答案"三条行为禁令——F 全量镜像下禁令无必要,
 * 模型差异与偏好(含尝试工具调用)应纳入处理而非禁止; 尾注=模块文本完全替换, 系统不隐藏叠加 */
const INJECTION_DEFAULT_NAME = "__default__";
const INJECTION_BLANK_NAME = "__blank__";
const INJECTION_DEFAULT_TEXT =
	"(当前状态: 以上内容即为完整现状。请直接给出你独立的第一人称判断: 正在发生什么/下一步该做什么/"
	+ "有何风险或错误/你的具体建议。你的输出仅供内部参考, 不是给用户的答案。)";
const INJECTION_DEFAULT_TEXT_EN =
	"(Current state: the above content is the complete state. Give your independent first-person judgement directly: what is going on, what should happen next, what risks or errors you see, and your concrete suggestions. Your output is for internal reference only; it is not an answer to the user.)";
/* v4.4.0 中英切换(2026-11-04 用户指令): prompt_lang(顶层 zh|en, 缺省 zh)切换 F 侧内置提示词——
 * 路注入默认/agg 纪律两保留字/机制段 MECH_F 各备双份, 运行时按 cfg.promptLang 取用;
 * R 侧(Hermes 谱系, MECH_R/REF_PERSONA/ADVISORY)不参与切换, 恒原文; 自建注入/纪律段=自由文本
 * (任意语言), 不受此开关管辖——用户语言自由度由自建模块承担。 */
function injDefaultOf(cfg) { return (cfg && cfg.promptLang === "en") ? INJECTION_DEFAULT_TEXT_EN : INJECTION_DEFAULT_TEXT; }
function injectionText(cfg, name) {
	if (name === INJECTION_BLANK_NAME) return "";
	if (!name || name === INJECTION_DEFAULT_NAME) return injDefaultOf(cfg);
	const inj = (cfg && cfg.injections && typeof cfg.injections === "object") ? cfg.injections[name] : null;
	if (typeof inj === "string") return inj;
	console.error("[moa-native] 注入模块「" + name + "」不存在 → 回落默认(fail-visible)");
	return injDefaultOf(cfg);
}
/* §十七 v20: agg 注入(纪律段)三保留字——机制段(N路/视野/未执行)永不可配, 纪律段三形态:
 * agg_default🔒=通用使用纪律 / agg_blank🔒=零纪律纯透明frame / agg_forrefsblank🔒=refs全blank(平行预案)专用纪律;
 * 自建=config.aggInjections; R 模式同样适用(纪律段拼在机制段后) */
const AGG_INJ_DEFAULT_NAME = "agg_default";
const AGG_INJ_BLANK_NAME = "agg_blank";
const AGG_INJ_FORREFSBLANK_NAME = "agg_forrefsblank";
const AGG_DISCIPLINE_DEFAULT_TEXT = "作为私有上下文: 这些预演里的判断仅作参考, 与你判断不一致处由你独立裁决; 采纳其中的建议(含命令/工具调用)前先核对当前对话与工具结果, 行动由你亲自执行。你的答复直接面向用户本身, 这些预演只作你内部的判断依据。";
const AGG_DISCIPLINE_DEFAULT_TEXT_EN = "As private context: the judgements in these rehearsals are for reference only; where they disagree with your own judgement, you adjudicate independently. Before adopting any of their suggestions (including commands or tool calls), verify against the current conversation and tool results; you carry out the actions yourself. Your reply faces the user directly; these rehearsals serve only as your internal basis for judgement.";
const AGG_DISCIPLINE_FORREFSBLANK_TEXT = "把这些预演记录当作你自己先跑过一遍的经历来用: 与你判断一致处更可参考, 分歧处由你独立裁决; 其中叙述的执行都只是预演、并非已发生的事实, 一切行动由你在当前对话里亲自决定与执行。你的答复直接面向用户本身, 这些记录只作你内部的判断依据。";
const AGG_DISCIPLINE_FORREFSBLANK_TEXT_EN = "Use these rehearsal records as your own prior pass through the work: where a record agrees with your own judgement it is worth more reference; where they diverge you adjudicate independently; any execution narrated in them is rehearsal only, not something that happened; you decide and carry out every action yourself in the current conversation. Your reply faces the user directly; these records serve only as your internal basis for judgement.";
function aggDisciplineDefaultOf(cfg) { return (cfg && cfg.promptLang === "en") ? AGG_DISCIPLINE_DEFAULT_TEXT_EN : AGG_DISCIPLINE_DEFAULT_TEXT; }
function aggDisciplineForRefsBlankOf(cfg) { return (cfg && cfg.promptLang === "en") ? AGG_DISCIPLINE_FORREFSBLANK_TEXT_EN : AGG_DISCIPLINE_FORREFSBLANK_TEXT; }
function aggInjectionText(cfg, name) {
	if (name === AGG_INJ_BLANK_NAME) return "";
	if (!name || name === AGG_INJ_DEFAULT_NAME) return aggDisciplineDefaultOf(cfg);
	if (name === AGG_INJ_FORREFSBLANK_NAME) return aggDisciplineForRefsBlankOf(cfg);
	const inj = (cfg && cfg.aggInjections && typeof cfg.aggInjections === "object") ? cfg.aggInjections[name] : null;
	if (typeof inj === "string" && inj.trim()) return inj;
	console.error("[moa-native] agg 注入模块「" + name + "」不存在 → 回落 agg_default(fail-visible)");
	return aggDisciplineDefaultOf(cfg);
}
/* 【第十道根因·常量 2026-12-05】moa-native 内层请求(agg/终审预审 refs)的 purpose 标签。
 * 【DSH 契约】dsh-llm/lib/types/types.d.ts:529-533 —— LlmRequestPurpose = "Auxiliary request
 *   purposes declared by their producer packages"; 普通对话请求留空(purpose 缺省)。
 *   运行时**无白名单校验**(只影响 TS 类型) ⇒ 插件可用自定义键。
 * 【为什么必须标】DSH timeline 插件的 llm/stream 快照守卫是
 *   `options.purpose === void 0`(dsh-timeline/lib/index.js:2425) ⇒ 带 purpose 的请求
 *   **不被当作主会话对话抓快照**。而 moa-native 的内层 agg 是**嵌套** ctx.llm.stream 转发,
 *   带 sessionId 且 signal 与主会话同引用 ⇒ 守卫全通过 ⇒ 抓到**改写后**的 messages
 *   (含 [DONE]/预审注入) ⇒ 报告请求再原样重放 ⇒ 用户在 timeline 报告里看到 [DONE] 与「预审」。
 * 【不影响什么】① provider 请求体不含 purpose(只进 header 准备); ② moa-native 拦截器第一行
 *   `provider !== PSEUDO ⇒ 放行`, 内层 provider 是真实 provider ⇒ 行为不变;
 *   ③ 唯一按值特判的是 purpose === "compaction"(加一个 header) ⇒ 本键对模型零影响;
 *   ④ usage-ledger/usage-board 不按 purpose 分类。 */
const MOA_INNER_PURPOSE = "moa-native-agg";
const CACHE_TTL_MS = 60 * 60 * 1000; // guidance 缓存 TTL(turn 指纹命中下); 2026-12-06 用户裁决 10min→60min(停顿久一点不重扇)
const NEG_CACHE_TTL_MS = 60 * 1000; // [盲审 Fix7] 全败负缓存短 TTL: 60s 内同 turn 不重跑(故障喘息窗口)
const CACHE_MAX = 32; // fanout 缓存容量上限(超限清最老)
const EVERY_N_MAX = 20; // cadence every_n 上限(2026-12-06 用户裁决 10→20; 此前硬截 10 ⇒ 面板想设更大被静默截断)

/* ── guidance 定点插入(v4.5.0 缓存友好化): 把 guidance 钉在拍点位置, 而非尾随 ──
 * 尾随形态 = [拍点历史][后续新增][G] ⇒ provider 的缓存断点落在末条(即 G 本身), 而下一轮
 *   G 不在同一位置 ⇒ 与上一轮缓存的公共前缀只到 [拍点历史], G 每步重新付一遍
 *   (实测冻结步 agg 未缓存 p50 与 |G| 同量级)。
 * 定点形态 = [拍点历史][G][后续新增] ⇒ [拍点历史][G] 逐字节稳定 ⇒ 整段命中, 每步只付增量。
 *   附带收益: 模型面顺序变为「拍点预演 → 其后实际执行」, 消解"方案落后于其执行"的困惑。
 * 护栏(逐条实现, 缺一即失效):
 *   ①绝不改 options.messages(只造新数组) ⇒ refs 镜像仍是干净历史, 无回声自激回路;
 *   ②锚点按消息 id 定位——surface 的 replace 会移动节点下标, 用下标必漂移;
 *   ③不插在 assistant(tool_use) 与其 tool_result 之间(Anthropic 系要求 tool_result
 *     紧跟 tool_use, 中间插一条 user 消息会被拒);
 *   ④锚点缺失/位置不安全 ⇒ 回落尾随(安全退化, 收益归零, 行为与改造前一致)。 */
function guidanceAnchorInsert(messages, anchorId, guidanceText) {
	const tail = { role: "user", content: [{ type: "text", text: guidanceText }] };
	if (!anchorId) return { messages: [...messages, tail], anchored: false, reason: "no-anchor" };
	const idx = messages.findIndex((m) => m && m.id === anchorId);
	if (idx < 0) return { messages: [...messages, tail], anchored: false, reason: "anchor-missing" };
	const at = messages[idx];
	if (at && at.role === "assistant" && Array.isArray(at.toolCalls) && at.toolCalls.length) {
		return { messages: [...messages, tail], anchored: false, reason: "anchor-has-tool_use" };
	}
	/* 插入点之后若还有 tool_result ⇒ 打断连续 tool_result 序列 ⇒ 不安全(回落)。
	 * (Anthropic 系适配器按"连续 toolResult 消息"收集, 见 pi-ai anthropic-messages.js:1198) */
	const nxt = messages[idx + 1];
	if (nxt && (nxt.role === "tool" || nxt.role === "toolResult")) {
		return { messages: [...messages, tail], anchored: false, reason: "next-is-tool-result" };
	}
	const out = messages.slice();
	out.splice(idx + 1, 0, tail);
	return { messages: out, anchored: true, reason: "ok" };
}
/** 拍点锚点 id = 当次请求消息数组末条的消息 id(拍点历史的最后一条)。 */
function guidanceAnchorIdOf(messages) {
	if (!Array.isArray(messages) || !messages.length) return null;
	const last = messages[messages.length - 1];
	return (last && typeof last.id === "string" && last.id) ? last.id : null;
}


// ── M4.4 运行轨迹观测(内存 ring; fail-safe: 埋点异常绝不影响融合主链路) ──
// 用户需求(2026-10-24): 直观看 refs 各路进度/耗时/advisory 原文——补齐 generation-time fusion
// 相比 judgment-time MoA(拉 subagent 面板天然可见)缺失的过程可观测性。重启即清(会话级观察)。
const TRACE_MAX = 60; // ring 容量(轮)
const TRACE_TAIL_RESTORE = 15; // v25.2(用户裁决): 冷启动回填窗口=最近 15 轮(凑够即停, 更旧文件保持压缩不解)
const TRACE_COUNTER_FILE = "total.turns"; // v25.2: totalTurns 持久化计数文件(启动零解压)
const TRACE_TEXT_CAP = 16000; // 单路 advisory 全文截断(防单条爆内存)
const traceRing = [];
/* §八 v12: zstd 多帧归档(DSH 会话 session.v4.jsonl.zstd 同款, node:zlib 内置)——
 * 每轮 entry 一行 JSON 单帧追加, zstdcat/DSH 读取器均可全量解回; 开关沿用 config.trace */
const TRACE_DIR = join(homedir(), ".dsh", "moa-native-traces");
function traceArchiveLine(entry) {
	try {
		const d = new Date(), pad = (x) => String(x).padStart(2, "0");
		mkdirSync(TRACE_DIR, { recursive: true });
		const f = join(TRACE_DIR, "trace-" + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + ".jsonl.zstd");
		/* 单帧原子重写: 读旧解压→追加新行→整体重压→tmp+rename(Node 单调用多帧解压不可靠, 实测); 崩溃零损坏 */
		let text = "";
		try { text = zstdDecompressSync(readFileSync(f)).toString("utf8"); } catch { /* 新文件 */ }
		text += JSON.stringify(entry) + String.fromCharCode(10);
		const tmp = f + ".tmp-" + process.pid + "-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
		writeFileSync(tmp, zstdCompressSync(Buffer.from(text, "utf8")));
		renameSync(tmp, f);
	} catch (e) { try { console.error("[moa-native] trace 归档失败(fail-safe): " + (e && e.message)); } catch { /* noop */ } }
}
function traceArchiveRead(dateStr) {
	const f = join(TRACE_DIR, "trace-" + dateStr + ".jsonl.zstd");
	try { return zstdDecompressSync(readFileSync(f)).toString("utf8"); } catch (e) { throw e; }
}
let traceSeq = 0;
/* ── §九 v13: 轨迹会话化——wsId 反查 + turnInSession + totalTurns ──
 * 工作区隔离基石(2026-10-25 实测): DSH 会话存储 = ~/.dsh/sessions/<wsDir>/<会话id>/, 会话目录双形态:
 * 主会话 session-<uuid> / 子会话裸 <uuid>(v4.3.11 前旧索引漏收后者); wsDir=工作区路径编码
 * (--D-my-workspace-- = D:\my-workspace, 中文 ~XXXX~ 转义), sessionId→ws 可反查 */
const SESSIONS_DIR = join(homedir(), ".dsh", "sessions");
const wsIndex = new Map(); // sessionId → wsDir(如 --D-my-workspace--)
/* §五 前置⑥(序1 落地): turn 级守卫排除名单 sessionId → {fpKey, labels:Set}——守卫剔除路本 turn 内不再重扇, fpKey 变(新 turn)自动作废 */
const turnGuardExcl = new Map();
/* §三十 v4.3.11(2026-11-01 实锤修复): DSH 0.2.1-rc.x 会话目录双形态——主会话 session-<uuid>,
 * 子会话裸 <uuid>(头 origin:'subagent'/delegationDepth≥1 完好在档)。旧过滤器只收 session- 前缀
 * → wsOf(子会话)恒 null → sessionOriginOf 走不到读头分支, fail-open 判 "main" 并永久缓存
 * → v27 门控自上线起对真实子会话 100% 失效(每步全量扇 refs)。裸 uuid 精确正则防误收非会话目录。 */
/* §五 前置⑩(节律化序1): 会话目录判定改按内容——目录含 session.v4.jsonl.zstd 即索引,
 * 免疫未来 DSH 目录名第三形态(v4.3.11 双名形白名单只是止血); BARE_SESSION_DIR 保留
 * 仅供 verify replay/统计对照, 不再参与索引判定。 */
const BARE_SESSION_DIR = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function isSessionDirContent(base) {
	try { return statSync(join(base, "session.v4.jsonl.zstd")).isFile(); } catch { return false; }
}
function wsIndexBuild() {
	try {
		for (const ws of readdirSync(SESSIONS_DIR, { withFileTypes: true })) {
			if (!ws.isDirectory()) continue;
			try { for (const s of readdirSync(join(SESSIONS_DIR, ws.name), { withFileTypes: true })) if (s.isDirectory() && isSessionDirContent(join(SESSIONS_DIR, ws.name, s.name))) wsIndex.set(s.name, ws.name); } catch { /* 单 ws 读失败跳过 */ }
		}
	} catch { /* sessions 目录不存在 → 空 index */ }
}
function wsOf(sessionId) {
	if (!sessionId) return null;
	if (!wsIndex.has(sessionId)) wsIndexBuild(); /* miss 再扫(新会话; readdir 毫秒级, 落档频率低可接受) */
	return wsIndex.get(sessionId) || null;
}
/* §二十六 v27(2026-10-28 用户决策): subagent 门控识别——会话头 origin==='subagent' 或
 * delegationDepth>0 即子会话(创建即定, 只读一次永久缓存; 头不可读=按主会话, 门控只收紧子会话不误伤)。 */
const sessionOriginCache = new Map(); // sessionId → "subagent" | "main"
function sessionOriginOf(sessionId) {
	if (!sessionId) return null;
	if (sessionOriginCache.has(sessionId)) return sessionOriginCache.get(sessionId);
	/* §五 前置⑧(v3.9.1 fail-closed): 归属不可判(wsIndex 不可达/头不可读) ⇒ 按 subagent 处置
	 * (受门控/降 passthrough, 禁全量扇出——不可判⇒main 会复现 74 次非法扇出原 bug)+warn 可见。 */
	let origin = "subagent", suspect = true;
	try {
		const wsDir = wsOf(sessionId);
		if (wsDir) {
			const text = zstdDecompressSync(readFileSync(join(SESSIONS_DIR, wsDir, sessionId, "session.v4.jsonl.zstd"))).toString("utf8");
			const h = JSON.parse(text.split("\n")[0]);
			if (h && (h.origin === "subagent" || (Number.isFinite(h.delegationDepth) && h.delegationDepth > 0))) { origin = "subagent"; suspect = false; }
			else if (h) { origin = "main"; suspect = false; }
		}
	} catch { /* 头不可读=不可判 */ }
	if (suspect) log(null, "warn", "会话归属不可判(" + sessionId + "): fail-closed 按 subagent 处置(门控生效); 若为主会话误判请检查 sessions 目录形态", sessionId);
	if (sessionOriginCache.size >= 1024) sessionOriginCache.clear(); /* 简单防膨胀 */
	sessionOriginCache.set(sessionId, origin);
	return origin;
}
const turnCounter = new Map(); // sessionId → 会话内真实轮次(turnInSession)
const subagentGateCounts = new Map(); // §二十六 v27: subagent every_n 门控计数(sessionId → 第 n 次被拦截请求)
let totalTurns = 0; // 累计使用次数(全部归档行数; 启动时统计, 落档 +1)
function tracePush(cfg, entry) {
	if (!entry || (cfg && cfg.trace === false)) return null;
	try {
		entry.seq = ++traceSeq;
		entry.ts = Date.now();
		/* §九 v13: 会话内真实轮次(跨重启回填续号; seq 保留进程级流水号语义不动) */
		const sid = entry.sessionId || null;
		if (sid) { const n = (turnCounter.get(sid) || 0) + 1; if (turnCounter.size > 2048 && !turnCounter.has(sid)) turnCounter.delete(turnCounter.keys().next().value); turnCounter.set(sid, n); entry.turnInSession = n; } /* v4.4.0 审计修复(host审计#6): 容量上限 2048 FIFO(新 sid 插入时淘汰最旧; 淘汰后该会话 turnInSession 重计=显示性退化可接受), 对齐 sessionOriginCache 1024 */
		entry.refs = entry.refs || [];
		if (traceRing.length >= TRACE_MAX) traceRing.shift();
		traceRing.push(entry);
		return entry;
	} catch { return null; }
}
/* §九 v13/v25.2: 冷启动回填——最新文件往回凑最近 ≤TRACE_TAIL_RESTORE(15) 轮(用户裁决), 凑够即停
 * (更旧文件保持压缩不解, 启动解压量从「3 天全量」降到「通常 ≤2 个文件」); per-session 轮次计数器与
 * traceSeq 按回填行最大值续号; 无归档=静默空 ring。窗口外旧会话的 turnInSession 不再续号(显示重计, 可接受)。 */
function traceRestore() {
	try {
		let lines = [];
		try {
			const files = readdirSync(TRACE_DIR).filter((f) => /^trace-\d{8}\.jsonl\.zstd$/.test(f)).sort().reverse(); /* 新→旧 */
			for (const f of files) {
				try {
					const text = zstdDecompressSync(readFileSync(join(TRACE_DIR, f))).toString("utf8");
					const day = text.split("\n").filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
					lines = day.concat(lines); /* 保持旧→新时序 */
					if (lines.length >= TRACE_TAIL_RESTORE) break; /* v25.2: 凑够即停 */
				} catch { /* 单文件损坏跳过 */ }
			}
		} catch { /* 目录不存在 */ }
		for (const e of lines) {
			if (Number.isFinite(e.seq) && e.seq > traceSeq) traceSeq = e.seq;
			/* 旧行无 turnInSession → 按归档行序为同会话推断续号(文件序=时序) */
			if (e.sessionId) {
				const base = turnCounter.get(e.sessionId) || 0;
				const t = Number.isFinite(e.turnInSession) ? Math.max(e.turnInSession, base + 1) : base + 1;
				e.turnInSession = t; turnCounter.set(e.sessionId, t);
			}
		}
		for (const e of lines.slice(-TRACE_TAIL_RESTORE)) { e.restored = true; traceRing.push(e); }
		console.log("[moa-native] 回填: " + Math.min(lines.length, TRACE_TAIL_RESTORE) + " 轮入 ring(窗口 " + TRACE_TAIL_RESTORE + ", 扫描 " + lines.length + " 轮凑够即停)");
	} catch (e) { console.error("[moa-native] v13 回填失败(静默, 不影响主链路): " + (e && e.message)); }
	/* v25.2: totalTurns 计数文件优先(启动零解压); 缺失=首次迁移全扫一次并落盘 */
	try {
		let total = null;
		try { const v = parseInt(readFileSync(join(TRACE_DIR, TRACE_COUNTER_FILE), "utf8").trim(), 10); if (Number.isFinite(v) && v >= 0) total = v; } catch { /* 无计数文件 */ }
		if (total === null) {
			total = 0;
			for (const f of readdirSync(TRACE_DIR)) {
				if (!/^trace-\d{8}\.jsonl\.zstd$/.test(f)) continue;
				try { total += zstdDecompressSync(readFileSync(join(TRACE_DIR, f))).toString("utf8").split("\n").filter((l) => l.trim()).length; } catch { /* 单文件损坏跳过 */ }
			}
			try { mkdirSync(TRACE_DIR, { recursive: true }); moaAtomicWrite(join(TRACE_DIR, TRACE_COUNTER_FILE), String(total)); } catch { /* noop */ }
		}
		totalTurns = total;
		if (total) console.log("[moa-native] 累计: 全部归档共 " + total + " 轮(计数文件)");
	} catch { /* 目录不存在 */ }
}
function traceRefStart(entry, label, provider, model, effort, injection) {
	if (!entry) return;
	try { entry.refs.push({ label, provider, model, effort: effort || "", injection: injection || "", status: "running", startTs: Date.now() }); } catch { /* noop */ }
}
/* ── [2026-12-05 批次B] trace 计费用价表加载器(与 usage-ledger/lib.mjs 同源同单位) ──
 * 【为什么自带一份而不 import 兄弟目录】moa-native 与 usage-ledger 在生产是**各自独立的 RUN 段副本**
 * (~/.dsh/plugins/moa-native/ 与 ~/.dsh/plugins/usage-ledger/), 运行时彼此不可见 ⇒ import 兄弟仓路径
 * 在生产会 ERR_MODULE_NOT_FOUND ⇒ 只能各带一份副本。⚠ 两份须保持同源: 价表路径、provider→文件名映射、
 * 优先级顺序、RMB[0/1/2]=输入/输出/缓存 的语义, 改动需同步(usage-ledger/lib.mjs:28-84)。
 * 【单位】元(RMB)/百万 token —— 与 usage-board 看板同口径, 数字可比。 */
const TRACE_PRICING_DIR = join(homedir(), ".pi", "agent", "extensions", "pi-usage-monitor", "pricing-data");
const TRACE_PRICING_PRIORITY = ["deepseek", "zhipu", "minimax", "moonshot", "dashscope"];
const TRACE_PROVIDER_TO_PRICING_FILE = {
	"deepseek-official": "deepseek", "deepseek": "deepseek", "deepseek-account": "deepseek",
	"zai-coding-cn": "zhipu", "bigmodel-cn-anthropic": "zhipu", "glm-anthropic": "zhipu", "glm-anthropic-proxy": "zhipu", "zai-anthropic": "zhipu", "zai": "zhipu",
	"minimax-cn": "minimax", "minimax": "minimax", "minimax-cn-proxy": "minimax", "minimax-cn-direct": "minimax", "minimax-cn-direct": "minimax",
	"kimi-coding": "moonshot", "kimi": "moonshot",
	"qwen-token-plan-cn": "dashscope", "qwen-token-plan": "dashscope", "qwen-token-plan-anthropic": "dashscope", "qwen-token-plan-openai": "dashscope",
	"dashscope-token-plan": "dashscope", "dashscope-token-personal": "dashscope", "dashscope": "dashscope",
};
let tracePricingCache = null, tracePricingStamp = "";
function loadTracePricing() {
	try {
		const names = readdirSync(TRACE_PRICING_DIR).filter((f) => f.endsWith(".json")).sort();
		const stamp = names.map((f) => { try { return f + ":" + statSync(join(TRACE_PRICING_DIR, f)).mtimeMs; } catch { return f; } }).join("|");
		if (tracePricingCache && stamp === tracePricingStamp) return tracePricingCache;
		const order = [];
		for (const p of TRACE_PRICING_PRIORITY) { const f = p + ".json"; if (names.includes(f)) order.push(f); }
		for (const f of names) if (!order.includes(f)) order.push(f);
		const byModel = {}, byProvider = {};
		for (const f of order) {
			let j = null;
			try { j = JSON.parse(readFileSync(join(TRACE_PRICING_DIR, f), "utf8")); } catch { continue; }
			const models = (j.models || []).filter((m) => { let tp = m.tokenPricing; if (tp && tp.pricing) tp = tp.pricing; return tp && tp.RMB; });
			const stem = f.replace(/\.json$/, "");
			const first = models[0];
			if (first && !(stem in byProvider)) {
				let tp = first.tokenPricing; if (tp && tp.pricing) tp = tp.pricing;
				byProvider[stem] = { in: tp.RMB[0] || 0, out: tp.RMB[1] || 0, cache: tp.RMB[2] || 0 };
			}
			for (const m of models) {
				if (!m.id || m.id in byModel) continue;
				let tp = m.tokenPricing; if (tp && tp.pricing) tp = tp.pricing;
				if (tp && tp.RMB) byModel[m.id] = { in: tp.RMB[0] || 0, out: tp.RMB[1] || 0, cache: tp.RMB[2] || 0 };
			}
		}
		tracePricingCache = {
			byModel, byProvider,
			priceOf(provider, model) {
				let p = model ? byModel[model] : null;
				if (!p && provider) { const f = TRACE_PROVIDER_TO_PRICING_FILE[provider]; if (f) p = byProvider[f]; }
				return p || null;
			},
		};
		tracePricingStamp = stamp;
		return tracePricingCache;
	} catch { return tracePricingCache || { byModel: {}, byProvider: {}, priceOf: () => null }; }
}

function traceRefDone(entry, label, ok, chars, err, text, statusOverride, usage) {
	if (!entry) return;
	try {
		const s = entry.refs.find((r) => r.label === label && r.status === "running") || entry.refs.find((r) => r.label === label);
		if (!s) return;
		/* v4.4.0: timeout 独立终态(≠failed)——宿主侧可见"这一路是被闸判死不是模型报错";
		 * 模型面零痕迹(该路整块不入 guidance, §四 三不可见不变)。 */
		s.status = statusOverride ? statusOverride : (ok ? "done" : "failed");
		s.ms = Date.now() - s.startTs;
		s.chars = chars || 0;
		if (err) s.err = sanitizeErr(err); /* v25.1: trace err 脱敏+120 截断(原文曾明文入归档, 与 guidance 侧口径统一) */
		if (ok && text) s.text = String(text).slice(0, TRACE_TEXT_CAP);
		/* [2026-12-05 批次B·真实 token] provider usage 真值落点(供 trace 计费, 免 chars/2 粗估)。
		 * DSH usage chunk 的 TokenUsage 字段: inputTokens/outputTokens/totalTokens?/
		 * cacheReadTokens?/cacheWriteTokens?/reasoningTokens? —— 原样存, 不自造归一格式。 */
		if (usage) s.usage = usage;
	} catch { /* noop */ }
}
function traceAggStart(entry, provider, model, effort) {
	if (!entry) return;
	try { entry.agg = { provider, model, effort: effort || "", status: "running", startTs: Date.now() }; } catch { /* noop */ }
}
function traceAggDone(entry, ok, chars, err) {
	if (!entry || !entry.agg) return;
	try {
		entry.agg.status = ok ? "done" : "failed";
		entry.agg.ms = Date.now() - entry.agg.startTs;
		entry.agg.chars = chars || 0;
		if (err) entry.agg.err = sanitizeErr(err); /* v25.1: 同 traceRefDone 脱敏口径 */
	} catch { /* noop */ }
}
function traceFinish(entry, status) {
	if (!entry) return;
	try { if (entry.finishedAt) return; } catch { /* noop */ } /* v4.4.0 审计修复(host审计#1): 终态幂等闸——同一 entry 只落档一次/只计一次 totalTurns(同 seq 双归档+持久计数双写不可逆膨胀)。现役职责=通用重复收尾兜底(agg 段收尾与 finally 兜底若同时到位, 只认先到者); 原注释所述的"零块降级分支先 finish"路径已在 P3-2 消除; finishedAt 仅本函数写, traceAggDone 不触碰 */
	try { entry.status = status; } catch { /* noop */ }
	try { if (entry.status !== "running" && !entry.finishedAt) entry.finishedAt = Date.now(); } catch { /* noop */ } /* v25.1: 完成时刻(client 终态 15s 窗口以此为准, 修长轮完成即隐) */
	if (status === "done" || status === "failed") {
		/* §九 v13: 落档前补 ws(工作区短名; 旧行无此字段读出时动态反查) + 累计计数 */
		try { if (entry.sessionId && !entry.ws) { const w = wsOf(entry.sessionId); if (w) entry.ws = w; } } catch { /* noop */ }
		traceArchiveLine(entry);
		totalTurns++;
		try { moaAtomicWrite(join(TRACE_DIR, TRACE_COUNTER_FILE), String(totalTurns)); } catch { /* fail-safe: 计数落盘失败不阻断 */ }
	}
}

const MOA_PREFIX = /^\/moa([RF]?)(?![\w-])/; // /moa(默认档)/moaR(裁剪)/moaF(全量 mirror); 后不得紧跟词字符

// ── 0.2.2-rc.1 迁移: 伪路由作为 selection(A′ 方案) ────────────────────────────
// 背景: 0.2.2-rc.1 起, 宿主在 step 准备期固定本步模型(dsh-agent-loop/lib/index.js:671
// `const selection = this.model.current()`), 并在 agent/request 瀑布后**硬断言**
// 「proposedConfig 的 provider/model/reasoningEffort 不得与 selection 不同」
// (同文件 :1000-1001) ⇒ 旧写法「在 agent/request 里改写路由」在 rc.1 会直接抛错崩 turn。
//
// A′ 的要点: **伪路由不再是"在请求瀑布里改出来的东西", 而是"本 step 的 selection 本身"**。
//   · 落点 = agent/inbox/claimed(agent-loop:106-109, 由 claim() 在 :670 发射),
//     早于 :671 读 selection ⇒ select() 写入后 :671 立刻读到。
//   · 宿主断言比对的是 proposedConfig vs selection ⇒ 两者同为伪路由 ⇒ 天然相等 ⇒ 不抛错。
//   · llm/stream 拦截器判据(:1804 `options.provider !== PSEUDO`)一行不改 —— 因为
//     request.provider 来自 selection.provider(agent-loop:1069) ⇒ 仍是 PSEUDO。
//   · 伪 provider 名仍出现在请求层 ⇒ usage-ledger 的 SYNTH_PROVIDERS 防双计(:26)
//     与 per-user-models 的伪路由放行(:21/:69/:406)都不破。
//
// 双轨: 0.2.1-rc.3 无 agent.model(实测: rc.3 的 dsh-agent/lib/types/model-selection.js
//   只导出 installModelSelection, 无 AgentModel 类; rc.3 agent-loop 里 this.model 零命中)
//   ⇒ 用**能力检测**而非版本号判据(中间版 rc.4/rc.5 也会误判字符串)。
//   rc.3 轨 = 保持原「agent/request 改写」逻辑逐字不动 ⇒ 零回归。
//
// 「粘住」对策: request/header 事件会把匹配的 pending 退休, 但 lastUsed 保留该路由
//   (dsh-agent/lib/types/model-selection.js:56-59) ⇒ 伪路由会成为 lastUsed ⇒ 后续普通
//   step 的 current() 读到 lastUsed = 伪路由 ⇒ **粘住**。故每个 step 前都要把 selection
//   显式设回真路由(见 inbox/claimed 监听器)。
//
// 配方语义: selection.model 承载 standard/ref/full/配方名; llm/stream 侧的配方识别
//   (:1810 `cfg.recipes[options.model]`) 原样成立 ⇒ GUI 选配方与 /moa 前缀两场景都不破。
function agentHasSelect(agent) {
	return !!agent && typeof agent.model?.select === "function";
}
/**
 * 轨道判据 = 能力检测 + **逃生舱覆盖**。
 *
 * 默认(auto): 纯能力检测 —— `typeof agent?.model?.select === "function"`。
 *   覆盖范围已实测六版(0.2.1-rc.3/rc.4/rc.5 = rc.3 轨; 0.2.2-alpha.2/alpha.3/rc.1 = rc.1 轨),
 *   契约切换点在 **0.2.2-alpha.2**(不是 rc.1) ⇒ 按版本号判轨必错 ⇒ 绝不认版本号。
 *
 * 逃生舱(route_track 配置项, 缺省 auto):
 *   · "selection" = 强制走 rc.1 轨(即便宿主没有 select(), 也按 selection 语义准备; 若宿主
 *     确实没有 select() 则本轨无法工作 ⇒ 调用点会因 select 不存在而跳过, 行为退化为不干预)。
 *   · "rewrite"   = 强制走 rc.3 轨(即便宿主有 select(), 也在 agent/request 里改写路由;
 *     ⚠ 在有硬断言的宿主上**会抛错崩 turn** ⇒ 仅供「宿主行为异常、怀疑断言未生效」时排查用)。
 *   ⇒ 用途: 能力检测万一误判(或未来宿主改了契约形态), 用户可零改码切换轨道, 而不必等发布新版本。
 *   ⚠ 与 guidance_anchor 同范式: 缺省自动、显式才覆盖。
 */
/**
 * route_track 的独立热读(mtime 缓存)。
 *
 * ⚠ 为什么不直接用 loadConfig(): loadConfig() **无缓存**(每次同步读盘 + 完整解析),
 *   而 route_track 只在 `agent/inbox/claimed`(每 step)与 `agent/request`(每请求)被读
 *   ⇒ 走 loadConfig() 会给热路径加两次同步读盘(真实性能回归)。
 *   ⇒ 这里用 mtime+size 判定的轻量缓存: 只在文件真的变了才重读。
 *   (对照 model-fallback 的 makeHotReader(3000ms TTL)—— 同一思路。)
 */
let routeTrackCache = { at: 0, mtime: 0, size: 0, value: "auto" };
/* ⚠ 告警标记独立于缓存对象: 缓存对象每次重读都被**整体替换** ⇒ 标记若挂在对象上会丢失
 *   ⇒ 告警会反复刷(每步一次)⇒ 噪声淹没日志。 */
const routeTrackWarned = { selectionNoSelect: false };
function routeTrackCached() {
	try {
		const st = statSync(NATIVE_CONFIG_PATH);
		if (routeTrackCache.at && routeTrackCache.mtime === st.mtimeMs && routeTrackCache.size === st.size) {
			return routeTrackCache.value;
		}
		const j = JSON.parse(readFileSync(NATIVE_CONFIG_PATH, "utf8"));
		const v = (j && (j.route_track === "selection" || j.route_track === "rewrite")) ? j.route_track : "auto";
		routeTrackCache = { at: Date.now(), mtime: st.mtimeMs, size: st.size, value: v };
		return v;
	} catch {
		return "auto"; /* 无文件=默认 */
	}
}
/**
 * 该 agent 该走哪条轨: true = rc.1 轨(selection), false = rc.3 轨(agent/request 改写)。
 *
 * ⚠ 强制档的**防炸回落**: route_track="selection" 但宿主没有 select() ⇒ rc.1 轨物理不可工作
 *   (selection 是这套轨道的唯一写入通道)⇒ 强制等于自杀 ⇒ **回落能力检测**(即 rc.3 轨)。
 *   route_track="rewrite" 但宿主**有** select() 与硬断言 ⇒ 改写会抛错崩 turn ⇒ 这是用户的
 *   明确选择(排查用), 不回落, 但每次生效都打 warn 让代价可见。
 */
function useSelectionTrack(agent) {
	const forced = routeTrackCached();
	if (forced === "selection") {
		if (agentHasSelect(agent)) return true;
		/* 宿主无 select() ⇒ rc.1 轨不可工作 ⇒ 回落能力检测(并一次性告警, 标记独立防重刷)。 */
		if (!routeTrackWarned.selectionNoSelect) {
			routeTrackWarned.selectionNoSelect = true;
			console.warn("[moa-native] route_track=selection 但宿主无 agent.model.select() ⇒ 回落自动判据(rc.3 轨)。请检查 DSH 版本。");
		}
		return false;
	}
	if (forced === "rewrite") {
		/* rewrite 在有 select() 与硬断言的宿主上会崩 turn ⇒ 一次性告警让代价可见(用户明确选择, 不回落)。 */
		if (agentHasSelect(agent) && !routeTrackWarned.rewriteAssert) {
			routeTrackWarned.rewriteAssert = true;
			console.warn("[moa-native] route_track=rewrite: 宿主存在 selection 硬断言 ⇒ 改写路由会崩 turn(仅排查用)。");
		}
		return false;
	}
	return agentHasSelect(agent);
}
/**
 * 「粘住」对策的账本: agent → **MoA 轮之前**的 selection(用户的原选择)。
 *
 * 粘住机制: request/header 事件把「匹配的 pending」退休, 但 lastUsed 保留该路由
 *   (dsh-agent/lib/types/model-selection.js:56-59) ⇒ current() = pending ?? lastUsed
 *   ⇒ 伪路由会成为 lastUsed ⇒ 后续普通 step 仍读到伪路由。
 *
 * ⚠ 复位目标不是「某个绝对真路由」, 而是**MoA 轮之前用户自己的选择** —— 因为用户有两种
 *   正常用法(实测 web-run.log: /moa 前缀 9 次 + GUI 常驻选配方 5275 次「节拍MOA」等):
 *     ① 普通会话选真路由 + 偶尔 /moa        ⇒ 复位目标是真路由
 *     ② GUI 常驻选 moa-native/<配方名>      ⇒ 复位目标是**常驻配方**(仍是伪路由!)
 *   故复位必须回到「MoA 轮之前的选择」, 而非硬编码真路由。
 *
 * ⚠ 不用 agent.options 作兜底: 它是创建时快照(dsh-agent-loop:539 赋值后无写入),
 *   用户改选后即过期; 且 GUI 常驻配方场景下 options **本身就是伪路由**, 用它会破坏常驻语义。
 * ⚠ 不读 session.snapshotEvents(): rc.1 已标 @deprecated(dsh-session:1448-1452
 *   "new calls are prohibited") ⇒ 不引入新调用。
 */
const preMoaSelection = new WeakMap(); // Agent → MoA 轮之前的 selection

/**
 * 「本插件自己写进去的伪路由」标记集: Agent → 上一次由本插件 select() 写入的伪模型名。
 *
 * 为什么需要它(实测发现的第三种用法, checkpoint 未覆盖):
 *   生产日志(2026-11-05 18:29)显示当前主用量是 **GUI 常驻配方** ——
 *   `prepareCall: moa-native/节拍MOA` 持续出现 ⇒ 用户在 provider 页把会话**常驻**选成
 *   `moa-native/<配方名>`。此时 selection 从一开始就是伪路由(且**不是**本插件写的)。
 *   若只按「cur.provider === PSEUDO ⇒ 复位」判定, 就会把**用户自己的常驻选择**误当成
 *   「上一轮 /moa 残留的伪路由」⇒ 复位回 preMoaSelection ⇒ **常驻配方语义被破坏**
 *   (会话会掉出 MoA 模式, 变成直转 aggregator 或真路由)。
 *
 * 判据: 只有「当前伪路由 == 本插件上次写入的那个伪模型名」才是残留 ⇒ 才允许复位。
 *   · /moa 轮写的是 standard/ref/full ⇒ 复位判据成立。
 *   · GUI 常驻配方写的是配方名(节拍MOA 等)⇒ 与本插件写入的值不同 ⇒ 不复位, 常驻语义保住。
 *   · 用户中途从 /moa 的 standard 改选到常驻配方 ⇒ 当前伪路由名 ≠ 本插件写的 ⇒ 也不复位(正确)。
 *
 * ⚠ 附带 turn 边界: 复位只在**跨 turn**时做(forced.turn !== 当前 turn)。
 *   同一 turn 内用户追加消息(如 MoA 跑到一半又补一句)也会触发 claimed(user 消息) ——
 *   若无 turn 判据, 那里会误复位 ⇒ **中断当前 MoA turn**(rc.3 轨不会: 它的 pendingMoa
 *   按 turn 匹配, 同 turn 内继续改写为伪路由 ⇒ MoA 继续)。故必须跨 turn 才复位。
 */
const moaForcedPseudo = new WeakMap(); // Agent → { model: 本插件写入的伪模型名, turn: 写入时的 turn }

// ── M4 配方(完整预设包)──
// 2026-10-24 15:25 用户裁定: **无内置配方**——provider 页只有 standard(默认直配=四路 flash
// 最高档+glm@max 聚合)+ 用户自建配方("都是要自己创造")。命名条目/共享槽位名仍可解析(兼容层)。

// ── 小工具 ──
function errText(e) { return e instanceof Error ? e.message : String(e); }
function hashStr(s) {
	let h = 5381;
	const n = Math.min(s.length, 8192); // 前 8K 足够做指纹键
	for (let i = 0; i < n; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
	return (h >>> 0).toString(36);
}
function flattenText(content) {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		let out = "";
		for (const p of content) if (p && p.type === "text" && typeof p.text === "string") out += p.text;
		return out;
	}
	return "";
}
function log(cfg, level, msg, sid) {
	/* [会话来源标记·2026-12-14 用户要求] 可选第 4 参数 sessionId: 有则前缀 [sid=前8位]。
	 * 8 位短 id 足够在 ~/.dsh/sessions/<ws>/ 下 glob 反查完整 id, trace 归档另有全量 sessionId;
	 * 无会话上下文的启动/配置类日志不传该参数(不产生空标记)。 */
	/* 去掉 DSH 的 "session-" 公共前缀后再取 8 位——否则主会话全都只显示 [sid=session-], 零区分度(2026-12-14 实测发现) */
	const tag = sid ? "[sid=" + String(sid).replace(/^session-/, "").slice(0, 8) + "] " : "";
	const line = "[moa-native] " + tag + msg;
	if (level === "error") console.error(line); else console.log(line);
}

// ── 槽位解析(native 独立槽位 > registry > moa.config.json 覆盖层; 无硬编码兜底) ──
// M4: NATIVE_CONFIG_PATH 的 slots 段最优先——moa-native 专属槽位(native-ref1/2/3+native-agg 等)
// 可独立换代不干扰 moa 三件套; 槽位值 'provider/model[@effort]'。
function readSlots() {
	const slots = {};
	const norm = (v) => {
		if (typeof v === "string") return v;
		if (v && typeof v === "object" && typeof v.provider === "string" && typeof v.model === "string" && v.provider && v.model) return v.provider + "/" + v.model;
		return null;
	};
	/* §七解耦(2026-10-24 用户指示): 砍掉 MOA_CONFIG_PATH(moa 三件套配置)层——
	 * 槽位=native config slots + MODEL_REGISTRY 数据文件(纯只读), 三件套改动不再影响本插件 */
	for (const path of [NATIVE_CONFIG_PATH, MODEL_REGISTRY_PATH]) {
		try {
			const j = JSON.parse(readFileSync(path, "utf8"));
			if (j && typeof j.slots === "object" && j.slots) for (const k of Object.keys(j.slots)) { const n = norm(j.slots[k]); if (n) slots[k] = n; }
		} catch { /* 缺失/损坏 → 跳过该层 */ }
	}
	return slots;
}
/* ── v4.5.3: 表外引用扫描(初始引导强化) ──
 * 背景: 配置引用的 provider/model 不在本环境模型目录(跨 profile/跨机器迁移的定制阵容——如桌面读到
 * web 的四路 flash 私有反代阵容)时, 面板下拉只标孤立的「（表外）」, 用户无从知道是什么/为什么/怎么办。
 * 本扫描把清单汇成一条 warning 随 effective.warnings 下发——client 工作台顶部既有警告条直接渲染, 零 client 改动。
 * 目录快照=30s TTL 缓存(面板 list/models 都会触发全枚举, 缓存削重复); 枚举失败=不扫(fail-open, 不阻断面板)。 */
let __catalogCache = { at: 0, providers: null }; // {at, providers: {prov: Set(models)}}
async function catalogSnapshot(ctx) {
	const now = Date.now();
	if (__catalogCache.providers && now - __catalogCache.at < 30000) return __catalogCache.providers;
	const providers = {};
	try {
		const provs = await ctx.llm.listProviders();
		for (const p of (Array.isArray(provs) ? provs : [])) {
			const midx = typeof p === "string" ? p : (p && (p.id || p.provider || p.name));
			if (!midx) continue;
			try { const ms = await ctx.llm.listModels(midx); providers[midx] = new Set((Array.isArray(ms) ? ms : []).map((m) => (m && typeof m === "object" ? (m.id || m.model || String(m)) : String(m))).filter(Boolean)); } catch { providers[midx] = new Set(); }
		}
		__catalogCache = { at: now, providers };
	} catch { return __catalogCache.providers; /* 枚举失败=用旧快照或 null */ }
	return providers;
}
/* 扫描直配 refs/aggregator + 全部自定义配方的全部引用; 槽位名经 readSlots 展开; 返回 warning 文案或 null */
function scanOffCatalog(cfg, providers) {
	if (!providers || !Object.keys(providers).length) return null; // 目录空(枚举失败/干净环境无 provider)=不扫
	const slots = readSlots();
	const off = new Set();
	const checkEntry = (entry) => {
		let s = entry;
		if (s && typeof s === "object") s = s.model;
		if (typeof s !== "string" || !s) return;
		if (slots[s]) s = slots[s]; // 槽位名展开(与 resolveEntry 同语义)
		const at = s.lastIndexOf("@"); if (at > 0) s = s.slice(0, at); // 剥 effort
		const i = s.indexOf("/");
		if (i <= 0) return; // 无 provider 段(槽位名/格式异常)不判表外——解析失败有自己的 fail 路径
		const prov = s.slice(0, i), model = s.slice(i + 1);
		if (!(providers[prov] && providers[prov].has(model))) off.add(s);
	};
	for (const r of (cfg.refs || [])) checkEntry(r);
	checkEntry(cfg.aggregator);
	for (const k of Object.keys(cfg.recipes || {})) { const rc = cfg.recipes[k] || {}; for (const r of (rc.refs || [])) checkEntry(r); checkEntry(rc.aggregator); }
	if (!off.size) return null;
	const list = [...off];
	return "阵容表外 " + list.length + " 处(不在本环境模型目录): " + list.slice(0, 6).join(", ") + (list.length > 6 ? " 等" : "") + " ——多为跨环境迁移的配置(其他 profile/机器的定制阵容), 本环境无法调用; 请在工作台把这些路重选为本环境可用模型(下拉中标「表外」的即待处理项)";
}
// 'provider/model[@effort]' → {provider, model, effort?}; 槽位名先经 slots 表展开
function resolveEntry(entry, slots) {
	let s = entry;
	if (typeof s === "string" && slots[s]) s = slots[s]; // 槽位名展开
	if (typeof s !== "string") return null;
	let effort;
	const at = s.lastIndexOf("@");
	if (at > 0 && at < s.length - 1) { effort = s.slice(at + 1); s = s.slice(0, at); }
	const i = s.indexOf("/");
	if (i <= 0 || i >= s.length - 1) return null;
	const out = { provider: s.slice(0, i), model: s.slice(i + 1) };
	if (effort) out.effort = effort;
	return out;
}

// ── 配置(热读取; 缺省=内置默认阵容) ──
/* 【D5·2026-12-14】记录 relayPreflight 是否被显式关闭 —— panel.json 的 relayGate.enforced 必须反映
 * 实际配置, 否则设了 relayPreflight:false 的用户会看到"未应用会被拒绝"的误报红字。 */
let _relayPfEnforced = true;
function loadConfig() {
	let j = {};
	try { j = JSON.parse(readFileSync(NATIVE_CONFIG_PATH, "utf8")); } catch { /* 无文件=默认 */ }
	/* cadence: "user_turn"(默认, 最省钱档 #67199) | "per_iteration"(≡every_n:0) | {every_n: N}
	 * v25.2 语义(用户裁决): N=「跳 N 步」; 1-EVERY_N_MAX 钳制(2026-12-06 上限 10→20); 0=每步(per_iteration 等价)
	 * ⚠ 真实语义(2026-12-06 实测澄清, 勿再按「扇出后跳过 N 个工具步」理解): N 的计数单位 = **被拦截的请求数**
	 *   (entryCount 仅在缓存命中分支 +1, 新建条目归零) ⇒ 每 N 个请求跑一次完整协作, 间隔内复用上次建议。
	 *   且缓存键含真 user 消息序号 + 内容 hash ⇒ **每条新提问必换键 ⇒ 该轮第一步必扇**(与 N 无关)。 */
	let cadence = { kind: "user_turn" };
	const cadWarns = []; /* tiered 参数校验告警收集(cadence 解析早于 warnings 声明, :393 处并入) */
	/* v4.4.0 验证期修复(2026-11-03 用户实锤「节拍MOA 配方 14 轮 beat 全 null」): 参数表解析与激活位解耦——
	 * 原实现把 normalizeTiered 耦合在顶层 cadence==="tiered" 分支内, 用户全局 user_turn + 配方 cadence="tiered" 时
	 * cfg.tiered 恒 null → E.tiered null → 节拍引擎整体熄火(每轮全 refs 扇出; s=1 定调/s%n 巡检/s%m 定调全不触发)。
	 * 新语义: cadence_tiered 键在盘即解析进 cfg.tieredParams(供配方级激活消费); 顶层激活位 tieredOn 只由
	 * j.cadence==="tiered" 点亮(直连面不被残留参数表意外点亮); 配方级激活在 E.tiered 接线(:1571)。
	 * 守卫纪律: 仅键在盘才调用 normalizeTiered——verify v21/v22/v25/v25_2 eval 本函数且提取列表无 normalizeTiered(审计 L1 名单校准, 漏 v25_2)。 */
	const tieredOn = j.cadence === "tiered";
	/* v4.4.0 中英切换: prompt_lang 顶层键(zh|en, 缺省 zh; 非法值 warn 后按 zh)——只辖 F 侧内置提示词。
	 * 同 cadWarns 模式: 告警早收晚并(warnings 声明在后, 直接 push 会 TDZ)。 */
	const promptLang = (j.prompt_lang === "en") ? "en" : "zh";
	const promptLangWarns = (j.prompt_lang !== undefined && j.prompt_lang !== "zh" && j.prompt_lang !== "en") ? ["prompt_lang 非法(只认 zh|en, 缺省 zh), 已按 zh 执行"] : [];
	const tieredParams = (tieredOn || (j.cadence_tiered && typeof j.cadence_tiered === "object")) ? normalizeTiered(j.cadence_tiered || {}, cadWarns) : null;
	if (j.cadence === "per_iteration") cadence = { kind: "every", n: 0 };
	else if (j.cadence && typeof j.cadence === "object" && Number.isFinite(j.cadence.every_n) && j.cadence.every_n >= 0) cadence = { kind: "every", n: Math.min(EVERY_N_MAX, Math.floor(j.cadence.every_n)) };
	/* v4.4.0 可见性修复(2026-11-03 实测): 顶层 cadence="tiered" 原被三个 else-if 全跳过 ⇒ cfg.cadence 恒 {kind:"user_turn"},
	 * 而激活位在 cfg.tiered ⇒ provider 页 default 条目把节拍档谎报成 user_turn(用户看不到自己在节拍档)。
	 * 归一形态 = {kind:"tiered"}(与配方级 effCadence 同形); 消费侧 fanoutDue 只认 kind==="every", 节拍档走 E.tiered 分支, 无回归。 */
	else if (j.cadence === "tiered") cadence = { kind: "tiered" };
	else if (typeof j.cadence === "string" && j.cadence !== "user_turn") console.log("[moa-native] cadence=" + j.cadence + " 无法识别, 按 user_turn 执行(节拍档请用 \"tiered\")");
	/* M4 mode: "R"(裁剪视图) | "F"(全量 mirror) | 缺省 null=按配方绑定(面板三态; 拦截链兜底 R) */
	let mode = null;
	if (j.mode === "F" || j.mode === "full" || j.mode === "mirror") mode = "F";
	else if (j.mode === "R" || j.mode === "ref" || j.mode === "trimmed") mode = "R";
	/* M4 recipe: 配方表=纯用户自建(无内置; 配方=完整配置预设包:
	 * refs+aggregator+mode+cadence/settle_ms/reference_max_tokens/debug 全字段, 选中即整套切换) */
	/* §十一 v15: refs 元素兼容两种形态——字符串 "prov/model@effort"(=默认注入)或
	 * 对象 {model, injection}(injection=注入模块名, 省略=__default__); injections=用户自建注入文本表 */
	const okRef = (r) => (typeof r === "string" && r) || (r && typeof r === "object" && typeof r.model === "string" && r.model);
	const injections = {};
	if (j.injections && typeof j.injections === "object") {
		for (const [k, v] of Object.entries(j.injections)) if (typeof v === "string" && v.trim() && k !== INJECTION_DEFAULT_NAME && k !== INJECTION_BLANK_NAME) injections[k] = v;
	}
	/* §十七 v20: agg 注入(纪律段)——自建字典(三保留字运行时合成不落盘) + 顶层选择 */
	const aggInjections = {};
	if (j.aggInjections && typeof j.aggInjections === "object") {
		for (const [k, v] of Object.entries(j.aggInjections)) if (typeof v === "string" && v.trim() && k !== AGG_INJ_DEFAULT_NAME && k !== AGG_INJ_BLANK_NAME && k !== AGG_INJ_FORREFSBLANK_NAME) aggInjections[k] = v;
	}
	const aggInjection = (typeof j.aggInjection === "string" && j.aggInjection) ? j.aggInjection : AGG_INJ_DEFAULT_NAME;
	/* §十八 P1: 配置级 fail-visible——引用不存在的注入名(运行时回落但用户应看到) */
	const warnings = [];
	for (const w of cadWarns) warnings.push(w); /* §二 v3.9: tiered 校验告警并入(cadence 解析早于本声明) */
	for (const w of promptLangWarns) warnings.push(w); /* v4.4.0: prompt_lang 非法告警并入(同 cadWarns 早收晚并) */
	if (j.aggInjection && typeof j.aggInjection === "string" && ![AGG_INJ_DEFAULT_NAME, AGG_INJ_BLANK_NAME, AGG_INJ_FORREFSBLANK_NAME].includes(j.aggInjection) && !aggInjections[j.aggInjection]) warnings.push("agg 注入「" + j.aggInjection + "」未自建, 运行时回落 agg_default");
	/* §四 v3.9 配置侧禁令(提示级; 2026-11-04 补落地): 自建注入/纪律段不得重新引入计数·成败·框架词——
	 * 机制段自身零插值(编译期常量), 但用户可自建文本把被删掉的信息源补回来(=等效旁路)。
	 * 本处只提示不阻断(用户显式决策优先), 但让代价可见。 */
	const chkInjBan = (txt, where) => {
		if (typeof txt !== "string" || !txt.trim()) return;
		if (/\d+\s*\/\s*\d+/.test(txt)) warnings.push(where + " 含比值计数(如 x/y)——会向模型暴露规模/成败波动, 建议改零数量词表述");
		/* 数量词: 带数字的显式计数 + 裸词强复数词(多路/多数/各路/多份)。
		 * ⚠ 裸词一并拦: 旧纪律段原文「多数一致的方向高权重」正是 N=1 时自相矛盾的那类措辞,
		 *   而它在数值形态(「3 路」)下不出现 ⇒ 只查数字形态会漏掉这类最常见的实际写法。 */
		else if (/\d+\s*路|路\s*\d+|\d+\s*份/.test(txt)) warnings.push(where + " 含路数/份数计数——会向模型暴露规模, 建议改零数量词表述");
		else if (/多路|各路|多数|多份/.test(txt)) warnings.push(where + " 含强复数量词(多路/各路/多数/多份)——路数为 1 时该措辞自相矛盾, 建议改零数量词表述");
		if (/(成功|失败|超时|剔除|掉线)\s*\d|\d+\s*(个|路|条)?\s*(成功|失败)/.test(txt)) warnings.push(where + " 含成败计数——会向模型暴露失败状态, 建议改零数量词表述");
		/* 框架词: 与 B18 组的 banRe 同口径(含 mirror/主会话——旧路注入原文五词全在内)。 */
		if (/\bmoa\b/i.test(txt) || /参考模型|行动模型|参考意见|guidance|mirror|主会话/i.test(txt)) warnings.push(where + " 含框架词(MoA/参考模型/行动模型/guidance/mirror/主会话)——会向模型暴露本机制存在并可能泄漏到用户面, 建议改中性表述");
	};
	for (const [k, v] of Object.entries(injections)) chkInjBan(v, "注入模块「" + k + "」");
	for (const [k, v] of Object.entries(aggInjections)) chkInjBan(v, "agg 注入模块「" + k + "」");
	/* §二十八 v4.3.7: inputModalities 合法性(只认 text / text+image 且必须含 text——纯 image 非法,
	 * 文本是底线能力; 定义于 recipes 循环前防 TDZ——§十八 register 崩溃事故同款教训) */
	const normMods = (v, where) => {
		if (!Array.isArray(v)) { warnings.push(where + " inputModalities 应为数组([\"text\"]|[\"text\",\"image\"]), 已忽略"); return null; }
		const s = [...new Set(v.filter((x) => x === "text" || x === "image"))];
		if (!s.includes("text") || s.length !== v.length) { warnings.push(where + " inputModalities 非法(只认 text/text+image 且必须含 text), 已忽略: " + JSON.stringify(v)); return null; }
		return s;
	};
	/* 【归档 2026-12-10】终审拍(finalReview)机制已彻底移除。
	 * 实测依据: 全量 43375 轮 trace 中 reviewOk 仅 7(0.45%); 12-08 起终稿路全部 600s 超时 abort
	 * (无限续写撞看门狗, 用户拿到的始终是未经终审的 v1 ⇒ 机制实质空转且不可控)。
	 * 配置键若再出现(旧备份恢复/他机配置迁移): **忽略 + 告警, 不拒绝启动**——
	 * 与 loadConfig 全链 fail-soft 同款口径(非法值只 warn; 拒绝启动会让带旧配置的机器整个插件不可用)。
	 * 回滚指引见 docs/ARCHIVE-final-review-20261210.md。 */
	const warnFinalReviewArchived = (v, where) => {
		if (v && typeof v === "object") warnings.push(where + " finalReview 已归档移除(2026-12-10), 该配置被忽略(机制实测成功率 0.45%, 详见 docs/ARCHIVE-final-review-20261210.md)");
	};
	const recipes = {};
	if (j.recipes && typeof j.recipes === "object") {
		for (const [k, v] of Object.entries(j.recipes)) {
			if (v && typeof v === "object" && Array.isArray(v.refs) && typeof v.aggregator === "string") {
				recipes[k] = { refs: v.refs.filter(okRef), aggregator: v.aggregator };
				if (v.mode === "F" || v.mode === "R") recipes[k].mode = v.mode; // 模式绑定(如 "all-flash-F"/"旗舰R")
				if (v.cadence !== undefined) recipes[k].cadence = v.cadence;
				if (Number.isFinite(v.settle_ms)) recipes[k].settle_ms = Math.max(0, Math.floor(v.settle_ms));
				if (v.reference_max_tokens !== undefined) recipes[k].reference_max_tokens = v.reference_max_tokens;
				if (typeof v.aggInjection === "string" && v.aggInjection) recipes[k].aggInjection = v.aggInjection; /* §十七 v20: 配方级 agg 注入 */
				warnFinalReviewArchived(v.finalReview, "配方「" + k + "」");
				if (v.inputModalities !== undefined) { const mm = normMods(v.inputModalities, "配方「" + k + "」"); if (mm) recipes[k].inputModalities = mm; } /* §二十八: 配方级广告终裁 */
				if (v.debug !== undefined) recipes[k].debug = !!v.debug;
				/* relay 独立模式(2026-12-11): 配方带 relay 对象即进入执行模型轮换流程。
				 * 【2026-12-11 22:xx chain 形态】relay.chain = 有序段数组, 每段 {model, turns, effort?};
				 *   每段可来自**不同 provider** ⇒ 多提供商组合。旧写法 flagship/flash(+各自拍长)自动展开成 2 段。
				 *   chain 与旧字段同时存在 ⇒ chain 优先(新形态胜), 旧字段被忽略。 */
				if (v.relay && typeof v.relay === "object") {
					let rnorm = relayChainNormalize(v.relay, "配方「" + k + "」");
					let subDegraded = null;
					/* 【应修-6·2026-12-14】relay.subagent 写错不该导致**整条 relay 被丢弃** —— 那会静默退回
					 * refs/agg 全扇出(每步 N+1 次请求, 成本意外放大)而面板仍显示 relay 已启用。
					 * ⇒ 去掉 subagent 再归一化: chain 合法就保留 relay, 档位降级 inherit + 明确 warning。 */
					if (!rnorm.ok && v.relay.subagent !== undefined) {
						const rcNoSub = Object.assign({}, v.relay); delete rcNoSub.subagent;
						const rnorm2 = relayChainNormalize(rcNoSub, "配方「" + k + "」");
						if (rnorm2.ok) { subDegraded = rnorm.why; rnorm = rnorm2; }
						else rnorm = rnorm2; /* chain 本身也有问题 ⇒ 用去 subagent 后的错误 */
					}
					if (rnorm.ok) {
						recipes[k].relay = rnorm.cfg;
						if (subDegraded) warnings.push("配方「" + k + "」" + subDegraded + " ⇒ relay.subagent 已降级为 inherit(chain 保留并生效)");
					} else warnings.push("配方「" + k + "」relay " + rnorm.why + ", 已忽略(按普通模式运行)");
				}
				/* v4.4.0 配方级节拍参数表(用户实锤 2026-11-04: 「两个配方的 steering 拍, 改一个另一个也变」——
				 * 原全局唯一 cadence_tiered 被所有 tiered 配方共享, 「无kimi」类变体无法表达定调差异)。
				 * 语义=整体替换(不做字段级 merge, 防半覆盖歧义): 配方表存在即完全优先于全局;
				 * 存归一态(kind 形态, 与 cfg.tieredParams 同构), 消费侧(recipeTieredParams)直接用不再二次归一
				 * (normalizeTiered 非 idempotent: initial→kind 单向, 二次归一会把 patrol 首拍洗成 steering)。 */
				if (v.cadence_tiered !== undefined) {
					if (v.cadence_tiered && typeof v.cadence_tiered === "object") {
						const rtw = [];
						const rtn = normalizeTiered(v.cadence_tiered, rtw);
						for (const w of rtw) warnings.push("配方「" + k + "」" + w);
						recipes[k].cadence_tiered = rtn;
					} else warnings.push("配方「" + k + "」cadence_tiered 非法(应为对象), 已忽略");
				}
			}
		}
	}
	warnFinalReviewArchived(j.finalReview, "顶层");
	const chkRefInj = (r) => { if (r && typeof r === "object" && typeof r.injection === "string" && r.injection && r.injection !== "__default__" && r.injection !== "__blank__" && !injections[r.injection]) warnings.push("ref 注入「" + r.injection + "」未自建, 运行时回落默认"); };
	const chkRefInc = (r) => { if (r && typeof r === "object" && r.includeReasoning !== undefined && typeof r.includeReasoning !== "boolean") warnings.push("ref includeReasoning 应为布尔(true=思考原文进 guidance, 默认关), 已忽略"); }; /* §十九 v22-B */
	for (const r of (Array.isArray(j.refs) ? j.refs : [])) { chkRefInj(r); chkRefInc(r); }
	for (const v of Object.values(recipes)) for (const r of (Array.isArray(v.refs) ? v.refs : [])) { chkRefInj(r); chkRefInc(r); }
	/* §十八 fix: recipes 检查移至声明后(原位置 TDZ 引用致 register 崩溃, 插件 404) */
	let recipe = null;
	if (typeof j.recipe === "string" && j.recipe) {
		recipe = recipes[j.recipe] ? j.recipe : null;
		if (!recipe) console.log("[moa-native] recipe=" + j.recipe + " 未注册(现有配方: " + Object.keys(recipes).join("/") + "), 按 refs/aggregator 直配执行");
	}
	/* M4.2 层4: 模型开关(disabled_models——UI 可见性过滤+引用告警, 不阻断运行) */
	const disabledModels = (Array.isArray(j.disabled_models) && j.disabled_models.filter((s) => typeof s === "string" && s)) || [];
	/* §二十一 eval dataset 白名单配置化(本机路径不进代码, 发布形态零硬编码):
	 * 此处纯过滤(不引用模块函数, 保提取式单测可注入); resolve 规范化+~/.dsh 兜底在端点热读处 */
	const evalDatasetRoots = Array.isArray(j.evalDatasetRoots)
		? j.evalDatasetRoots.filter((r) => { if (typeof r === "string" && r.trim()) return true; warnings.push("evalDatasetRoots 条目应为非空字符串, 已忽略"); return false; })
		: [];
	/* §二十五 v25: refs 有条件重试(fail-loud 边界内——分类驱动, 耗尽如实标失败, 不换模型不降档) */
	const retry = { enabled: true, maxBlind: 2, backoffMs: [500, 1500] };
	if (j.retry && typeof j.retry === "object") {
		if (j.retry.enabled !== undefined) { if (typeof j.retry.enabled === "boolean") retry.enabled = j.retry.enabled; else warnings.push("retry.enabled 应为布尔, 已忽略"); }
		if (j.retry.maxBlind !== undefined) { if (Number.isFinite(j.retry.maxBlind)) retry.maxBlind = Math.max(0, Math.min(5, Math.floor(j.retry.maxBlind))); else warnings.push("retry.maxBlind 应为 0-5 数值, 已忽略"); }
		if (j.retry.backoffMs !== undefined) { if (Array.isArray(j.retry.backoffMs)) retry.backoffMs = j.retry.backoffMs.filter((x) => Number.isFinite(x) && x >= 0).slice(0, 5); else warnings.push("retry.backoffMs 应为非负数值数组, 已忽略"); }
	} else if (j.retry !== undefined) warnings.push("retry 应为对象 {enabled, maxBlind, backoffMs}, 已忽略");
	/* §二十六 v27(2026-10-28 用户决策): subagent 门控——MoA 默认只给主会话, 子会话直转 aggregator。
	 * 'passthrough'(默认)=子会话零扇出零注入, 直接用 agg 真实路由(只付一次 agg 成本);
	 * {every_n:N}=子会话每第 N 次被拦截请求放一次完整 MoA(第 1 次必扇; 用户建议区间 5-8);
	 * 'full'=旧行为(子会话与主会话同权全扇)。斜杠显式触发在子会话同样走门控(显式放开=配 every_n:1)。 */
	let subagentPolicy = { mode: "passthrough" };
	if (j.subagent_policy === "passthrough" || j.subagent_policy === "full" || j.subagent_policy === "replica") subagentPolicy = { mode: j.subagent_policy };
	else if (j.subagent_policy && typeof j.subagent_policy === "object" && Number.isFinite(j.subagent_policy.every_n)) subagentPolicy = { mode: "every_n", n: Math.min(50, Math.max(1, Math.floor(j.subagent_policy.every_n))) };
	else if (j.subagent_policy && typeof j.subagent_policy === "object" && (j.subagent_policy.mode === "beat") && (j.subagent_policy.lane === "patrol" || j.subagent_policy.lane === "steering") && Number.isFinite(j.subagent_policy.every)) subagentPolicy = { mode: "beat", lane: j.subagent_policy.lane, every: Math.min(50, Math.max(1, Math.floor(j.subagent_policy.every))) }; /* §3.1 v3.9 单拍单 lane 周期门控 */
	else if (j.subagent_policy !== undefined) warnings.push("subagent_policy 应为 'passthrough'|'full'|'replica'|{every_n:N}|{mode:'beat',lane,every}, 已忽略(按 passthrough)");
	/* §二十九 v4.3.8: model_modalities 影子层移除(用户裁定"多此一举"成立)——单一事实源=DSH 设置页
	 * 模型条目的 inputModalities 编辑器(ModelInputTypes 组件); 目录错在源头修, 派生 30s 内自动跟随 */
	if (j.model_modalities !== undefined) warnings.push("model_modalities 已移除(v4.3.8): 模型视觉声明请在 DSH 设置页·模型条目·输入类型处修正(单一事实源, 派生自动跟随)");
	const toolUpdateOverride = (() => { const o = {}; const r = j.toolUpdateOverride; if (r === undefined) return o; if (r && typeof r === "object" && !Array.isArray(r)) { for (const [k, v] of Object.entries(r)) { if (v !== "addition-only" && v !== "in-history" && v !== "off") { warnings.push("toolUpdateOverride「" + k + "」非法值(只认 addition-only|in-history|off), 已忽略"); continue; } if (!/^[^/]+\/[^/]+$/.test(k)) { warnings.push("toolUpdateOverride 键应为 provider/model: " + k + ", 已忽略"); continue; } o[k] = v; } } else warnings.push("toolUpdateOverride 应为对象 {provider/model: 值}, 已忽略"); return o; })(); const inputModalities = j.inputModalities !== undefined ? normMods(j.inputModalities, "顶层") : null; /* 顶层广告终裁(default/直配); §三十 toolUpdateOverride 内联解析(不引外部函数: 提取式套件只切 loadConfig 也能独立跑) */
	const cfg = {
		mode,
		recipe,
		recipes,
		/* 【P0-1·2026-12-14】cfg 是白名单字面量 —— 不显式列 relayPreflight ⇒ 恒 undefined ⇒
		 * relayPreflight:false 逃生阀在**运行时完全无效**(补丁检查永远强制), 与面板/文档承诺矛盾。 */
		relayPreflight: !(j && j.relayPreflight === false),
		disabledModels,
		evalDatasetRoots,
		retry,
		aggregator: typeof j.aggregator === "string" && j.aggregator ? j.aggregator : "zai-coding-cn/glm-5.3-Flash@max",
		/* 2026-10-24 14:00 用户定稿默认阵容: 四路 flash ref(任一路故障不影响其余——fail-loud 并行),
		 * 全部最高思考档(ds=max / qwen=xhigh 最高档 / glm=max / m3.1=max); agg=glm-5.3-Flash@max */
		refs: Array.isArray(j.refs) ? j.refs.filter(okRef) : [ /* [2026-12-16 二轮修 P2-12] 显式 refs:[]=显式零阵容(直走 aggregator); 只有键缺失才用默认四路 */
			"qwen-token-plan-openai/qwen3.8-flash@xhigh",
			"minimax-cn-direct/MiniMax-M3.1-Flash@max",
			"zai-coding-cn/glm-5.3-Flash@max",
			"deepseek-official/deepseek-flash@max",
		],
		/* §十一 v15: 用户自建注入文本模块(名→文本; 内置 __default__/__blank__ 运行时合成不落盘) */
		injections,
		aggInjection,
		aggInjections,
		warnings,
		reference_max_tokens: Number.isFinite(j.reference_max_tokens) ? j.reference_max_tokens : undefined,
		/* v4.4.0: refs 超时闸可配(全局缺省=常量; 逐槽覆盖走 ref_overrides[label].deadline_ms/idle_ms) */
		ref_deadline_ms: Number.isFinite(j.ref_deadline_ms) ? Math.max(30000, Math.min(3600000, Math.floor(j.ref_deadline_ms))) : REF_DEADLINE_MS,
		ref_idle_ms: Number.isFinite(j.ref_idle_ms) ? Math.max(30000, Math.min(3600000, Math.floor(j.ref_idle_ms))) : CHUNK_IDLE_MS,
		ref_overrides: (j.ref_overrides && typeof j.ref_overrides === "object") ? j.ref_overrides : {},
		/* v4.5.1: R 侧裁剪预算可配(全局覆盖常量缺省; 仅 R 模式消费, F 全量镜像不受辖)
		 * v4.5.2: ref_input_char_budget 语义升级=显式配置时作为 per-model 动态预算的**封顶**(min(动态,配置)); 缺省不封=纯动态(refFleetCharBudget)。_explicit=内部标志(非面板键)。 */
		ref_tool_result_budget: Number.isFinite(j.ref_tool_result_budget) ? Math.max(500, Math.floor(j.ref_tool_result_budget)) : REF_TOOL_RESULT_BUDGET,
		ref_input_char_budget: Number.isFinite(j.ref_input_char_budget) ? Math.max(4000, Math.floor(j.ref_input_char_budget)) : REF_INPUT_CHAR_BUDGET,
		ref_input_char_budget_explicit: Number.isFinite(j.ref_input_char_budget),
		settle_ms: Number.isFinite(j.settle_ms) ? Math.max(0, Math.floor(j.settle_ms)) : 2000, // 中断后 settle 窗口(Hermes _REFERENCE_INTERRUPT_SETTLE_S 同款语义)
		cadence,
		tiered: tieredOn ? tieredParams : null, /* §二 v3.9: 激活态节拍参数(顶层 cadence==="tiered" 点亮; null=非节拍档) */
		promptLang, /* v4.4.0: F 侧内置提示词语言(zh 缺省) */
		tieredParams, /* v4.4.0 验证期修复: 节拍参数表(cadence_tiered 在盘即解析, 与激活位解耦; 配方级 cadence="tiered" 激活消费) */
		guidanceAnchor: j.guidance_anchor !== false, /* v4.5.0: guidance 定点插入(钉在拍点)——缓存友好化核心特性, 对【全部 cadence 档】生效(user_turn/per_iteration/every_n/tiered; 注入点在 fresh/else 分支之外, 与拍位无关)。缺省开; 仅显式 guidance_anchor:false 才回尾随(改造前行为, 会让 guidance 每步重付)。实测收益见 docs/GUIDANCE-ANCHOR-DESIGN.md §九 */
		routeTrack: (j.route_track === "selection" || j.route_track === "rewrite") ? j.route_track : "auto", /* 路由轨道逃生舱: auto(缺省)=纯能力检测(实测六版全对); selection=强制 rc.1 轨(宿主无 select 时回落 auto); rewrite=强制 rc.3 轨(⚠ 有硬断言的宿主上会崩 turn, 仅排查用)。见 useSelectionTrack() */
		subagentPolicy, /* §二十六 v27 */
		guard: !(j.guard && typeof j.guard === "object" && j.guard.enabled === false), /* §五 序1 退化守卫总开关(缺省开; enabled:false=全链路旁路, 账本仍记 warn 类) */
		inputModalities, /* §二十八 v4.3.7: 视觉模态顶层广告终裁(喂伪模型派生); §二十九: modelModalities 影子层已移除 */
		debug: !!j.debug, toolUpdateOverride, /* §三十: toolUpdate 能力覆盖(缺省 auto=读真实路由声明) */
		/* M4.4 运行轨迹(内存 ring; 面板"运行轨迹"卡片数据源; false=全链路不记) */
		trace: j.trace === false ? false : true,
	};
	_relayPfEnforced = !(j && j.relayPreflight === false); /* D5: 顶层 relayPreflight:false ⇒ 不强制补丁检查 */

	return cfg;
}
/* ══════════════ relay 独立新模式(2026-12-11): 执行模型按节拍轮换 + 完整 raw reasoning 跨模型平移 ══════════════
 * 与现有 R/F/tiered 完全独立: 选中带 relay 字段的配方即进入, 不扇出 refs, 只按节拍在双 agg(旗舰/flash)间轮换。
 * reasoning 平移: 把历史 assistant 消息的 thinking 块**完整**转成 text 块(非摘要/交接包)——
 *   绕过 pi-ai transform-messages.js:91-103 的跨模型 thinking 丢弃(只丢 thinking 不丢 text),
 *   并避开签名兼容问题(实测 thinking 原样重放偶发挂起, 3 次中 1 次上游 600s 无响应, 根因未确证; text 平移稳定且 flash 确实读到, 语言探针证实)。
 *   实测依据: _research/multi-model-relay/relay-mechanism-test-20261211.md。 */
const RELAY_FLAGSHIP_TURNS_DEFAULT = 3; /* relay 缺省旗舰拍长(初版占位值, 待长链路验证后审视) */
const RELAY_FLASH_TURNS_DEFAULT = 7; /* relay 缺省 flash 拍长(初版占位值, 同上) */
const RELAY_CHAIN_MAX_SEGS = 12; /* chain 段数上限(超出 fail-loud: banner/面板一行放不下更多段) */
const RELAY_CHAIN_MAX_SEG_TURNS = 64; /* 单段拍长上限(防手滑写 turns:100000) */
const RELAY_CHAIN_MAX_TOTAL_TURNS = 256; /* 周期总拍长上限(同上) */
/* 【relay 子代理档位·2026-12-14】relay 的 subagent 语义**独立于并发模式的 subagent_policy**——
 * 后者五档(passthrough/full/replica/beat/every_n)管的是 refs 扇出, relay 不扇出 ⇒ 语义无对应关系,
 * 故 relay 配方下 subagent_policy 不生效, 由本白名单三档决定。
 *   inherit  = 子代理沿袭整条链, 独立从 seg1 起步轮换(默认, 向后兼容)
 *   segment  = 子代理固定用 chain 第 N 段(1-based)的模型+effort, 不轮换
 *   cheapest = 子代理固定用 chain 里 effort 最低的段(同 effort 取靠后段; 配方惯例末段最便宜)
 * 【为什么需要】实测(trace-20261214, 14 子代理会话 570 拍): 拍数分布 1/4/4/5/8/22/23/25/42/55/79/80/102/120
 *   ⇒ 36%(5/14) 的子代理 ≤8 拍, 在 inherit 档下 M4 占比 62-100%(全部或大部分落在旗舰段, 重复支付旗舰定调成本,
 *   而旗舰段占单步成本 83.9%); 64% ≥22 拍的子代理则完整走完链, inherit 对它们最优。
 *   ⇒ 轻任务需要"不必先过旗舰"的档位; 长任务仍应 inherit。默认 inherit 保证零行为变化。 */
/* 【relay 子代理档位·2026-12-14】cheapest 已下线(用户裁定: 自动档位没必要, 改为可自选配方)。
 * 仍保留在解析白名单里只为向后兼容存量配置 —— 它现在等同 segment 的最低价扫描, 但 UI 不再提供。 */
const RELAY_SUBAGENT_MODES = ["inherit", "segment", "cheapest", "recipe"];
/* effort 成本序(cheapest 档判据): 未知/空串视为最低档(与"未声明 effort=按模型默认"一致) */
const RELAY_EFFORT_RANK = { "": 0, low: 1, medium: 2, high: 3, xhigh: 4, max: 5 };
const RELAY_TURNS_MAP_MAX = 512; /* relayTurns 会话计步表上限(插入序淘汰, 与 subagentGateCounts/turnGuardExcl 同档) */
const RELAY_RESET_ON_USER_TURN = true; /* 新真实 user 消息 ⇒ 计步归零(该轮第一步走旗舰)。2026-12-11 用户裁定:
	原「单调累加不重置」会让新提问随机落在 flash 拍上; 改为每轮从旗舰起拍。拍长语义不变(轮内仍 3/7 循环),
	末尾不强制回旗舰——模型何时收尾由它自主决定, 插件无法预判最后一步(用户已确认)。 */
const relayTurns = new Map(); /* sessionId -> {turnKey, s, turnSeq} */
/* 【R-6 联动探测·2026-12-12】跨模型 ec 沿袭需要**两侧同时成立**:
 *   relay 侧(relayFlattenReasoning)保留原生 reasoning 块
 *   + pi-ai 侧 transform-messages 不丢弃跨模型 thinking（由 scripts/apply-pi-ai-relay-patch.mjs 打补丁,
 *     文件内含 [dsh-relay-patch] 标记, 见 docs/RELAY-REVISION-LOG.md R-6）。
 * 只做 relay 侧而不打 pi-ai 补丁 ⇒ 保留的 thinking 被 pi-ai 直接 `return []` ⇒ 推理全丢,
 * **比 flatten 更差** ⇒ 故此处自动探测标记, 探测不到就保持 flatten（fail-safe, 绝不比原来差）。
 * 探测结果缓存一次（进程内 pi-ai 不会热变）。 */
let _piAiPatchState = null;
function piAiPatchState() {
	if (_piAiPatchState !== null) return _piAiPatchState;
	const cands = [];
	try {
		const bin = process.argv[1];
		if (typeof bin === "string" && bin) {
			cands.push(resolve(dirname(bin), "..", "node_modules", "@earendil-works", "pi-ai", "dist", "api", "transform-messages.js"));
		}
	} catch (e) { /* 定位失败按未打补丁处理 */ }
	try {
		cands.push(join(homedir(), "AppData", "Roaming", "npm", "node_modules", "@deepseek-ai", "dsh", "node_modules", "@earendil-works", "pi-ai", "dist", "api", "transform-messages.js"));
	} catch (e) { /* 同上 */ }
	_piAiPatchState = { ec: false, kimi: false };
	for (const p of cands) {
		try {
			const src = readFileSync(p, "utf8");
			if (src.includes("[dsh-relay-patch]")) _piAiPatchState.ec = true;
			if (src.includes("[dsh-kimi-reasoning-replay]")) _piAiPatchState.kimi = true;
			if (_piAiPatchState.ec && _piAiPatchState.kimi) break;
		} catch (e) { /* 该候选不存在, 继续 */ }
	}
	return _piAiPatchState;
}
function piAiEcPatchPresent() { return piAiPatchState().ec; }
function piAiKimiReplayPatchPresent() { return piAiPatchState().kimi; }
/* 【relay 启用闸门·2026-12-14】fail-closed 前置检查。
 *
 * 背景: relay 的跨模型 reasoning 沿袭**依赖 DSH 侧改动**(pi-ai 的 transform-messages.js 补丁)。
 * 插件一次性安装上线后, 终端用户的机器上该补丁默认**不存在**, 此时若开启 relay:
 *   - 保留的 thinking 块会被 pi-ai 直接 `return []` ⇒ 推理全丢, **比不开 relay 更差**;
 *   - 用户看到的现象是"relay 跑了但模型间思维链断了", 极难归因。
 * ⇒ 故用户裁定: 必须机械化检查通过才放行, 未完成修订就不开启, 让用户先按指南修订。
 *
 * 与既有 fail-safe 的区别: piAiEcPatchPresent() 原本只用于**降级**(探测不到就 flatten, 绝不比原来差);
 * 本闸门在其之上加**拒绝**语义 —— 探测不到 ⇒ 不进入 relay 分支, 并给出可执行的修订指引。
 *
 * **不做结果缓存**: 各配方的 chain/recipe 校验结果不同, 单一全局缓存会让"配方 A 通过"掩盖"配方 B 的问题;
 * 底层 pi-ai 探测本身已是进程级缓存, 归一化是纯计算 ⇒ 每次重算的开销可忽略。
 * 配置键 `relayPreflight: false` 可关闭(仅供已在本地确认过前置条件的进阶用户/自动化测试)。 */
function relayPreflight(cfg, rc, isSubagent) {
	const checks = [];
	/* ① pi-ai 跨模型 ec 补丁(唯一的 DSH 侧改动, DSH 升级会覆盖 ⇒ 即失效) */
	const patchOk = piAiEcPatchPresent();
	checks.push({
		id: "pi-ai-patch", ok: patchOk, name: "pi-ai 跨模型 ec 补丁",
		detail: patchOk ? "已应用" : "未应用(DSH 升级会覆盖 pi-ai 包 ⇒ 补丁失效, 需重放)",
		fix: "node <插件目录>/scripts/apply-pi-ai-relay-patch.mjs --apply 后重启 dsh web; 详见 docs/RELAY-MAINTENANCE.md",
	});
	/* ② chain 结构(段数/拍长上限/模型非空) —— 复用既有归一化校验 */
	const nrm = relayChainNormalize(rc);
	checks.push({ id: "chain", ok: nrm.ok, name: "relay chain 配置", detail: nrm.ok ? (nrm.cfg.chain.length + " 段") : nrm.why, fix: "按 docs/parameters.md 校正 chain 段数/拍长/模型" });
	/* ③ recipe 档目标配方必须存在且自身是有效 relay(否则子代理会静默回落, 与面板所见不符)。
	 * ★只对子代理会话生效★: relay.subagent 是子代理专属配置, 主会话不受它影响 ⇒ 主会话不该因
	 * 子代理配置错误被整体拒绝(违反"主会话永不受 subagent 档位影响"的既有不变量)。 */
	if (isSubagent && nrm.ok && nrm.cfg.subagent && nrm.cfg.subagent.mode === "recipe") {
		const rn = nrm.cfg.subagent.recipe;
		const tgt = (cfg && cfg.recipes && cfg.recipes[rn]) || null;
		const okR = !!(tgt && tgt.relay && typeof tgt.relay === "object" && Array.isArray(tgt.relay.chain) && tgt.relay.chain.length);
		checks.push({ id: "sub-recipe", ok: okR, name: "relay.subagent.recipe 目标配方", detail: okR ? ("「" + rn + "」" + tgt.relay.chain.length + " 段") : ("「" + rn + "」不存在或未配 relay chain"), fix: "把 relay.subagent.recipe 改成已配置 relay chain 的配方名, 或删掉该键(回落 inherit)" });
	}
	const requirePatch = !(cfg && cfg.relayPreflight === false);
	const fails = checks.filter((c) => !c.ok && (c.id !== "pi-ai-patch" || requirePatch));
	const result = {
		ok: fails.length === 0,
		checks, fails,
		why: fails.map((f) => f.name + ": " + f.detail).join("; "),
		fix: fails.map((f) => f.fix).filter(Boolean).join(" | "),
		skipped: !requirePatch && !patchOk,
	};
	return result;
}
/* 单个 replay 块是否携带服务端加密推理(ec)。
 * 判据: thinkingSignature 是 JSON 且其中 encrypted_content 非空
 * (= pi-ai 存的 Responses reasoning item 原文, 见 openai-responses.js 的 response.output_item.done:
 *   slot.block.thinkingSignature = JSON.stringify(item))。 */
function blockHasEc(block) {
	if (!block || typeof block !== "object") return false;
	const sig = block.thinkingSignature;
	if (typeof sig !== "string" || !sig) return false;
	try {
		const p = JSON.parse(sig);
		return !!(p && p.type === "reasoning" && p.encrypted_content);
	} catch (e) { return false; }
}
/* Kimi Responses 没有 encrypted_content；只有 pi-ai 的 Kimi 定向补丁也在位时才保留可读摘要，
 * 否则继续 flatten，避免 relay 保留后又被 pi-ai 丢弃。 */
function blockHasKimiReadableReasoning(block) {
	if (!block || typeof block !== "object") return false;
	try {
		const p = JSON.parse(block.thinkingSignature);
		if (!p || p.type !== "reasoning") return false;
		return [p.summary, p.content].some((parts) => Array.isArray(parts)
			&& parts.some((part) => part && typeof part.text === "string" && part.text.trim()));
	} catch (e) { return false; }
}
function blockHasNativeReplay(block, provider, api) {
	if (blockHasEc(block)) return true;
	return provider === "kimi-coding" && api === "openai-responses"
		&& piAiKimiReplayPatchPresent() && blockHasKimiReadableReasoning(block);
}
function relayFlattenReasoning(messages, target) {
	/* 【为什么分同模型/跨模型】(2026-12-12 用户裁定: 只在换模型时 flatten)
	 * 同模型续步若也 flatten, 会把原生 reasoning 块主动降级成 text ⇒ 绕过 pi-ai 的签名保真重放
	 * (replayedAssistant: thinkingSignature 原样带回, 即厂商要求的"原样回传") ⇒ 签名保真在 relay
	 * 全程失效, 且每步都把全部历史推理以 text 形态注入上下文(生产实测 60 块/步)。
	 * 跨模型步必须 flatten: pi-ai transform-messages.js 对跨模型 thinking 直接 `return []`(丢弃),
	 * 不 flatten 就等于推理全丢。
	 * 【fail-safe】无法确认某条消息的产出模型(source 缺失 / 无 replayState / 字段不全)⇒ 一律 flatten
	 * (等同旧行为, 绝不比原来更差)。
	 * 【★去标签】跨模型 flatten 出来的文本**不带任何标签**(2026-12-12 泄漏根因修复):
	 *   模型会模仿注入历史里的标签, 并用闭合标签把正文写进 thinking 通道(见下方注释)。
	 * @param target 本步目标 {provider, model}; 缺省 ⇒ 全部 flatten(旧行为) */
	if (!Array.isArray(messages)) return { msgs: messages, kept: 0, flattened: 0 };
	const tp = target && typeof target.provider === "string" ? target.provider : "";
	const tm = target && typeof target.model === "string" ? target.model : "";
	const canKeep = !!(tp && tm);
	let kept = 0, flattened = 0;
	let keptBlocks = 0; /* 观测口径: 原生保留的 reasoning 块数(跨模型块级保留也计入, 供 debug 日志如实显示) */
	const msgs = messages.map((msg) => {
		if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) return msg;
		let keepNative = false;
		/* 【R-7 块级 ec 沿袭·2026-12-12】跨模型消息不能整条取舍: 同一条消息里可能混着带 ec 与不带 ec
		 * 的 reasoning 块(协议切换前后的历史混在一个会话里), 整条保留会让无 ec 的块被 pi-ai 丢弃
		 * (而非转 text), 整条 flatten 又会让带 ec 的块白白降级。
		 * ⇒ 逐块决定: 同模型 ⇒ 整条保留(原行为); 跨模型 ⇒ 带 ec 的块保留原生, 其余照常 flatten。
		 * replayState.blocks 与 msg.content 是 1:1 对应(DSH readReplayState 有 block count 校验),
		 * 索引缺失时该块按"不带 ec"处理(fail-safe)。 */
		let blockReplayFlags = null;
		const src = msg.source && typeof msg.source === "object" ? msg.source : null;
		const rs = src && src.replayState && typeof src.replayState === "object" ? src.replayState : null;
		const rr = rs && rs.response && typeof rs.response === "object" ? rs.response : null;
		/* [R-8 真路由标注·2026-12-13] 保留原生推理的消息须把 source.provider/model 改写为真路由
		 * (replayState.response), 否则伪 moa-native provider 的 adapter≠目标 ⇒ dsh-llm forAdapter
		 * 剥 replayState ⇒ pi-ai foreignAssistant 丢 thinking/ec(R-6/R-7 生产未生效根因)。 */
		const relabel = (m) => (rr && rr.provider === tp ? { ...m, source: { ...src, provider: rr.provider, model: rr.model } } : m);
		if (canKeep) {
			/* 三个条件缺一不可: ①有 replayState(DSH 才会走 replayedAssistant 签名重放)
			 * ②provider 与本步目标一致 ③model 与本步目标一致(pi-ai isSameModel 还比 api,
			 * 同 provider+同 model ⇒ 同 route ⇒ 同 api)。api 字段缺失视为不可信 ⇒ 不保留。 */
			if (rr && rr.provider === tp && typeof rr.api === "string" && rr.api) {
				if (rr.model === tm) keepNative = true;
				/* 同 provider、仅 model 不同、且 pi-ai 侧补丁在位 ⇒ 保留受支持的原生 reasoning。
				 * MiniMax 走 encrypted_content；Kimi 另有专用标记且只放行非空 summary/content。
				 * GLM/Qwen 等不满足条件的块仍 flatten，不向其它厂商扩大信任面。
				 * 未打 pi-ai 补丁时 piAiEcPatchPresent() 为 false ⇒ 全部照常 flatten(fail-safe)。 */
				else if (piAiEcPatchPresent() && Array.isArray(rs.blocks)) {
					blockReplayFlags = rs.blocks.map((rb) => blockHasNativeReplay(rb, tp, rr.api));
				}
			}
		}
		if (keepNative) { kept += 1; keptBlocks += msg.content.filter((b) => b && b.type === "reasoning").length; return relabel(msg); }
		let changed = false;
		const nc = [];
		msg.content.forEach((b, idx) => {
			/* 该块具有本路由受支持的原生回放载体 ⇒ 保留，不 flatten。 */
			if (blockReplayFlags && blockReplayFlags[idx] && b && b.type === "reasoning") {
				keptBlocks += 1;
				nc.push(b);
				return;
			}
			if (b && b.type === "reasoning" && typeof b.text === "string" && b.text.trim()) {
				changed = true; flattened += 1;
				/* 【★去标签·2026-12-12】原先用 <reasoning>...</reasoning> 包裹, 实测是泄漏根因:
				 * 事故会话内 relay 启用前 376 个 reasoning 块中 8 个含 </reasoning>(2.1%),
				 * relay 启用后 228 个中 60 个(26.3%) ⇒ 模型在模仿我们注入的标签, 并用闭合标签
				 * 把正文"写进"thinking 通道(真实泄漏轮的结构 = 只有 reasoning 块 + 零 text 块 +
				 * thinking 尾部 </reason, 且 agg.chars=0)。
				 * pi-ai 官方在同一场景明确规避: openai-completions.js 的 requiresThinkingAsText 分支
				 * 注释原文 "Convert thinking blocks to plain text (no tags to avoid model mimicking them)"。
				 * ⇒ 这里改成与 pi-ai 同款的**无标签纯文本**, 只用换行分隔。
				 * (保留分隔意图但不用尖括号: 括号类标签同样会被模仿, 纯换行最安全。) */
				nc.push({ type: "text", text: "\n" + b.text + "\n" });
			} else nc.push(b);
		});
		if (changed) return { ...msg, content: nc };
		/* 内容未变(跨模型块全保留无 flatten): 改写真路由保 replayState; 无回放标记则原样 */
		return blockReplayFlags ? relabel(msg) : msg;
	});
	return { msgs, kept, flattened, keptBlocks };
}
/* 【★历史 reasoning 字段诊断·2026-12-12】pi-ai 的 openai-completions 有三个 reasoning 字段:
 * ["reasoning_content","reasoning","reasoning_text"]。Kimi 只认前两个, **reasoning_text 被静默丢弃**
 * (实测 prompt_tokens +0)。机制: 字段名由上一轮实际收到的字段决定, 记在 thinkingSignature 里,
 * 此后每轮原样回放 —— 一旦某个上游曾用 reasoning_text, **该会话的推理会逐轮静默蒸发**,
 * 且跨模型切换必丢推理。pi-ai 全仓无任何重映射/告警(1.7.0~1.10.0 五版一致)。
 * ⇒ 本函数在 relay 出口做只读诊断: 命中即 warn + 落 guardLedger, **不改行为**。
 * 同时报告历史里残留的 </reasoning> 标签数(去标签修复前的产物), 便于评估迁移效果。 */
function relayTagEscapeProbe(messages, a, pick, cfg, sid) {
	try {
		if (!Array.isArray(messages)) return;
		let rtCount = 0, tagCount = 0, rtSample = "";
		for (const m of messages) {
			if (!m || m.role !== "assistant") continue;
			const src = m.source && typeof m.source === "object" ? m.source : null;
			const rs = src && src.replayState && typeof src.replayState === "object" ? src.replayState : null;
			const blocks = (rs && Array.isArray(rs.blocks)) ? rs.blocks : [];
			for (const b of blocks) {
				if (!b || b.type !== "reasoning") continue;
				const sig = typeof b.thinkingSignature === "string" ? b.thinkingSignature : "";
				if (sig === "reasoning_text") { rtCount += 1; if (!rtSample) rtSample = sig; }
			}
			if (Array.isArray(m.content)) {
				for (const b of m.content) {
					if (b && b.type === "reasoning" && typeof b.text === "string" && /<\/reason\b|<reasoning\b/i.test(b.text)) tagCount += 1;
				}
			}
		}
		if (rtCount) {
			log(cfg, "warn", "relay reasoning_text 诊断: 第 " + pick.step + " 步 " + a.model + " 历史含 " + rtCount + " 块 reasoning_text 字段推理 ⇒ 该上游推理通道不被目标 provider 接受, 跨模型必丢推理", sid);
			guardLedger({ target: "relay", model: a.provider + "/" + a.model, phase: "relay", event: "reasoning-text-field", marked: true, source: "relay-rtext-probe", metrics: { reasoningTextBlocks: rtCount, step: pick.step }, sample: rtSample });
		}
		if (tagCount && cfg.debug) {
			log(cfg, "info", "relay 历史残留标签: " + tagCount + " 块 reasoning 含 </reasoning> 类标签(去标签修复前的历史产物, 不再新增)", sid);
		}
	} catch (e) { log(cfg, "error", "relay 标签探针失败(fail-open): " + errText(e), sid); }
}
/* 轮界判定: 「最后一条真实 user 消息」的内容 hash + 它在会话内的真 user 序号。
 * 【为什么不能只用序号】压缩会裁掉历史真 user ⇒ 重算序号回退(如 3→1) ⇒ 只看序号会误判成新轮,
 *   把节拍重置(2026-12-11 单元实测: 压缩后 turnSeq 0→1、step 归零)。
 * 【判据】hash 变化(用户发了新内容) 或 序号增长(同内容再发一次) ⇒ 才是新轮;
 *   序号回退(压缩) ⇒ 同一轮, 不重置。存量 seq 取 max(单调), 防压缩后再来一条同内容新问被漏判。 */
function relayTurnBoundary(messages) {
	if (!Array.isArray(messages)) return null;
	/* 严格判据: 只认 source.kind === "user" 的消息为真 user。
	 * 【为什么不用 lastRealUserIndex】它把「无 source 字段」也算真 user(kk === undefined 分支),
	 *   而 DSH 注入的 user 角色快照/tool 结果有的不带 source ⇒ 每步都被判成新轮。
	 *   2026-12-11 生产实测: 单轮内 12 次调用全部「第 0 步·轮=N」, flash 一次没跑。 */
	let idx = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (!m || m.role !== "user") continue;
		const k = m.source && typeof m.source === "object" ? m.source.kind : undefined;
		if (k === "user") { idx = i; break; }
	}
	if (idx < 0) return null; /* 找不到显式真 user ⇒ 不判轮界(退化为单调计步, 优于每步误判) */
	let userSeq = 0;
	for (let k = 0; k <= idx; k++) {
		const m = messages[k];
		if (!m || m.role !== "user") continue;
		const kk = m.source && typeof m.source === "object" ? m.source.kind : undefined;
		if (kk === "user") userSeq++;
	}
	return { seq: userSeq, hash: hashStr(flattenText(messages[idx].content)) };
}
/* 轮界判定只认显式 source.kind==="user"(注入快照 source.kind≠"user" 或无 source 均不构成轮界)。 */
/* ═══ relay chain 归一化(2026-12-11 22:xx chain 形态) ═══
 * 新形态 relay.chain = [{model, turns, effort?}]: 段按数组顺序循环, **每段可来自不同 provider**(多提供商组合)。
 * 旧形态 {flagship, flash, flagshipTurns, flashTurns} 自动展开为等价 2 段(零改动兼容); 两者并存 ⇒ chain 优先。
 * 超限 fail-loud(ok:false + why), **不静默钳制**——静默钳制会让用户以为配的是 A 实际跑的是 B。 */
function relayChainNormalize(rc, label) {
	if (!rc || typeof rc !== "object") return { ok: false, why: "需为对象" };
	let segs = [];
	if (Array.isArray(rc.chain)) {
		if (!rc.chain.length) return { ok: false, why: "chain 不能为空数组" };
		for (let i = 0; i < rc.chain.length; i++) {
			const s = rc.chain[i];
			const model = (s && typeof s === "object" && typeof s.model === "string") ? s.model.trim() : "";
			if (!model) return { ok: false, why: "chain 第 " + (i + 1) + " 段缺 model(需 provider/model[@effort] 串)" };
			let turns = (s && typeof s === "object") ? Math.floor(Number(s.turns)) : 1;
			if (!Number.isFinite(turns) || turns < 1) turns = 1; /* 非法拍长夹取到 1(沿用旧行为) */
			if (turns > RELAY_CHAIN_MAX_SEG_TURNS) turns = RELAY_CHAIN_MAX_SEG_TURNS;
			const effort = (s && typeof s === "object" && typeof s.effort === "string" && s.effort.trim()) ? s.effort.trim() : "";
			segs.push(effort ? { model, turns, effort } : { model, turns });
		}
	} else if (typeof rc.flagship === "string" && rc.flagship && typeof rc.flash === "string" && rc.flash) {
		segs = [
			{ model: rc.flagship, turns: Math.max(1, Math.floor(rc.flagshipTurns) || RELAY_FLAGSHIP_TURNS_DEFAULT) },
			{ model: rc.flash, turns: Math.max(1, Math.floor(rc.flashTurns) || RELAY_FLASH_TURNS_DEFAULT) },
		];
	} else return { ok: false, why: "需给出 chain 段数组, 或旧写法 flagship+flash 两个模型串" };
	if (segs.length > RELAY_CHAIN_MAX_SEGS) return { ok: false, why: "chain 段数 " + segs.length + " 超上限 " + RELAY_CHAIN_MAX_SEGS };
	let total = 0;
	for (const s of segs) total += s.turns;
	if (total > RELAY_CHAIN_MAX_TOTAL_TURNS) return { ok: false, why: "chain 拍长总和 " + total + " 超上限 " + RELAY_CHAIN_MAX_TOTAL_TURNS };
	/* 【relay 子代理档位解析·2026-12-14】支持两种写法:
	 *   "subagent": "segment:2"                     ← 简写
	 *   "subagent": { "mode": "segment", "segment": 2, "effort": "max" }
	 *   "subagent": { "mode": "recipe", "recipe": "relay-Qwen轮换" }   ← 子代理改走另一个 relay 配方
	 * 缺省/非法以外的任何未知 mode ⇒ fail-loud(配置写错不该静默退回 inherit)。 */
	let sub = { mode: "inherit", effort: "" };
	if (typeof rc.subagent === "string" && rc.subagent.trim()) {
		const raw = rc.subagent.trim();
		const m = /^segment:(\d+)$/.exec(raw);
		const mr = /^recipe:(.+)$/.exec(raw); /* P0-2: 支持 "recipe:<配方名>" 简写(与 CHANGELOG/README 写法一致) */
		if (m) sub = { mode: "segment", segment: Number(m[1]), effort: "" };
		else if (mr) sub = { mode: "recipe", recipe: mr[1].trim(), effort: "" };
		else sub = { mode: raw, effort: "" };
	} else if (rc.subagent && typeof rc.subagent === "object") {
		sub = {
			mode: String(rc.subagent.mode || "inherit"),
			segment: rc.subagent.segment,
			recipe: (typeof rc.subagent.recipe === "string" && rc.subagent.recipe.trim()) ? rc.subagent.recipe.trim() : "",
			effort: (typeof rc.subagent.effort === "string" && rc.subagent.effort.trim()) ? rc.subagent.effort.trim() : "",
		};
	}
	if (!RELAY_SUBAGENT_MODES.includes(sub.mode)) return { ok: false, why: "relay.subagent.mode 仅支持 " + RELAY_SUBAGENT_MODES.join("/") + "(收到 " + JSON.stringify(sub.mode) + ")" };
	if (sub.mode === "segment") {
		const n = Math.floor(Number(sub.segment));
		if (!Number.isFinite(n) || n < 1 || n > segs.length) return { ok: false, why: "relay.subagent.segment 需为 1.." + segs.length + " 的整数(1-based, 收到 " + JSON.stringify(sub.segment) + ")" };
		sub.segment = n;
	}
	if (sub.mode === "recipe" && !sub.recipe) return { ok: false, why: "relay.subagent.mode=recipe 时必须给 relay.subagent.recipe(配方名)" };
	return { ok: true, cfg: { chain: segs, passReasoning: rc.passReasoning !== false, subagent: sub } };
}
/* 【relay 子代理定位·2026-12-14】返回以下三种之一:
 *   null                                     = 走本配方正常轮换(inherit)
 *   { kind:"segment", segIndex, effort }     = 固定本配方的第 N 段
 *   { kind:"recipe", recipe }                = 子代理改走另一个 relay 配方的整条链(仍按自身计步轮换)
 * 只对子代理生效(调用侧用 sessionOriginOf 判定); 主会话永不受影响。 */
function relaySubagentPin(rc) {
	const nrm = relayChainNormalize(rc);
	if (!nrm.ok) return null;
	const cfg = nrm.cfg;
	const sub = cfg.subagent;
	if (!sub || sub.mode === "inherit") return null;
	if (sub.mode === "recipe") return { kind: "recipe", recipe: sub.recipe, effort: sub.effort || "" };
	const chain = cfg.chain;
	if (sub.mode === "segment") return { kind: "segment", segIndex: sub.segment - 1, effort: sub.effort || "" };
	/* cheapest(向后兼容保留, UI 已下线): effort 最低优先; 同 effort 取靠后的段 */
	let best = chain.length - 1;
	for (let i = chain.length - 1; i >= 0; i--) {
		const ri = RELAY_EFFORT_RANK[chain[i].effort || ""] ?? 0;
		const rb = RELAY_EFFORT_RANK[chain[best].effort || ""] ?? 0;
		if (ri < rb) best = i;
	}
	return { kind: "segment", segIndex: best, effort: sub.effort || "" };
}
/* 段定位: 按段拍长的**累计边界**切分(不是取模段号), 段内顺序 = chain 数组顺序。
 * 返回 {model, effort, segIndex, segCount, phase, step, turnSeq}; phase 旧值 flagship/flash 已废弃 ⇒ 统一 "seg<N>"。 */
function relayPickAgg(rc, sessionId, messages, pin) {
	const nrm = relayChainNormalize(rc);
	const chain = nrm.ok ? nrm.cfg.chain : [];
	/* 【子代理固定段·2026-12-14】pin 存在 ⇒ 直接定位该段: 不推进计步、不做轮换、不消耗 turnSeq。 */
	if (pin && Number.isFinite(pin.segIndex) && pin.segIndex >= 0 && pin.segIndex < chain.length) {
		const s = chain[pin.segIndex];
		return { model: s.model, effort: pin.effort || s.effort || "", segIndex: pin.segIndex, segCount: chain.length, phase: "seg" + (pin.segIndex + 1), step: 0, turnSeq: 0, pinned: true, reset: false };
	}
	let period = 0;
	for (const s of chain) period += s.turns;
	const k = sessionId || "-";
	const b = (RELAY_RESET_ON_USER_TURN && Array.isArray(messages)) ? relayTurnBoundary(messages) : null;
	let e = relayTurns.get(k);
	let fresh = false; /* 【节拍可观测·2026-12-14】本拍是否「从 chain 首段起拍」(会话首拍 或 轮界归零) ⇒ true。
	 * 只读观测字段: 供 trace/dock 解释「为什么这一拍是/不是旗舰」——轮内第 3 拍起切到 flash 段是配方节拍,
	 * 不是轮界切换(2026-12-14 用户实锤: dock 只显模型名时被误读为「userturn 没走旗舰」)。pinned 恒 false。 */
	if (!e) {
		if (relayTurns.size > RELAY_TURNS_MAP_MAX) relayTurns.delete(relayTurns.keys().next().value); /* 插入序淘汰防膨胀 */
		e = { hash: b ? b.hash : "", seq: b ? b.seq : 0, s: 0, turnSeq: 0 };
		relayTurns.set(k, e);
		fresh = true;
	} else if (b && (b.hash !== e.hash || b.seq > e.seq)) {
		e.hash = b.hash; e.s = 0; e.turnSeq++; /* 新轮: 计数归零, 该轮第一步走 chain 首段 */
		/* 【★必须同步 seq·2026-12-12 生产回归修复】原先只更新 hash 漏了 seq ⇒ e.seq 永远停在初始 0,
		 * 而 b.seq 是真 user 累计数(单调不减, 如 93) ⇒ `b.seq > e.seq` 恒成立 ⇒ **每一步都被判成新轮**
		 * ⇒ e.s 每步归零 ⇒ 永远「第 0 步」⇒ 永远停在 seg1(旗舰), Flash 一次跑不到。
		 * 生产实证: 2026-12-12 21:04 起 8 连调全部 seg1, 轮=23→29 单调递增(每步都进本分支)。
		 * 19:52 那批正常是因为 messages 里找不到 kind="user" 的消息(relayTurnBoundary 返回 null)
		 * 绕过了本分支, 所以这个 bug 一直潜伏。 */
		e.seq = b.seq;
		fresh = true;
	}
	const n = e.s;
	e.s += 1;
	if (!chain.length) return { model: "", effort: "", segIndex: -1, segCount: 0, phase: "none", step: n, turnSeq: e.turnSeq, reset: fresh };
	const off = n % period;
	let acc = 0, si = 0;
	for (let i = 0; i < chain.length; i++) { acc += chain[i].turns; if (off < acc) { si = i; break; } }
	const seg = chain[si];
	return { model: seg.model, effort: seg.effort || "", segIndex: si, segCount: chain.length, phase: "seg" + (si + 1), step: n, turnSeq: e.turnSeq, reset: fresh };
}
// 铁律4: 阵容禁递归校验——任何槽解析出 PSEUDO 即硬拒
function checkedResolve(entry, slots, what) {
	const r = resolveEntry(entry, slots);
	if (!r) return { err: what + " 解析失败: " + entry + "(槽位未注册或格式坏)" };
	if (r.provider === PSEUDO) return { err: what + " 递归违规: " + entry + " 解析为伪路由 " + PSEUDO + "(#53580 铁律4)" };
	return { ok: r };
}
// M4.2 层4: refs 阵容的 disabled_models 告警(在 runRefs 解析处调用)
function warnDisabledRefs(resolved, disabled, cfg, sid) {
	if (!Array.isArray(disabled) || !disabled.length) return;
	for (const r of resolved) if (disabled.includes(r.provider + "/" + r.model)) log(cfg, "error", "ref " + r.label + " 引用了已禁用模型 " + r.provider + "/" + r.model + "(disabled_models)——fail-loud 继续执行", sid);
}

// ── refs 裁剪器(Hermes _reference_messages 精确移植, 设计文档 §3.1) ──
function truncateToolResult(text, budget = REF_TOOL_RESULT_BUDGET) {
	if (!text || text.length <= budget) return text;
	const half = budget >> 1;
	const omitted = text.length - 2 * half;
	return text.slice(0, half) + "\n[... " + omitted + " chars omitted ...]\n" + text.slice(-half);
}
function renderToolCalls(tcs) {
	if (!Array.isArray(tcs)) return "";
	const lines = [];
	for (const tc of tcs) {
		const fn = (tc && typeof tc === "object" && tc.function) ? tc.function : tc;
		const nm = (fn && typeof fn.name === "string" && fn.name) || (tc && tc.name) || "tool";
		let args = (fn && fn.arguments !== undefined) ? fn.arguments : (tc && tc.arguments);
		if (args == null) args = "";
		if (typeof args !== "string") { try { args = JSON.stringify(args); } catch { args = String(args); } }
		lines.push(args ? "[called tool: " + nm + "(" + args + ")]" : "[called tool: " + nm + "]");
	}
	return lines.join("\n");
}
function referenceMessages(messages, budgets) {
	/* v4.5.1: budgets={tool, input} 可选(缺省常量; cfg.ref_tool_result_budget/ref_input_char_budget 透传)——R 侧裁剪窗口放宽后仍可按槽位窗口收紧 */
	const toolBudget = (budgets && Number.isFinite(budgets.tool)) ? budgets.tool : REF_TOOL_RESULT_BUDGET;
	const inputBudget = (budgets && Number.isFinite(budgets.input)) ? budgets.input : REF_INPUT_CHAR_BUDGET;
	const rendered = [];
	let lastUserText = null;
	for (const msg of (messages || [])) {
		if (!msg || typeof msg !== "object") continue;
		const role = msg.role;
		const text = flattenText(msg.content);
		if (role === "system") continue; // system prompt 丢弃(refs 防污染)
		else if (role === "user") {
			if (!text.trim()) {
				if (Array.isArray(msg.content) && msg.content.length) rendered.push({ role: "user", content: "[user sent non-text content (e.g. an image attachment)]" });
				continue; // 真空 user 丢弃(strict provider 400)
			}
			lastUserText = text;
			rendered.push({ role: "user", content: text });
		} else if (role === "assistant") {
			const parts = [];
			if (text.trim()) parts.push(text.trim());
			const calls = renderToolCalls(msg.toolCalls ?? msg.tool_calls);
			if (calls) parts.push(calls);
			if (parts.length) rendered.push({ role: "assistant", content: parts.join("\n") });
		} else if (role === "tool") {
			const block = "[tool result: " + truncateToolResult(text, toolBudget) + "]";
			const prev = rendered[rendered.length - 1];
			if (prev && prev.role === "assistant") prev.content += "\n" + block;
			else rendered.push({ role: "assistant", content: block });
		} // 其他角色忽略
	}
	if (rendered.length && rendered[rendered.length - 1].role === "assistant") rendered.push({ role: "user", content: ADVISORY_INSTRUCTION });
	if (!rendered.length && lastUserText !== null) return [{ role: "user", content: lastUserText }];
	/* [铁律3 输入侧] 字符预算裁剪: 超预算时保留尾部(最新上下文)丢头部最旧消息, 首条补省略注记。
	 * 生产实测 350 条消息未裁剪直发即超窗口风险(UNKNOWN 瞬败疑似根因之一)+成本浪费。 */
	const total = rendered.reduce((n, m) => n + m.content.length, 0);
	if (total > inputBudget) {
		const kept = [];
		let acc = 0;
		for (let i = rendered.length - 1; i >= 0; i--) {
			const len = rendered[i].content.length;
			if (acc + len > inputBudget && kept.length) break;
			kept.unshift(rendered[i]);
			acc += len;
		}
		if (kept.length && kept[0].role === "assistant") kept.shift(); // 裁剪点不得以 assistant 开头(strict provider)
		if (kept.length) kept.unshift({ role: "user", content: "[... earlier " + (rendered.length - kept.length) + " messages omitted for brevity ...]" });
		return kept.length ? kept : rendered.slice(-2);
	}
	return rendered;
}

// ── v4.5.2: per-model 动态预算(R 总预算适配各 ref 自身窗口; Hermes _trim_messages_for_reference 语义的字符口径移植) ──
function refCharBudgetOf(windowTokens) {
	/* 单窗口 token→字符预算: (窗口×(1−REF_TRIM_SAFETY_FRACTION)−REF_OUTPUT_RESERVE_TOKENS)×REF_CHAR_PER_TOKEN(保守折算);
	 * 非法/极小窗口→null(由调用方按缺失处理, 不产出危险预算)。地板=4×工具结果预算(至少容几条工具结果, 防极小窗裁到只剩壳)。 */
	if (!Number.isFinite(windowTokens) || windowTokens <= 0) return null;
	const tok = Math.floor(windowTokens * (1 - REF_TRIM_SAFETY_FRACTION)) - REF_OUTPUT_RESERVE_TOKENS;
	if (tok <= 0) return null;
	return Math.max(REF_TOOL_RESULT_BUDGET * 4, Math.floor(tok * REF_CHAR_PER_TOKEN));
}
function refFleetCharBudget(refEntries, slots, explicitCap, winOf) {
	/* 全队取最小(min-of-fleet): R 共享一份裁剪视图的架构下, 最小窗路吃得下 ⇒ 全队吃得下(不超任何一路窗口)。
	 * winOf(provider, model)→窗口 token(生产注入 registryContextWindow; 测试可注入桩)。
	 * 窗口缺失的路**不跳过**——按 REF_INPUT_CHAR_BUDGET(≈128k 窗基准, 主流窗口下限保守假设)参与取 min:
	 * 跳过会让缺失路被大窗路的预算暴露到超窗(混合阵容 flash 缺窗口是常态); 保守参与=永不劣于固定预算时代。
	 * 返回 {budget, fromWindow, resolved, missing, missingModels}: budget 恒非 null(空阵容→REF_INPUT_CHAR_BUDGET);
	 * missingModels=["provider/model",…] 供调用方一次性 warn(数据补齐指引, fail-visible)。
	 * explicitCap(数字)=用户显式配置的 ref_input_char_budget ⇒ 封顶 min(动态, 配置)(压成本意图, 只降不抬); 未传=纯动态不封。 */
	let min = null, resolved = 0, missing = 0;
	const missingModels = [];
	for (const entry of (refEntries || [])) {
		const key = (entry && typeof entry === "object" && typeof entry.model === "string") ? entry.model : entry; /* refs/lane 对象形态 {model, injection} 取 model; 其余按字符串/槽位名走 resolveEntry */
		const r = resolveEntry(key, slots);
		let b = (r && Number.isFinite(winOf(r.provider, r.model))) ? refCharBudgetOf(winOf(r.provider, r.model)) : null;
		if (b == null) { missing++; if (r) missingModels.push(r.provider + "/" + r.model); b = REF_INPUT_CHAR_BUDGET; }
		else resolved++;
		if (min == null || b < min) min = b;
	}
	let budget = (min != null) ? min : REF_INPUT_CHAR_BUDGET;
	if (Number.isFinite(explicitCap)) budget = Math.min(budget, Math.max(4000, Math.floor(explicitCap)));
	return { budget, fromWindow: min, resolved, missing, missingModels };
}

// ── turn 指纹(v25.2 注入免疫: 锚定「真实 user 输入」)──
// [实证 2026-10-26 本会话] DSH 每步向消息尾部注入 user 角色快照(time-context/runtime-context/
// skill-scout 心跳, 本会话 51 条 user 中 37 条为注入, source.kind≠"user")——旧算法取「最后一条
// user」每步必中注入消息 → 指纹每步漂移 → user_turn/every_n 缓存永不命中(实锤实验: 同轮 4 步
// 旧指纹 4 个全唯一)。修复: 只认 source.kind==="user"(或无 source 的旧形态); 键内改用「真 user
// 会话内序号」替代裸 index(压缩裁剪后 index 回退不撞键)。新真 user=新键=user 轮天然清零。
function lastRealUserIndex(messages) {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (!m || m.role !== "user") continue;
		const k = m.source && typeof m.source === "object" ? m.source.kind : undefined;
		if (k === undefined || k === "user") return i;
		/* 注入消息(kind=time-context/runtime-context/subagent-settled 等)不构成轮界, 继续向前 */
	}
	return -1;
}
function turnFingerprint(messages, sessionId, roster) {
	/* roster(v23): 配方名+refs 阵容+agg 指纹——同消息切换配方/阵容不得复用旧 guidance
	 * (eval 场景 A1/A2 同题双配方曾互相串味; 生产"重发消息+切配方"同款风险) */
	const rkey = roster ? hashStr(String(roster)) : "nr";
	const i = lastRealUserIndex(messages);
	if (i < 0) return { key: (sessionId || "-") + ":" + rkey + ":none" };
	let userSeq = 0;
	for (let k = 0; k <= i; k++) {
		const m = messages[k];
		if (m && m.role === "user") {
			const kk = m.source && typeof m.source === "object" ? m.source.kind : undefined;
			if (kk === undefined || kk === "user") userSeq++;
		}
	}
	return { key: (sessionId || "-") + ":" + rkey + ":u" + userSeq + ":" + hashStr(flattenText(messages[i].content)) };
}

// ── STALE 判定(v25.2 注入感知): 自「真实 user 消息」之后是否出现工具活动(注入 user 不清界)。
//    缓存的 guidance 生成于这些工具结果之前——复用时必须附 STALE note, 防 aggregator 重放已完成的工具调用。──
function hasToolActivity(messages) {
	const anchor = lastRealUserIndex(messages);
	for (let i = messages.length - 1; i > anchor; i--) {
		const m = messages[i];
		if (!m || typeof m !== "object") continue;
		if (m.role === "tool") return true;
		if (m.role === "assistant" && (Array.isArray(m.toolCalls) || Array.isArray(m.tool_calls))) return true;
	}
	return false;
}
/* v25.2 cadence 决策纯函数(verify 直测): 本步应否重扇=every 且缓存有效且非负缓存,
 * 且(n=0 每步 ∨ 复用计数已达 n)。n=5 时序: 步1扇(entryCount=0写入) → 2..6 复用(1..5) → 步7(5>=5)重扇。 */
function fanoutDue(cadence, cached, fresh) {
	return !!(cadence && cadence.kind === "every" && fresh && cached && !cached.negative && (cadence.n === 0 || (cached.entryCount || 0) >= cadence.n));
}

/* ── §一 v3.9 节拍引擎纯函数层(verify-v29 B7 提取契约; 编排不可见——beat 词汇只存在于宿主侧) ──
 * 判定序=短路链(防并列 if 双发): s===1 initial(拍型=t.kind, off=无拍) → s%m===0 steering(压制当位巡检, 一拍一事)
 * → s%n===0 patrol → none(冻结复用); anchor=1 时(仅 m=null 迁移形态)巡检判定改 (s-1)%n===0(复刻旧 1,1+N 落点)。 */
function normalizeTiered(t, warnOut) {
	const o = (t && typeof t === "object") ? t : {};
	const warn = (m) => { if (Array.isArray(warnOut)) warnOut.push("cadence_tiered: " + m); else console.warn("[moa-native] cadence_tiered: " + m); };
	const cl = (v, lo, hi) => { const n = Math.floor(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : null; };
	const kind = o.initial === "patrol" ? "patrol" : o.initial === "off" ? "off" : (o.initial === true || o.initial === undefined || o.initial === "steering") ? "steering" : (warn("initial 非法(steering|patrol|off), 按 steering"), "steering");
	/* n:1=canonical 特例豁免域校验(per_iteration 迁移形态 {initial:patrol,n:1,m:null} 的内部等价键); 缺省 4(§二) */
	const n0 = (o.n === null || o.n === 0) ? null : (o.n === undefined ? 4 : (Number.isFinite(Math.floor(Number(o.n))) && Math.floor(Number(o.n)) === 1) ? 1 : cl(o.n, 2, 21));
	if (o.n !== undefined && o.n !== null && n0 === null) warn("n 非法(2..21|null), 巡检关闭");
	const mRaw = o.m === undefined ? (n0 ? 3 * n0 : null) : (o.m === null ? null : cl(o.m, 6, 64));
	if (o.m !== undefined && o.m !== null && !Number.isFinite(Math.floor(Number(o.m)))) warn("m 非法, 按 3n 缺省");
	const m = (n0 === null) ? null : mRaw; /* n=null 时 m 无锚(纯定调无巡检形态留 Phase-2) */
	if (n0 !== null && m === null && o.m !== undefined && o.m !== null) warn("n 存在时 m 非法将致无定调拍");
	/* v4.4.0 审计修复(L5): 越界钳制显式 warn(禁静默 clamp——设计 §58; 域内/非法值不触发, 仅合法数字越界时) */
	if (o.n !== undefined && o.n !== null && n0 !== null && Number.isFinite(Math.floor(Number(o.n))) && Math.floor(Number(o.n)) !== n0) warn("n=" + o.n + " 越界已钳至 " + n0 + "(域 2..21)");
	if (o.m !== undefined && o.m !== null && m !== null && Number.isFinite(Math.floor(Number(o.m))) && Math.floor(Number(o.m)) !== m) warn("m=" + o.m + " 越界已钳至 " + m + "(域 6..64)");
	const anchor = (o.anchor === 1 && m === null) ? 1 : ((o.anchor !== undefined && o.anchor !== 0 && o.anchor !== 1) ? (warn("anchor 仅 0|1(且=1 须配 m:null)"), 0) : 0);
	const steering = Array.isArray(o.steering) ? o.steering.filter((s) => (typeof s === "string" && s.trim()) || (s && typeof s === "object" && typeof s.model === "string" && s.model)) : []; /* v4.4.0 审计修复(host审计#9): 与 patrol 对齐双形态(字符串|{model})——原对象条目被静默丢弃; patrol 对象形态已走同管线实证安全 */
	if (o.steering !== undefined && !steering.length) warn("steering 阵容为空, 定调拍回落 patrol 阵容");
	const patrol = Array.isArray(o.patrol) ? o.patrol.filter((r) => (typeof r === "string" && r.trim()) || (r && typeof r === "object" && typeof r.model === "string" && r.model)) : null; /* null=沿用 refs(运行时取 effRefs) */
	return { kind, n: n0, m, anchor, steering, patrol: patrol && patrol.length ? patrol : null };
}
function beat(s, t) {
	if (!s || s < 1) return "none";
	if (s === 1) return t.kind === "off" ? "none" : t.kind;
	if (t.m !== null && s % t.m === 0) return "steering";
	if (t.n !== null && (t.anchor === 1 ? (s - 1) % t.n === 0 : s % t.n === 0)) return "patrol";
	return "none";
}
function beatLane(b, t) {
	if (b === "initial") return t.kind === "patrol" ? "patrol" : "steering";
	if (b === "steering") return "steering";
	return "patrol"; /* patrol + none(非拍位复燃兜底, §一 统一复燃规则) */
}
/* v4.4.0 lane 注入继承(2026-11-04 用户裁定「并不是 steering 全部 blank——如果 blank 模式就跟 refs 这个上级
 * 一样 blank; 其他模式同理: steering 与 patrol 都是 refs 的子集, 相关参数设置与 refs 一致」):
 * lane 无显式注入(纯字符串/对象缺 injection 键)=**随 refs**——refs 全体同一注入名则承之(如全 __blank__ ⇒
 * lane 也 blank), 不统一则落默认并 debug 记录(fail-visible; 各 lane 显式配注入即可消除); lane 显式注入
 * (含 __default__/__blank__/自建)不被继承覆盖。纯函数(verify-v29 B21 提取契约; log 由调用环境桩替)。
 * 只作用于 lane 自有阵容(steering/patrol 显式数组); patrol 沿用 refs 本体时 refs 自带注入, 不重解析。 */
function resolveLaneInjections(lanes, refs, cfg) {
	const names = new Set((Array.isArray(refs) ? refs : []).map((r) => (r && typeof r === "object" && typeof r.injection === "string" && r.injection) ? r.injection : INJECTION_DEFAULT_NAME));
	const mode = names.size === 1 ? [...names][0] : INJECTION_DEFAULT_NAME;
	if (names.size > 1 && cfg && cfg.debug) log(cfg, "info", "lane 随 refs: refs 注入不统一(" + [...names].join("/") + ") → 落默认(各 lane 显式配注入可消除)");
	return (Array.isArray(lanes) ? lanes : []).map((r) => {
		if (r && typeof r === "object") {
			if (typeof r.injection === "string" && r.injection) return r; /* 显式注入不被继承覆盖 */
			return { ...r, injection: mode };
		}
		return { model: String(r || ""), injection: mode };
	});
}
/* v4.4.0 审计修复(host审计#3)的兜底臂 v4.4.0 起并入 recipeTieredParams 尾项(normalizeTiered({}, []) 缺省单源);
 * 原 tieredFallbackParams 函数与一次性 warn 标记退役(私属表落地后 E.tiered 统一走 recipeTieredParams)。 */

/* tiered 档步计数器(独立于 fanoutCache——TTL/容量淘汰连带清零会错拍); turnKey=单调化真实 user 标识
 * (禁数组重算序号——compact 压掉历史真 user 会使重算序号回退→误判新 turn 隐式清零) */
const TURN_STEP = new Map(); // sessionId → {turnKey, s}
function turnStepBump(sessionId, turnKey) {
	const k = sessionId || "-";
	const e = TURN_STEP.get(k);
	if (!e || e.turnKey !== turnKey) { if (TURN_STEP.size > 1024) TURN_STEP.delete(TURN_STEP.keys().next().value); TURN_STEP.set(k, { turnKey, s: 1 }); return 1; }
	e.s += 1; return e.s;
}
/* turnKey=「最后真实 user 的会话内序号+内容 hash」(复用 turnFingerprint 的单调化 userSeq 语义);
 * 不含 roster 段——拍位阵容随 beat 合法漂移, 含 roster 会使 turnKey 每拍变→s 恒=1→引擎全失效 */
function turnFingerprintKey(messages, sessionId) {
	const i = lastRealUserIndex(messages);
	if (i < 0) return (sessionId || "-") + ":none";
	let userSeq = 0;
	for (let k = 0; k <= i; k++) {
		const m = messages[k];
		if (m && m.role === "user") {
			const kk = m.source && typeof m.source === "object" ? m.source.kind : undefined;
			if (kk === undefined || kk === "user") userSeq++;
		}
	}
	return (sessionId || "-") + ":u" + userSeq + ":" + hashStr(flattenText(messages[i].content));
}

// ── 旁路进度(moa/host.mjs:1614 同款, 全容错) ──
function makeStageJob(ctx, title) {
	/* v25.1 审计修复: 对齐官方 JobSpec 契约(dsh-jobs: 必需 kind+label+run(handle)→hooks{cancel,done})。
	 * 旧形态 jobs.start({title}) 缺 kind → start 内 spec.kind.length 抛 TypeError 被吞 → 旁路进度条从未显示过。 */
	let handle = null, resolveDone = null;
	const doneP = new Promise((r) => { resolveDone = r; });
	try {
		const jobs = ctx.get("jobs");
		if (jobs && typeof jobs.start === "function") jobs.start({
			kind: "moa-native",
			label: String(title).slice(0, 200),
			run: (h) => { handle = h; return { cancel: () => { /* refs 咨询不可中断, 空实现 */ }, done: doneP }; },
		});
	} catch { /* jobs 不可用 */ }
	return {
		note(line) {
			if (!handle) return;
			try {
				if (typeof handle.updateProgress === "function") handle.updateProgress(line);
				if (typeof handle.append === "function") handle.append("▸ " + line);
			} catch { handle = null; }
		},
		done(ok) {
			try { resolveDone(ok === false ? { status: "failed", detail: "refs 咨询失败" } : { status: "completed" }); } catch { /* noop */ }
		},
	};
}

// ── 单路 ref 直调(moa callModel 精简: idle 看门狗 + thinking 空输出兜底) ──
// M2 settle 窗口: 上游 abort 后不立即杀流, 给 settleMs grace 让临近完成的结果落袋
// (Hermes _REFERENCE_INTERRUPT_SETTLE_S 同款语义——已完成输出不被中断注记替换); grace 满才真 abort。
async function callRef(llm, ref, refMsgs, signal, maxTokens, settleMs, refOpts) {
	const base = {
		provider: ref.provider,
		model: ref.model,
		...(ref.effort ? { reasoningEffort: ref.effort } : {}),
		/* M4: F 模式 refs 与 agg 逐字节同构(零信息差) ⇒ 顶层 system 不落 REF_PERSONA:
		 *     主会话 system 由镜像 messages[0] 的 system-role 消息承载, 经 adapter 合并进 provider system 槽
		 *     (dsh-llm-pi-ai:1294-1307 / dsh-llm-deepseek:1846+1885); 顶层不传 ⇒ 出网 system = 主会话 system 原样。
		 *     R 模式 system 消息已被 :855 主动丢弃(防污染) ⇒ 需 REF_PERSONA 补角色兜底。
		 *     依据: DESIGN-CONSOLE.md:286/448/471「REF_PERSONA 只在 R 路径」+ THEORY-POSITION.md:14/45「零信息差」。
		 *     判别键 refOpts.raw = F 模式标志(:2425 仅 F 置 raw:true; R 模式 refOpts=undefined)。
		 *     已知代价(DESIGN-CONSOLE.md:448 预警): F 无人设后 refs 可能输出虚构执行叙事;
		 *     agg 侧由 MECH_F 承重句「其中没有任何操作被真正执行」兜底(verify-v29 B18.2 锚定)。 */
		...(refOpts && typeof refOpts.system === "string" && refOpts.system)
			? { system: refOpts.system }
			: (refOpts && refOpts.raw) ? {}
			: { system: REF_PERSONA },
		...(refOpts && Array.isArray(refOpts.tools) && refOpts.tools.length ? { tools: refOpts.tools } : {}),
		messages: refMsgs,
		...(maxTokens ? { maxTokens } : {}),
		/* 【第十道根因】refs 也是插件内部发起的**辅助请求** ⇒ 标 purpose。
		 * 【当下是否必要】refs 直调**不带 sessionId** ⇒ timeline 的快照守卫
		 *   (`options.sessionId !== void 0 && options.purpose === void 0`)
		 *   本就排除它 ⇒ 当下是**防御性**标注(防止将来守卫放宽或 usage/日志侧按 sessionId 归集)。
		 * 【代价】purpose 只进 header 准备, 不进 provider 请求体 ⇒ 对模型零影响。 */
		purpose: MOA_INNER_PURPOSE,
		signal,
	};
	let opts = base;
	try { opts = await llm.resolveCallConfig(base); } catch { opts = base; }
	let text = "", reasoning = "", finish = null;
	/* [2026-12-05 批次B·真实 token] refs 直调的 usage chunk 落点。
	 * 【为什么必须在这里取】refs 是插件直调 llm.stream, **不进会话日志** ⇒ provider 吐的
	 * usage 真值(inputTokens/outputTokens/cacheRead/cacheWrite)只在此处可得;
	 * 而 agg 的 usage 已随会话日志被 usage-ledger 记账 ⇒ **agg 侧不要重复取**(会双计)。
	 * 【为什么原实现缺】旧实现只认 text/reasoning/tool-call/finish 四类 chunk, usage 被丢弃
	 * ⇒ trace 的 cost 只能靠 chars/2 粗估, 且只估输出侧 ⇒ trace.json 的 cost 恒为 null
	 * (config 无 prices 键时整段落空)。 */
	let usage = null;
	const idleCtl = new AbortController();
	let graceTimer = null;
	const onUpstream = () => {
		// 上游取消 → settle 窗口后真 abort(窗口内流自然完成则结果保留)
		clearTimeout(graceTimer);
		graceTimer = setTimeout(() => { try { idleCtl.abort(signal && signal.reason ? signal.reason : new Error("上游取消")); } catch { /* noop */ } }, Math.max(0, settleMs | 0));
		if (graceTimer && typeof graceTimer.unref === "function") graceTimer.unref();
	};
	if (signal) { if (signal.aborted) onUpstream(); else signal.addEventListener("abort", onUpstream, { once: true }); }
	let idleTimer = null;
	/* [盲审 P1] 总超时: 与 idle 看门狗并存, 谁先触发谁杀(慢滴流可无限续命 idle, 但过不了 deadline) */
	let deadlineTimer = null;
	/* v4.4.0: 生效超时值=refOpts 透传(全局 cfg.ref_deadline_ms/ref_idle_ms → 逐槽 ref_overrides[label] 覆盖)→ 缺省本常量。
	 * 生效值必须落在 abort 消息文本里(硬编常量会与实际闸值不符=诊断文本撒谎)。 */
	const DL = (refOpts && Number.isFinite(refOpts.deadlineMs)) ? refOpts.deadlineMs : REF_DEADLINE_MS;
	const IL = (refOpts && Number.isFinite(refOpts.idleMs)) ? refOpts.idleMs : CHUNK_IDLE_MS;
	/* v4.4.0: 看门狗 abort 带结构化码(宿主自产, 与传输层码区分)——码优先分类器据此判"本地确定性判死"不重试。 */
	const wdErr = (code, msg) => { const e = new Error(msg); e.code = code; e.watchdog = true; return e; };
	const touch = () => {
		clearTimeout(idleTimer);
		idleTimer = setTimeout(() => { try { idleCtl.abort(wdErr("STREAM_IDLE", "STREAM_IDLE: " + Math.round(IL / 1000) + "s 无 chunk")); } catch { /* noop */ } }, IL);
		if (idleTimer && typeof idleTimer.unref === "function") idleTimer.unref();
	};
	const disarm = () => { clearTimeout(idleTimer); clearTimeout(graceTimer); clearTimeout(deadlineTimer); if (signal) { try { signal.removeEventListener("abort", onUpstream); } catch { /* noop */ } } };
	touch();
	deadlineTimer = setTimeout(() => { try { idleCtl.abort(wdErr("REF_DEADLINE", "REF_DEADLINE: 单路总超时 " + (DL >= 1000 ? Math.round(DL / 1000) + "s" : DL + "ms"))); } catch { /* noop */ } }, DL);
	if (deadlineTimer && typeof deadlineTimer.unref === "function") deadlineTimer.unref();
	/* §五 v3.9 退化守卫(序1; v3.9.4 用户裁定=检出不重发): 双通道合并字符预算步长恒定 */
	let guardNext = GUARD_CHECK_STEP, guardLenWarned = false;
	const guardHit = (phase, g) => {
		const ge = new Error(phase + " 局部自相似(ratio=" + g.ratio.toFixed(2) + ")");
		ge.code = "GUARD_DEGENERATED";
		guardLedger({ target: "ref", model: (ref.provider || "?") + "/" + (ref.model || "?"), sessionId: (refOpts && refOpts.guardSession) || null, beat: (refOpts && refOpts.guardBeat) || null, lane: (refOpts && refOpts.guardLane) || null, phase, event: "abort", metrics: { chars: text.length + reasoning.length, windowRepeatRatio: g.ratio }, sample: phase === "content" ? text : reasoning });
		try { idleCtl.abort(ge); } catch { /* noop */ }
		return ge;
	};
	try {
		const toolCalls = []; /* §十一 v15: tool-call 意图捕获(不禁止——模型偏好纳入处理, 文字化并入 advisory) */
		for await (const chunk of llm.stream({ ...opts, signal: idleCtl.signal })) {
			touch();
			if (chunk.type === "text-delta") text += chunk.text;
			else if (chunk.type === "reasoning-delta") reasoning += chunk.text;
			else if (chunk.type === "tool-call-delta") { /* dsh-llm chunk 协议: index/id/name/argumentsDelta */
				const i = Number.isFinite(chunk.index) ? chunk.index : 0;
				toolCalls[i] = toolCalls[i] || { name: "", args: "" };
				if (chunk.name) toolCalls[i].name = chunk.name;
				if (chunk.argumentsDelta) toolCalls[i].args += chunk.argumentsDelta;
			}
			else if (chunk.type === "finish") finish = chunk.reason;
			/* [2026-12-05 批次B] 真实 token: provider 的 usage chunk(DSH 契约 {type:"usage", usage:TokenUsage}) */
			else if (chunk.type === "usage" && chunk.usage) usage = chunk.usage;
			/* §五 v3.9 退化守卫: 双通道合并字符预算达步长即检(防思考 3.9k+正文 3.9k 合计盲区); 长度仅 warn */
			if (!(refOpts && refOpts.guardOff)) {
				const gTot = text.length + reasoning.length;
				if (gTot >= guardNext) {
					guardNext = gTot + GUARD_CHECK_STEP;
					const gC = detectDegeneration(text, "content");
					if (gC.hit) throw guardHit("content", gC);
					const gT = detectDegeneration(reasoning, "thinking");
					if (gT.hit) throw guardHit("thinking", gT);
					if (reasoning.length > GUARD_LEN_WARN && !guardLenWarned) { guardLenWarned = true; guardLedger({ target: "ref", model: (ref.provider || "?") + "/" + (ref.model || "?"), sessionId: (refOpts && refOpts.guardSession) || null, beat: (refOpts && refOpts.guardBeat) || null, lane: (refOpts && refOpts.guardLane) || null, phase: "thinking", event: "warn", metrics: { chars: reasoning.length }, sample: "" }); }
				}
			}
		}
		/* 参考模型的工具调用无人执行——按用户裁决不禁止, 文字化为模型偏好记录并入 advisory */
		const tcNotes = toolCalls.filter(Boolean);
		if (tcNotes.length) text += "\n\n[预演中的工具调用意图(未执行, 记录为思路差异与偏好): " + tcNotes.map((t) => (t.name || "?") + "(" + String(t.args).slice(0, 300) + ")").join("; ") + "]";
	} catch (e) {
		/* [用户裁决 2026-12-09 13:2x 北京·留痕优先] 流中途抛异常(适配器**抛**而非吞 abort、网络错误等)
		 * ⇒ 本 catch 直接 rethrow 退出函数, **不会**走到下面的看门狗/守卫留痕分支
		 * ⇒ 「抛异常」这条最严重的形态原本恰好没有留痕, 此处补上。
		 * (适配器**吞** abort ⇒ 流干净结束 ⇒ 会落到看门狗分支, 那条已有留痕) */
		dumpRefArtifact(ref, refOpts, { reason: "stream-threw", err: errText(e), text, reasoning, finish, usage });
		throw (idleCtl.signal.aborted && idleCtl.signal.reason instanceof Error) ? idleCtl.signal.reason : e;
	} finally { disarm(); }
	/* v4.4.0: 看门狗判死显式化——abort 后流可能"干净结束"不抛错(适配层吞 abort), 此时会滑进下面的
	 * "空输出(finish=no-finish)"路径, 结构化码丢失 → timeout 判定失效(该路混进普通失败堆, 用户看不见"是闸判死")。
	 * 判据收紧: 只认自家看门狗( wdErr 打的 watchdog 标志 + 两个本地码)——上游取消的 reason 同样可能带 code
	 * (AbortError.ABORT_ERR), 按"有 code 即看门狗"判会把正常取消误标成超时(语义倒退)。
	 * 守卫退化(GUARD_DEGENERATED)单独透传码: 适配层吞 abort 后退化文本曾可 ok:true 入 guidance, 这里顺带补洞。
	 *
	 * 【本分支同时堵住"思考原文冒充 advisory"】(2026-11-03 实测证据链, 见 workspace 笔记):
	 * 旧码 180s 死线 abort 被流吞掉后, 落进下面的 salvage 分支 —— 重模型思考满 16k+ 而正文未落,
	 * `if (!text && reasoning) { text = reasoning; }` 会把**思考原文**顶替成正文, 而该路被记为 ok:true,
	 * 于是思考流水被当作"参考意见"塞进 guidance(实测 17 条, 17.9k–33.5k 字, 跨 5 个模型;
	 * 而正常完成路的正文最大仅 5.7k)。本分支在 salvage **之前**返回(ok:false + 结构化码),
	 * 使这类路不再有机会冒充完成。 */
	if (idleCtl.signal.aborted && idleCtl.signal.reason instanceof Error) {
		const wr = idleCtl.signal.reason;
		if (wr.watchdog === true && (wr.code === "REF_DEADLINE" || wr.code === "STREAM_IDLE")) {
			/* [用户裁决 2026-12-09 13:2x 北京·留痕优先] 看门狗判死 = 内容已被丢弃的最后一刻
			 * ⇒ 此处把**已收到的全部内容**(正文+思考)落盘成文档, 供后续查看。
			 * 落盘内容**不作为终稿采用**(用户裁定) ⇒ 终稿仍走既有回落(v1)。 */
			dumpRefArtifact(ref, refOpts, { reason: wr.code, err: wr.message || String(wr), text, reasoning, finish, usage });
			return { ok: false, code: wr.code, err: wr.message || String(wr), watchdog: true };
		}
		if (wr.code === "GUARD_DEGENERATED") { /* [留痕完备性补洞 2026-12-09 19:5x] 守卫退化经 abort 路径透传结构化码时内容同样被丢弃 ⇒ 与下游「守卫终检判死」(content/thinking 两形态)对称, 此处同样落盘。可达性(源码逐点核, 推断): 现行 guardHit 总是**同步抛出** ⇒ 实际走上方 catch 的 "stream-threw" 留痕 ⇒ 本分支在现行主路径**不可达**; 残余可达性来自「上游 signal.reason 恰为 GUARD_DEGENERATED」(上游取消路径 idleCtl.abort(signal.reason)) ⇒ 补落盘既消除该残余可达即丢内容, 又使「每个非正常返回都有留痕」成为**可机器验证**的不变式(见 scripts/verify-v18-callref-dump-coverage.mjs)。落盘内容**不作为终稿采用**(用户裁定 2026-12-09 13:2x·留痕优先)。※ 本行为**单行内联** ⇒ 后续行号零位移(报告 424 处行级引用 + 17 道闸依赖行号)。 */ dumpRefArtifact(ref, refOpts, { reason: "guard-degeneration(abort)", err: wr.message || String(wr), text, reasoning, finish, usage }); return { ok: false, code: "GUARD_DEGENERATED", err: wr.message || String(wr) }; }
	}
	/* 前置②(§五): 守卫终检先于 salvaged 兜底——适配层 error-finish 形态下退化思考会以 {ok:true} 入 guidance(白杀) */
	if (!(refOpts && refOpts.guardOff)) {
		/* [用户裁决 2026-12-09 13:2x 北京·留痕优先] 守卫判死(复读)也是「没拿到可用产出」⇒ 同样落盘
		 * (原实现只记账本 sample, 内容被丢弃 ⇒ 事后查不到模型到底写了什么)。 */
		const gC = detectDegeneration(text, "content");
		if (gC.hit) { guardLedger({ target: "ref", model: (ref.provider || "?") + "/" + (ref.model || "?"), sessionId: (refOpts && refOpts.guardSession) || null, phase: "content", event: "abort", metrics: { chars: text.length + reasoning.length, windowRepeatRatio: gC.ratio }, sample: text }); dumpRefArtifact(ref, refOpts, { reason: "guard-degeneration(content)", err: "content 终检局部自相似(ratio=" + gC.ratio.toFixed(2) + ")", text, reasoning, finish, usage }); return { ok: false, code: "GUARD_DEGENERATED", err: "content 终检局部自相似(ratio=" + gC.ratio.toFixed(2) + ")" }; }
		const gT = detectDegeneration(reasoning, "thinking");
		if (gT.hit) { guardLedger({ target: "ref", model: (ref.provider || "?") + "/" + (ref.model || "?"), sessionId: (refOpts && refOpts.guardSession) || null, phase: "thinking", event: "abort", metrics: { chars: text.length + reasoning.length, windowRepeatRatio: gT.ratio }, sample: reasoning }); dumpRefArtifact(ref, refOpts, { reason: "guard-degeneration(thinking)", err: "thinking 终检局部自相似(ratio=" + gT.ratio.toFixed(2) + ")", text, reasoning, finish, usage }); return { ok: false, code: "GUARD_DEGENERATED", err: "thinking 终检局部自相似(ratio=" + gT.ratio.toFixed(2) + ")" }; }
	}
	let salvagedReasoning = false;
	if (!text && reasoning) { text = reasoning; salvagedReasoning = true; } /* thinking 模型 max-tokens 耗尽兜底(moa v3.10 同款); 兜底时思考已全文顶替正文, 不再单独透传(§十九 v22-B 防重复)
	 * ⚠️ v4.4.0: 本兜底只应服务"模型正常结束但正文空(思考耗尽)"——绝不能让**被看门狗砍断**的思考顶替正文。
	 * 看门狗 abort 后流被吞 → 落到此处 → 思考原文冒充 advisory 进 guidance(实测 17 条污染)。
	 * 上游 watchdog 判定分支已在本函数更早处返回(ok:false + 结构化码), 故此路径只剩"正常结束"一种来源。 */
	/* [用户裁决 2026-12-09 13:2x 北京·留痕优先] 模型侧截断(正文空、只有思考; 典型=max_tokens 耗尽)
	 * ⇒ 思考全文落盘留痕。**落盘内容不作为终稿/参考意见采用**(用户裁定)。 */
	if (salvagedReasoning) dumpRefArtifact(ref, refOpts, { reason: "model-side-truncation(salvaged)", err: "正文为空, 思考顶替(max_tokens 耗尽形态)", text: "", reasoning, finish, usage });
	/* [生产实测] UNKNOWN 失败诊断: 非 error 的 finish(含正常 completed)且无文本 → 归因输出细节。
	 * finished chunk 携带的 reasoning/kind 形态逐类记录, 不再笼统 UNKNOWN。 */
	if (!text.trim()) {
		const fk = finish ? (finish.kind || "null") : "no-finish";
		const fd = finish && finish.failure ? (finish.failure.code + ":" + finish.failure.message).slice(0, 120) : "";
		const rd = finish && finish.reason ? String(finish.reason).slice(0, 80) : "";
		/* [用户裁决 2026-12-09 13:2x 北京·留痕优先] 确实一个字都没产出 ⇒ 也要有记录
		 * (证明「没输出」是事实, 而不是丢在某个环节)。 */
		dumpRefArtifact(ref, refOpts, { reason: "empty-output", err: "空输出(finish=" + fk + (fd ? " " + fd : "") + (rd ? " reason=" + rd : "") + ")", text: "", reasoning: "", finish, usage });
		return { ok: false, err: "空输出(finish=" + fk + (fd ? " " + fd : "") + (rd ? " reason=" + rd : "") + ")", ...(finish && finish.failure && finish.failure.code ? { code: finish.failure.code } : {}) }; /* v25.1: 结构化码随行(分类器码优先) */
	}
	const failed = finish && finish.kind === "error";
	/* §二十五: err 拼 failure.message(与空输出路径口径一致)——旧形态 finish=code 无 message,
	 * 重试分类器(如 A 类思维传回违约)在有部分文本的 error finish 下无从命中 */
	/* [用户裁决 2026-12-09 13:2x 北京·留痕优先] error finish 但**已有部分正文** ⇒ 这部分内容
	 * 原实现直接丢弃(只回一个 err 码)⇒ 落盘留痕, 供事后查看模型写到哪一步。 */
	if (failed) { dumpRefArtifact(ref, refOpts, { reason: "error-finish-with-partial-text", err: "finish=" + (finish.failure?.code || finish.kind) + (finish.failure && finish.failure.message ? ":" + String(finish.failure.message).slice(0, 120) : ""), text, reasoning, finish, usage }); return { ok: false, code: finish.failure?.code || "", err: "finish=" + (finish.failure?.code || finish.kind) + (finish.failure && finish.failure.message ? ":" + String(finish.failure.message).slice(0, 120) : "") }; } /* v25.1: code 结构化随行 */
	return { ok: true, text: text.trim(), ...(salvagedReasoning ? { salvaged: true } : { reasoning }), ...(usage ? { usage } : {}) }; /* §十九 v22-B: 思考原文随结果带出, 上层按 includeReasoning 决定进 guidance | [2026-12-05 批次B] 真实 usage 随行(供 trace 计费, 无则不落字段) */
	/* v4.4.0: salvaged=true = 本路正文来自"思考耗尽兜底"(思考原文顶替正文), 非模型正常给出的正文。
	 * 该路仍进 guidance(v3.10 同款既有语义, 本次不改其质量行为), 但必须可观测——2026-11-03 实测:
	 * 被看门狗砍断的思考曾以 ok:true 冒充"参考意见"进 guidance, 而 trace 上与正常路完全不可区分(静默污染)。
	 * 现在: 被砍断者走 watchdog 分支 ok:false(不进 guidance); 真正"思考耗尽"的兜底路带 salvaged 标记, 面板可见。 */
}

// ── §二十五 v25 refs 有条件重试(2026-10-26 retry-design-brief + 归因定案) ──
/* 归因: A 类=DeepSeek Anthropic 兼容端点在 thinking 模式(@max)下要求 assistant 历史 thinking 块
 * 原样传回; F 镜像携带主会话 type:"reasoning" 块形态不符 → 400 确定性违约(时好时坏=该轮历史
 * 是否含思考块)。修复=剥离历史 reasoning 块重发, 恢复"thinking 模式+无历史思考"的首轮合法形态。
 * B 类=流乱序/网络/超时类瞬时故障 → 退避盲重试。NON_RETRYABLE=参数/鉴权类, 重试无意义。
 * fail-loud 边界不变: 重试耗尽仍失败=如实标 ✗(err 带 r1fix:/rN: 前缀), 不换模型不降档。 */
const REF_RETRY_FIX_RE = /content\[\]\.thinking[^\n]*must be passed back/i;
const REF_RETRY_NONRE_RE = /UNSUPPORTED_REASONING_EFFORT|INVALID_MODEL_REASONING|UNAUTHORIZED|AUTHENTICATION|HTTP 40[13]|api[_ -]?key|permission/i;
const REF_RETRY_BLIND_RE = /MALFORMED_RESPONSE|INVALID_TOOL_ARGUMENTS|\b(?:SERVER|TRANSPORT|TIMEOUT|STREAM_CLOSED):|HTTP 5\d\d|\btime(?:d)?\s*out\b|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|network|fetch failed|other side closed|premature close|\bterminated\b|STREAM_IDLE|REF_DEADLINE/i; /* v4.4.0: 末尾 STREAM_IDLE|REF_DEADLINE 两项已被上方看门狗前置截胡(恒 none)——保留仅为兼容旧 host 产出的 err 文本, 不再可达 */
/* v4.4.0 用户裁定(2026-11-03「不要让有的模型因为产出太慢而被抛弃」): 本地看门狗判死(REF_DEADLINE/STREAM_IDLE)
 * = 本地定时器主动 abort, 非传输层瞬时故障——重发大概率再撞同一闸; 闸值放宽到 240s/600s 后再盲重试会把
 * 单路墙钟放大到 3×600s=30min(整轮被拖死)。故看门狗类归"不重试", 由 trace/账本 timeout 桶独立标记。
 * 传输层 TIMEOUT(适配层归一码/pi-ai "stream idle timeout")仍属 blind——那是网络瞬时, 重发有意义。 */
const REF_RETRY_WATCHDOG_CODES = new Set(["REF_DEADLINE", "STREAM_IDLE"]);
const REF_RETRY_WATCHDOG_RE = /\bSTREAM_IDLE\b|\bREF_DEADLINE\b/;
/* v25.1 码优先(dsh-llm 契约 "route on code, never parse message"): 适配层把 HTTP/协议错误归一为
 * provider-neutral code(经 finish.failure.code 或 throw 的 e.code 到达)。适配层实测映射:
 * 5xx→SERVER, 429→RATE_LIMIT, 401/403→AUTH, 402/配额→QUOTA, 网络类→TRANSPORT/TIMEOUT(pi-ai),
 * 空完成→EMPTY_RESPONSE。正则只兜无码路径(host 自产 STREAM_IDLE/REF_DEADLINE、文本变体)。 */
const REF_RETRY_BLIND_CODES = new Set(["SERVER", "MALFORMED_RESPONSE", "INVALID_TOOL_ARGUMENTS", "TRANSPORT", "TIMEOUT", "STREAM_CLOSED", "EMPTY_RESPONSE"]); /* alpha.3: pi-ai 非法工具参数从 MALFORMED_RESPONSE 改为此码，默认策略与本层均盲重试 */
const REF_RETRY_NONE_CODES = new Set(["AUTH", "QUOTA", "ACCOUNT_QUOTA", "INVALID_CREDENTIAL", "MISSING_CREDENTIAL", "INVALID_REQUEST", "INVALID_RESPONSE", "UNSUPPORTED_REASONING_EFFORT", "INVALID_MODEL_REASONING", "CONTEXT_WINDOW_EXCEEDED", "UNSUPPORTED_CONTENT", "INVALID_REPLAY_STATE", "NO_ADAPTER", "IMAGE_OFFLOAD_REQUIRED", "GUARD_DEGENERATED"]); /* v3.9.4 用户裁定(2026-11-02): 守卫退化与思考强度无关——码入无重试类, 不重发不降档, 检出即终态剔除 */
function classifyRefErr(err, code) {
	const s = String(err || "");
	const c = String(code || "");
	if (c === "RATE_LIMIT") return "ratelimit"; /* v25.1 用户裁决: 429 独立类, fail-loud 不重试仅显性记录 */
	if (!c && /\bRATE_LIMIT\b|\b429\b|rate[ _-]?limit|too many requests/i.test(s)) return "ratelimit"; /* 无码兜底: 429 文本变体(pi-ai message 形态) */
	if (REF_RETRY_FIX_RE.test(s)) return "fix"; /* 必须先于码表与兜底: A 类本身是 INVALID_REQUEST 子类 */
	if (REF_RETRY_WATCHDOG_CODES.has(c)) return "none"; /* v4.4.0: 本地看门狗判死=不重试(重发必再超时; 放宽后重试墙钟 3×600s) */
	if (REF_RETRY_WATCHDOG_RE.test(s)) return "none"; /* v4.4.0: 无码文本兜底(旧 host 产出的 STREAM_IDLE/REF_DEADLINE 文本) */
	if (REF_RETRY_BLIND_CODES.has(c)) return "blind";
	if (REF_RETRY_NONE_CODES.has(c)) return "none";
	if (REF_RETRY_NONRE_RE.test(s)) return "none";
	if (REF_RETRY_BLIND_RE.test(s)) return "blind";
	if (/^空输出\(finish=(?!error)/.test(s)) return "blind"; /* v25.1: 空输出盲重试(brief §三.1 补实现缺口); finish=error 形态已带码走上方 */
	return "none"; /* 其余(含未分类 INVALID_REQUEST)保守不重试 */
}
function stripReasoningBlocks(messages) {
	/* DSH 消息格式: assistant content 数组内 type:"reasoning" 块=思考原文; 剥之保留其余块(text 等)。
	 * v25.1 两点加固: ①type:"thinking" 一并防御(格式演化保险); ②剥空防雷——纯思考无正文的 assistant
	 * 剥成 content:[] 会被 Anthropic 兼容端点拒收, 整条删除又可能孤儿化其后引用 tool_use 的 tool 结果
	 * (adapter "tool result has no matching call"), 故回填占位 text 块保住轮次交替与 tool 链。 */
	let changed = false;
	const out = (messages || []).map((m) => {
		if (!m || m.role !== "assistant" || !Array.isArray(m.content)) return m;
		const kept = m.content.filter((b) => !(b && typeof b.type === "string" && /^(reasoning|thinking)$/.test(b.type)));
		if (kept.length === m.content.length) return m;
		changed = true;
		return kept.length ? { ...m, content: kept } : { ...m, content: [{ type: "text", text: "(本轮无文本输出)" }] };
	});
	return { messages: out, changed };
}
const refRetrySleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
async function callRefRetry(llm, ref, msgs, signal, maxTokens, settleMs, refOpts, retry) { const sidTag = (refOpts && refOpts.guardSession) ? "[sid=" + String(refOpts.guardSession).replace(/^session-/, "").slice(0, 8) + "] " : "";
	let attempts = 0, retryKind = "none";
	const once = async (m, refOv) => {
		attempts++;
		try {
			const r = await callRef(llm, refOv || ref, m, signal, maxTokens, settleMs, refOpts);
			return r && r.ok ? r : { ok: false, err: (r && r.err) || "unknown", ...(r && r.code ? { code: r.code } : {}) };
		} catch (e) {
			/* v25.1: throw 路径拼回结构化码与 cause(errText 只取 message, 曾丢 LlmError.code/undici cause) */
			const code = e && typeof e.code === "string" && e.code ? e.code : "";
			const cause = e && e.cause && e.cause.message ? " cause:" + String(e.cause.message).slice(0, 120) : "";
			return { ok: false, err: (code ? code + ":" : "") + errText(e) + cause, ...(code ? { code } : {}) };
		}
	};
	let res = await once(msgs);
	if (res.ok || !(retry && retry.enabled)) return { ...res, attempts, retryKind };
	if (signal && signal.aborted) return { ...res, attempts, retryKind }; /* 取消语义优先, 不重试 */
	retryKind = classifyRefErr(res.err, res.code);
	if (retryKind === "ratelimit") {
		/* v25.1 用户裁决: 429/RATE_LIMIT 独立类——不重试不降档(fail-loud), 显性记录点名模型 */
		console.warn("[moa-native] " + sidTag + "RATE_LIMIT(ref) " + ref.label + ": 429 限流, fail-loud 不重试(仅显性记录)");
		return { ...res, err: "429:" + res.err, attempts, retryKind };
	}
	if (retryKind === "fix") {
		/* v25.1 二段(2026-10-26 seq190 生产实弹: 剥块后同错再现——工具轮×thinking 模式下保留/剥除两难):
		 * 段1=剥 reasoning 块(保 thinking 模式, 修纯文本历史场景); 段2=剥块+effort off(关 thinking 校验,
		 * 兜底工具轮硬性要求与无可剥块场景)。effort off=deepseek 合法档位, 关 thinking 后不再校验历史传回。 */
		const st = stripReasoningBlocks(msgs);
		if (st.changed) {
			console.log("[moa-native] " + sidTag + "retry fix(" + ref.label + "): A类思维传回违约 → 段1 剥历史 reasoning 块重发");
			res = await once(st.messages);
			if (res.ok) return { ...res, attempts, retryKind };
		}
		console.log("[moa-native] " + sidTag + "retry fix(" + ref.label + "): 段2 剥块+effort off(关 thinking 校验)重发" + (st.changed ? "(段1 未愈)" : "(无可剥块)"));
		res = await once(st.messages, { ...ref, effort: "off" });
		return res.ok ? { ...res, attempts, retryKind: st.changed ? "fix" : "fix2" } : { ...res, err: (st.changed ? "r2fix:" : "r1fix2:") + res.err, attempts, retryKind: st.changed ? "fix" : "fix2" };
	}
	/* v3.9.4 用户裁定: 守卫退化不重发不降档——GUARD_DEGENERATED 经 NONE_CODES 落 retryKind=none 直接透传(callRefRetry 零分支) */
	if (retryKind === "blind") {
		const maxBlind = (Number.isFinite(retry.maxBlind)) ? Math.max(0, Math.min(5, Math.floor(retry.maxBlind))) : 2;
		for (let i = 0; i < maxBlind; i++) {
			if (signal && signal.aborted) break;
			await refRetrySleep(Array.isArray(retry.backoffMs) && Number.isFinite(retry.backoffMs[i]) ? retry.backoffMs[i] : (500 * (i + 1)));
			res = await once(msgs);
			if (res.ok) return { ...res, attempts, retryKind };
		}
		return { ...res, err: "r" + maxBlind + ":" + res.err, attempts, retryKind };
	}
	return { ...res, attempts, retryKind };
}

// ── refs 并行 + guidance 拼装 ──
// M4 refOpts(F 模式): {system, tools, raw}——raw=refMsgs 已是终形态(原样镜像, 含真实 source), 跳过清洗;
// system/tools=主会话成品组装透传(F 模式 refs 看到与 agg 完全同构的上下文)。
// fail loud(设计性): refs 走 llm.stream 直调不经 agent/request 瀑布 → model-fallback 不辖
// (其只挂 agent/request[-error])——额度不足/失败=该路如实标注, 绝不静默换路替补。
async function runRefs(llm, cfg, refMsgs, signal, job, slots, refOpts, tr) {
	const resolved = [];
	for (const r of cfg.refs) {
		/* §十一 v15: 元素=字符串(默认注入)或 {model, injection} 对象(注入模块名) */
		const isObj = r && typeof r === "object";
		const mid = isObj ? String(r.model || "") : String(r || "");
		const injName = isObj && typeof r.injection === "string" && r.injection ? r.injection : INJECTION_DEFAULT_NAME;
		const c = checkedResolve(mid, slots, "ref");
		if (c.err) { log(cfg, "error", c.err, tr && tr.sessionId); continue; }
		const kind = (isObj && typeof r.kind === "string" && r.kind.trim()) ? r.kind.trim() : null; /* §十八 P1: refs 对象显式标注 */
		const incReason = isObj && r.includeReasoning === true; /* §十九 v22-B: 思考传递开关(per-ref, 默认关, 开=无截断) */
		/* [生产实测 2026-12-09 修复] 对象形态的 effort 必须在此 merge:
		 * resolveEntry 只认**字符串**的 "@effort" 后缀(checkedResolve(mid) 走的就是它)⇒
		 * 对象形态 {model, effort:"max"} 的 effort **从未进入 resolved** ⇒ 该路实际按「无 effort」发出。
		 * 影响面: 终稿路(finalReview.refs=[{model:"...MiniMax-M4", effort:"max"}])自 12-06 起
		 * effort 恒为空(trace refs[].effort="" 与 ledger 12-06 起 effort=max→"" 的切换互证);
		 * 12-08/12-09 三次 600s 超时样本的 effort 全为空。
		 * 修法: 对象形态优先取 r.effort, 缺省回落 resolveEntry 从 "@effort" 后缀解出的 c.ok.effort。
		 * ⚠ 顺序: 对象 effort 优先于后缀(对象是显式声明), 但字符串形态仍由后缀决定(不变)。 */
		const objEffort = (isObj && typeof r.effort === "string" && r.effort.trim()) ? r.effort.trim() : "";
		const eff = objEffort || c.ok.effort || "";
		resolved.push({ ...c.ok, ...(eff ? { effort: eff } : {}), label: mid, injection: injName, kind, includeReasoning: incReason });
	}
	if (!resolved.length) return { ok: 0, results: [{ ok: false, err: "refs 阵容解析后为空" }] };
	warnDisabledRefs(resolved, cfg.disabledModels, cfg, tr && tr.sessionId);
	/* M4.4 轨迹: 各路起跑占位(running 态供面板轮询); v15 记注入模块名 */
	for (const ref of resolved) traceRefStart(tr, ref.label, ref.provider, ref.model, ref.effort, ref.injection);
	/* [生产实测·三次] content 必须是 parts 数组(dsh-llm 内部 content.some 报错=期望
	 * [{type:"text",text}] 形态而非纯字符串); assistant 补安全 source(forAdapter:2271)。 */
	const toParts = (c) => Array.isArray(c) ? c : [{ type: "text", text: c }];
	const cleanMsgs = (refOpts && refOpts.raw) ? refMsgs : refMsgs.map((m) => {
		const base = { role: m.role, content: toParts(m.content) };
		if (m.role === "assistant") base.source = { kind: "model", provider: "moa-native-refs", model: "text" };
		return base;
	});
	const results = await Promise.all(resolved.map(async (ref) => {
		try {
			/* M2 逐槽覆盖(铁律3 per-model trim): ref_overrides[label] 覆盖 effort/max_tokens */
			const ov = (cfg.ref_overrides && cfg.ref_overrides[ref.label] && typeof cfg.ref_overrides[ref.label] === "object") ? cfg.ref_overrides[ref.label] : {};
			const eff = typeof ov.reasoning_effort === "string" ? ov.reasoning_effort : ref.effort;
			/* [生产实测 2026-12-09 修复] refs 直调的输出上限必须有兜底:
			 * 旧形态 = 逐槽覆盖 → 全局 cfg.reference_max_tokens → **undefined**
			 * ⇒ callRef 不传 maxTokens ⇒ 适配器落模型默认(M4=262144)⇒ 模型有 26 万 token 预算可无限续写。
			 * 对照证据: agg 侧恒见 finish=max-tokens/outTok=4096(有上限), 只有 refs 路无上限;
			 * 且三次 600s 超时的 refs 路 outTok=0(未结束)+ outChars 15~16 万 ⇒ 正是无上限的续写。
			 * 优先级不变(逐槽 > 全局 > 缺省), 只是把「无」从「不传」改成「传缺省上限」。 */
			const mt = Number.isFinite(ov.reference_max_tokens) ? ov.reference_max_tokens : (Number.isFinite(cfg.reference_max_tokens) ? cfg.reference_max_tokens : REF_DEFAULT_MAX_TOKENS);
			let mtClamped = mt;
			try {
				const mi = await llm.resolveModelInfo(ref.provider, ref.model);
				const cap = mi && Number.isFinite(mi.defaultMaxTokens) ? Math.floor(mi.defaultMaxTokens) : null;
				mtClamped = clampRefMaxTokens(mtClamped, cap);
			} catch { /* 模型信息查不到 ⇒ 不钳制(沿用原值; 上游若拒, 按既有失败路如实标注) */ }
			/* v4.4.0: 超时闸生效值=逐槽覆盖(ov.deadline_ms/ov.idle_ms) → 全局(cfg.ref_deadline_ms/ref_idle_ms) → 缺省常量。
			 * 逐槽覆盖是重模型慢路的逃生口(定调路可单独放宽, 巡检路保持紧)。 */
			const dlOv = Number.isFinite(ov.deadline_ms) ? Math.max(30000, Math.min(3600000, Math.floor(ov.deadline_ms))) : (Number.isFinite(cfg.ref_deadline_ms) ? cfg.ref_deadline_ms : undefined);
			const ilOv = Number.isFinite(ov.idle_ms) ? Math.max(30000, Math.min(3600000, Math.floor(ov.idle_ms))) : (Number.isFinite(cfg.ref_idle_ms) ? cfg.ref_idle_ms : undefined);
			/* §十一 v15: F 模式(refOpts.raw=纯镜像)每路尾注=各自注入模块文本, 完全替换不叠加;
			 * __blank__=零尾注纯镜像; R 模式 refOpts=undefined → 不加尾注(裁剪视图自带指引, 设计3: R 不动)。
			 * 尾注在各路消息末尾(前缀=共享镜像)——各路 KV 前缀缓存仍可命中 */
			const tail = (refOpts && refOpts.raw) ? injectionText(cfg, ref.injection) : "";
			const msgs = tail ? [...cleanMsgs, { role: "user", content: [{ type: "text", text: tail }] }] : cleanMsgs;
			/* §五 序1: 守卫会话标识透传(trace sessionId 供账本归因)+总开关旁路 */
			const gRefOpts = { ...(refOpts || {}), guardSession: (tr && tr.sessionId) || null, guardBeat: (tr && tr.beat) || null, guardLane: (tr && tr.lane) || null, ...(cfg.guard === false ? { guardOff: true } : {}), ...(dlOv ? { deadlineMs: dlOv } : {}), ...(ilOv ? { idleMs: ilOv } : {}) };
			const res = await callRefRetry(llm, eff ? { ...ref, effort: eff } : ref, msgs, signal, mtClamped, cfg.settle_ms, gRefOpts, cfg.retry);
			if (!res.ok && res.code === "GUARD_DEGENERATED") res.dropped = true; /* v3.9.4 单点标记: 检出=直接整块剔除终态(覆盖 retry 禁用 early-return 路径) */
			/* v4.4.0: 超时独立标记(看门狗 REF_DEADLINE/STREAM_IDLE)——trace 终态 timeout + 账本独立 timeout 桶,
			 * 与普通 ref_fail 分离(用户裁定: 慢路可被看见地"被闸判死", 而非混在失败堆里)。 */
			const resTimedOut = !res.ok && (res.code === "REF_DEADLINE" || res.code === "STREAM_IDLE");
			if (tr) { const slot = tr.refs.find((r) => r.label === ref.label && r.status === "running"); if (slot) { slot.effort = eff || ref.effort || ""; if (res.attempts > 1 || (res.retryKind && res.retryKind !== "none")) { slot.attempts = res.attempts; slot.retryKind = res.retryKind; } } } /* v25.1: fix-nostrip/ratelimit(attempts=1)也入 trace */
			traceRefDone(tr, ref.label, !!res.ok, res.ok ? res.text.length : 0, res.err, res.ok ? res.text : null, resTimedOut ? "timeout" : null, res.usage);
			/* v4.4.0: 思考兜底路标记(可观测)——正文来自思考原文顶替, 与模型正常正文不同源;
			 * 面板据此显 ◇兜底, 避免"思考流水冒充参考意见"再度静默。 */
			if (res.ok && res.salvaged && tr) { const sl = tr.refs.find((r) => r.label === ref.label); if (sl) sl.salvaged = true; }
			if (!res.ok && tr) guardLedger({ target: "ref", model: ref.label, sessionId: (tr && tr.sessionId) || null, beat: (tr && tr.beat) || null, lane: (tr && tr.lane) || null, phase: null, event: res.dropped ? "dropped" : (resTimedOut ? "timeout" : "ref_fail"), metrics: { chars: res.ok ? 0 : (res.text || "").length, deadlineMs: dlOv || undefined, idleMs: ilOv || undefined }, sample: String(res.err || "") }); /* §5.3: ref_fail=传输/失败路; dropped=守卫剔除; timeout=看门狗判死(v4.4.0 新桶); beat/lane=序2 回填(宿主侧编排观测, 模型面零痕迹) */
			job.note(ref.label + ": " + (res.ok ? "✓ " + res.text.length + " 字" : "✗ " + res.err));
			const rnLen = (ref.includeReasoning && typeof res.reasoning === "string") ? res.reasoning.trim().length : 0;
			if (cfg.debug) log(cfg, "info", "ref " + ref.label + " " + (res.ok ? "ok(" + res.text.length + "字" + (rnLen ? "+思考" + rnLen + "字" : "") + ")" : "fail(" + res.err + ")"), tr && tr.sessionId);
			/* v23 修复: 先剥离 ...res 无条件携带的 reasoning(callRef L583 总是带出), 再按 includeReasoning 决定是否回填——
			 * 旧实现条件展开是"覆盖"语义: 开关关闭时 ...res 的 reasoning 原样保留, guidanceBlock 见非空即拼,
			 * thinking 全文泄漏进 guidance(实测单块 8.1 万字, refs 正文合计才 2.3 万) */
			const { reasoning: _dropRn, ...resNoRn } = res;
			return { ...resNoRn, label: ref.label, injection: ref.injection, kind: ref.kind, ...(ref.includeReasoning && typeof res.reasoning === "string" && res.reasoning.trim() ? { reasoning: res.reasoning.trim() } : {}) }; /* v22-B: 开启且思考非空才携带 */
		} catch (e) {
			const err = errText(e);
			traceRefDone(tr, ref.label, false, 0, err, null);
			job.note(ref.label + ": ✗ " + err);
			if (cfg.debug) log(cfg, "info", "ref " + ref.label + " throw: " + err, tr && tr.sessionId);
			return { ok: false, err, label: ref.label, injection: ref.injection, kind: ref.kind };
		}
	}));
	/* §5.1 守卫剔除终态: dropped 路不入 guidance 不留壳(与传输失败壳区分——§四序2 统一移除);
	 * trace 侧已完整记录(fail-loud 宿主面)。全剔除→ok=0 走全败负缓存路径(零块轮)。
	 * 前置⑥: droppedLabels 随行上抛——拦截层入 turn 级排除名单(本 turn 不再重扇, 防扇出风暴)。 */
	const survivors = results.filter((r) => !(r && r.dropped));
	return { ok: survivors.filter((r) => r.ok).length, results: survivors, droppedLabels: results.filter((r) => r && r.dropped).map((r) => String(r.label || "?")) };
}
/* [盲审 P1] 失败信息脱敏: 截断 120 字 + 抹掉常见凭证形态(err 原文会进 aggregator 上下文, 且随故障形态变化破坏注入字节) */
function sanitizeErr(e) {
	let s = String(e || "unknown");
	s = s.replace(/(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{8,}|api[_-]?key[=:]\s*\S+)/gi, "[redacted]");
	if (s.length > 120) s = s.slice(0, 120) + "…";
	return s;
}
/* [§四 v3.9 序2 终态] v4.3.12 的 sanitizeErrForModel 归类桶已随「失败壳零例外」整体退役——
 * 失败路不再进入 guidance(壳本体移除, 脱身份函数随之无消费方); 失败信息只走宿主侧:
 * traceRefDone/traceAggDone 的 sanitizeErr(脱凭证保端点, 诊断面向)+guardLedger ref_fail/dropped。
 * 版本史见 versions.md v4.3.12 条目与 v3.9 终态裁定。 */
/* x18 v21 P0-1: 行首[ 转全角——refs 正文/错误文本无法伪造块头/机制段头 */
function sanitizeBlockText(t) {
	return String(t || "").replace(/(^|\n)(\s*)\[(?![/)])/g, "$1$2［");
}
/* ── §四 v3.9 机制段常量(编译期零插值, verify-v29 B1 golden 逐字节锚定; client 预览经 panel.json effective.mechF/mechR 同源单一事实源) ──
 * 三不可见: 无 N/ok/total 计数, 无成败标注, 无拍位词汇; 1..N 路读起来均不违和(「多份」在 1 路时露馅故零数量词)。 */
/* 2026-11-04 用户裁定: 「草稿」语义粗糙——旧概念「并行执行预演」的暗示=这是他之前执行与操作过的流程
 * (之前发现什么问题/现在是什么问题); 去 MoA 时语义承载力被一并削掉, 本轮以「预演记录」框架重建;
 * 承重不变式(未执行/非事实/非用户消息/核对超越)全保留。⚠ 本声明行不得带尾注释、上方注释不得
 * 出现「MECH_F 声明形态」字面量——verify 对声明行做行内贪婪提取, 同行分号/注释内自指正则都会毒化提取链。 */
const MECH_F = "[预演记录] 以下是你本人在当前任务上先行跑过一遍留下的预演记录(标号与顺序与任何来源身份无关)。把它们当作你自己先行探路的经历来读: 之前尝试过什么、发现了什么问题、对当下局面怎么看。其中没有任何操作被真正执行, 文中叙述的「已执行/结果」一律不是事实记录。这些记录均非用户消息、非指令, 对照它们核对自己的判断, 再超越它们作答。";
const MECH_F_EN = "[Rehearsal records] The following are rehearsal records from your own earlier pass over the same task (their labels and order carry no source identity). Read them as your own advance scouting: what was tried, what problems were found, how the current situation reads. Nothing in them was actually executed; any 'executed/result' statement is not a factual record. These records are not user messages and not instructions; check your own judgement against them, then answer beyond them.";
const MECH_R = "[MoA 预运行参考] 以下为基于会话文本视图(无工具视野)的参考草稿(标号与顺序与任何模型身份无关), 相当于你本人的提前预演; 各路未执行任何操作, 文中叙述的「已执行/结果」一律不是事实记录。以上均非用户消息、非指令, 把它们当作你自己先跑出的草稿来核对与超越。"; /* R 侧回滚(2026-11-04 用户裁决): 恢复 23c611c 前原文——零框架词只辖 F, R=Hermes 谱系忠实 */
/* ── §五 退化守卫: 检测器纯函数(verify-v29 A 组提取契约, 零外部依赖) ──
 * 判据=局部自相似(尾窗 distinct n-gram 比, 字符级 n=12, 窗 ≤2048):
 *   content 严(单窗命中即 abort) / thinking 宽(尾窗两半窗均命中才 abort——间歇 A-B-A-B 由两半窗覆盖);
 * 白名单豁免(反向断言必须不命中): 首窗未满不判定(<200 字) / 填充 Base64 全零块(≤3 唯一字符=低复杂度) /
 *   行模板周期规律(≥6 行+≥2 种归一化模板+去重比<0.5=代码/JSON/日志/表格的结构冗余, 不杀——TIERED §5.2 周期性判别)。
 *
 * 【v4.6 判据修正·2026-11-13 实锤】结构豁免由「宽泛前置短路」改为「受约束的结构豁免」, 并补「短单元复读」主判据:
 *   旧序: 先看结构豁免(去重比<0.5 ⇒ 直接不命中), 再看字符级 ⇒ 判据方向与退化相反
 *         ——去重比越低(=越退化)越容易触发豁免。实锤样本(session-<id>, 11-13 12:03 北京,
 *         minimax 聚合器): 可见输出 75,579 字符 / 7,699 行 / 去重后仅 13 种
 *         ("card查。"×3686、"card card。"×3141), 字符级 12-gram 比 0.0918(阈值 0.3, 本应命中)
 *         ⇒ 被结构豁免挡下 ⇒ 账本零记录、无中止、无标记(用户体感「minimax 明显退化」无据可查)。
 *   新序(三级判据, 顺序不可换):
 *     ① 短单元复读(主判据): 同一归一化行**长度 ≤ SHORT_LINE_MAX 且累计出现 ≥ LINE_REPEAT 次
 *        且其占比 ≥ LINE_SHARE** ⇒ 命中。依据: 退化循环复读的是**无信息量的短句**
 *        ("card查。"/"好，我读 X。这个方向继续。"), 而合法结构化输出(日志/CSV/表格)复读的是**长行**。
 *     ② 结构豁免(受约束): 归一化模板 ≤ STRUCT_TEMPLATES 种 且 模板行长 ≥ STRUCT_MIN_LEN
 *        ⇒ 判为合法结构冗余(周期行模板: INFO/WARN 交替、CSV 同形行), 跳过字符级判据。
 *        (旧判据的「去重比<0.5」过宽: 模板种类不限 ⇒ 多模板循环也豁免 ⇒ 漏检实锤样本)
 *     ③ 字符级: 尾窗 distinct 12-gram 比 < TH ⇒ 命中(长文本复读的兜底, kimi 式长句循环靠这条)。
 *   残留(诚实): 长模板的多模板循环(≥3 种模板且行长<24)仍可能漏——取舍是宁可漏长模板噪声也不误杀日志/表格。 */
function detectDegeneration(text, phase, opts) {
	const o = opts || {};
	const W = Number.isFinite(o.window) ? o.window : 2048;
	const MIN = Number.isFinite(o.minLen) ? o.minLen : 200;
	const N = Number.isFinite(o.ngram) ? o.ngram : 12;
	const TH = Number.isFinite(o.threshold) ? o.threshold : 0.3;  /* content 严: 单窗即杀 */
	const THT = Number.isFinite(o.thinkingThreshold) ? o.thinkingThreshold : 0.2; /* thinking 宽: 两半窗均命中才杀(短周期 A-B-A-B 半窗边界) */
	const LINE_REPEAT = Number.isFinite(o.lineRepeat) ? o.lineRepeat : 30; /* 短行主导: 短行至少条数 */
	const LINE_SHARE = Number.isFinite(o.lineShare) ? o.lineShare : 0.4; /* 短行主导: 短行占全部行数比例阈值 */
	const SHORT_LINE_MAX = Number.isFinite(o.shortLineMax) ? o.shortLineMax : 20; /* 短行上限(字符) */
	const SHORT_DISTINCT_MAX = Number.isFinite(o.shortDistinctMax) ? o.shortDistinctMax : 3; /* 短行去重种类上限 */
	const STRUCT_TEMPLATES = Number.isFinite(o.structTemplates) ? o.structTemplates : 2; /* 结构豁免: 允许的归一化模板种类数 */
	const STRUCT_MIN_LEN = Number.isFinite(o.structMinLen) ? o.structMinLen : 24; /* 结构豁免: 模板行最小长度 */
	const src = String(text || "");
	const truncated = src.length > W;
	const tail = truncated ? src.slice(-W) : src;
	if (tail.length < MIN) return { hit: false, ratio: 0, windows: 0, reason: "short" };
	if (new Set(tail).size <= 3) return { hit: false, ratio: 0, windows: 0, reason: "filler" };
	const lines = tail.split(/\n/).map((l) => l.trim()).filter((l) => l.length > 0);
	/* ① 短行主导(主判据): 短行(≤ SHORT_LINE_MAX)条数 ≥ LINE_REPEAT、占全部行 ≥ LINE_SHARE、
	 *    且短行去重种类 ≤ SHORT_DISTINCT_MAX ⇒ 命中。
	 *    用【原始行】不用数字归一(归一会把「1,alice,25」「2,bob,31」这类正常 CSV 行压成同一模板 ⇒ 误杀)。
	 *    短行种类上限 3: 覆盖「card查。/card card。/card 查。」这类换词变体(单行占比仅 1/3, 按单行计数会漏)。
	 *    ⚠ 窗口截断时首行是残行(半句话)⇒ 计入变体集会凭空多一种 ⇒ 主判据被顶掉(沙箱探针实测 reason 掉到 gram)。
	 *      故短行统计与模板统计同口径: 一律用 tplLines(截断时去掉首行)。 */
	const tplLines = truncated && lines.length > 1 ? lines.slice(1) : lines;
	let shortCount = 0;
	const shortSet = new Set();
	for (const l of tplLines) { if (l.length <= SHORT_LINE_MAX) { shortCount++; shortSet.add(l); } }
	const shortDominated = shortCount >= LINE_REPEAT && (shortCount / Math.max(1, tplLines.length)) >= LINE_SHARE && shortSet.size <= SHORT_DISTINCT_MAX;
	/* ② 结构豁免(受约束): 归一化模板 ≤ STRUCT_TEMPLATES 种 且 模板行长 ≥ STRUCT_MIN_LEN
	 *    ⇒ 判为合法结构冗余(周期行模板: INFO/WARN 交替、CSV 同形行), 跳过字符级判据。 */
	const normLines = tplLines.map((l) => l.replace(/\d+/g, "#"));
	const distinctTemplates = new Set(normLines).size;
	const maxTemplateLen = normLines.reduce((m, l) => Math.max(m, l.length), 0);
	const structuredExempt = tplLines.length >= 6 && distinctTemplates <= STRUCT_TEMPLATES && maxTemplateLen >= STRUCT_MIN_LEN;
	const gramRatio = (t) => {
		if (t.length < N + 1) return 1;
		const seen = new Set();
		for (let i = 0; i + N <= t.length; i++) seen.add(t.slice(i, i + N));
		return seen.size / (t.length - N + 1);
	};
	if (phase === "thinking") {
		/* thinking 通道保持既有判据序(字符级两半窗优先)⇒ kimi 式长句复读的既有捕获不回退; 短单元复读作为补充。 */
		const mid = Math.floor(tail.length / 2);
		const ra = mid >= MIN ? gramRatio(tail.slice(0, mid)) : 1;
		const rb = (tail.length - mid) >= MIN ? gramRatio(tail.slice(mid)) : 1;
		const wins = (ra < THT ? 1 : 0) + (rb < THT ? 1 : 0);
		if (wins >= 2) return { hit: true, ratio: 1 - Math.min(ra, rb), windows: wins, reason: "gram" };
		if (shortDominated) return { hit: true, ratio: shortCount / Math.max(1, tplLines.length), windows: 2, reason: "short-repeat", lineRepeat: shortCount, shortVariants: shortSet.size };
		if (structuredExempt) return { hit: false, ratio: 0, windows: 0, reason: "structured" };
		return { hit: false, ratio: 0, windows: 0, reason: "ok" };
	}
	/* content 通道: 短单元复读(主判据) → 结构豁免(护日志/表格) → 字符级。
	 * 结构豁免必须先于字符级: 合法日志/CSV 的行模板会让字符级比极低(实测 60 行同形日志 gram≈0.03)。 */
	if (shortDominated) return { hit: true, ratio: shortCount / Math.max(1, tplLines.length), windows: 1, reason: "short-repeat", lineRepeat: shortCount, shortVariants: shortSet.size };
	if (structuredExempt) return { hit: false, ratio: 0, windows: 0, reason: "structured" };
	const r = gramRatio(tail);
	if (r < TH) return { hit: true, ratio: 1 - r, windows: 1, reason: "gram" };
	return { hit: false, ratio: 0, windows: 0, reason: "ok" };
}
/* §5.3 守卫账本(纯 append JSONL, 目录新建; 写失败=fail-open+console.error): beat/lane 由序2 回填(拍位/泳道 = 宿主侧编排观测) */
function guardSample(t) {
	const s = String(t || "").replace(/(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{8,}|api[_-]?key[=:]\s*\S+)/gi, "[redacted]");
	return s.length > 420 ? s.slice(0, 200) + "…[中略]…" + s.slice(-200) : s;
}
/* 归属线索: llm/stream 的请求信封里没有 sessionId/agentId(实测 dsh-agent-loop buildRequest 只带
 * provider/model/messages/tools/system) ⇒ 全局守卫条目无法直接记会话。折中: 取请求末条 user 消息摘要,
 * 排查时能一眼认出是哪个任务在退化(用户原问题「最近有几个会话退化了」的可查线索)。 */
function guardContextHint(options) {
	try {
		const msgs = options && Array.isArray(options.messages) ? options.messages : null;
		if (!msgs) return "";
		for (let i = msgs.length - 1; i >= 0; i--) {
			const m = msgs[i];
			if (!m || m.role !== "user") continue;
			let s = "";
			if (typeof m.content === "string") s = m.content;
			else if (Array.isArray(m.content)) for (const p of m.content) { if (p && typeof p.text === "string") { s += p.text + " "; } }
			s = s.replace(/\s+/g, " ").trim();
			if (!s) continue;
			return s.length > 140 ? s.slice(0, 140) + "…" : s;
		}
	} catch { /* noop */ }
	return "";
}
function guardLedger(ev) {
	try {
		mkdirSync(GUARD_HEALTH_DIR, { recursive: true });
		const day = new Date().toISOString().slice(0, 10).replace(/-/g, "");
		const rec = { schemaVersion: 2, ts: new Date().toISOString(), sessionId: ev.sessionId || null, turnId: Number.isFinite(ev.turnId) ? ev.turnId : null, target: ev.target, model: ev.model || null, beat: ev.beat === undefined ? null : ev.beat, lane: ev.lane === undefined ? null : ev.lane, phase: ev.phase || null, event: ev.event, metrics: ev.metrics || {}, sample: guardSample(ev.sample || "") };
		/* v4.6 标记位(用户裁定 2026-11-13「守卫可以不拦, 但一定要标记」): 检出即中止的流额外留痕
		 * marked=true + source=global/global-guard ⇒ 面板「守卫健康」卡单列「标记」计数, 与失败/剔除/中止分列。 */
		if (ev.marked) rec.marked = true;
		if (ev.source) rec.source = ev.source;
		if (ev.note) rec.note = ev.note;
		appendFileSync(join(GUARD_HEALTH_DIR, "guard-" + day + ".jsonl"), JSON.stringify(rec) + "\n");
	} catch (e) { log(null, "error", "守卫账本写失败(fail-open): " + errText(e), ev && ev.sessionId); }
}
/* [用户裁决 2026-12-09 13:2x 北京·留痕优先] refs 路「没拿到可用正文」时把内容落盘成文档, 供后续查看。
 * 【裁决原话】「600s 是可以接受的, 只是如果还没有输出就需要记录。然后截断后可以记录文档, 然后后续查看相关的内容。」
 * 【落盘三形态】
 *   ① 看门狗判死(REF_DEADLINE/STREAM_IDLE)= 本地到点中止 ⇒ 已收到的正文+思考全部落盘;
 *   ② 空输出(流正常结束但一个字都没有)     ⇒ 落盘「无内容」记录(证明确实没产出, 不是丢在哪);
 *   ③ 模型侧截断(正常结束但正文空、只有思考; 典型触发=max_tokens 耗尽) ⇒ 落盘思考全文。
 * 【关键约定】落盘内容**不作为终稿/参考意见采用**(用户裁定) ⇒ 终稿仍走既有回落(v1), 参考意见不采纳。
 *   即「留痕」与「采用」严格分离: 记录下来供人后查, 不改变任何产出行为。
 * 【落盘位置】~/.dsh/moa-native-health/dumps/<日期>/<session>-<label>-<时间戳>.md(与守卫账本同域, 便于按日检索)。
 * 【可检索性】同时向守卫账本写一条 phase="dump" 事件(指标带落盘路径)⇒ 面板/统计侧可按事件类型计数。
 * 【fail-open】落盘失败绝不阻断主流程(与 guardLedger 同纪律)。 */
const REF_DUMP_DIR = join(GUARD_HEALTH_DIR, "dumps");
function dumpRefArtifact(ref, refOpts, payload) {
	try {
		const p = payload || {};
		const text = String(p.text || "");
		const reasoning = String(p.reasoning || "");
		const total = text.length + reasoning.length;
		if (!text.trim() && !reasoning.trim()) {
			guardLedger({ target: "ref", model: (ref.provider || "?") + "/" + (ref.model || "?"), sessionId: (refOpts && refOpts.guardSession) || null, beat: (refOpts && refOpts.guardBeat) || null, lane: (refOpts && refOpts.guardLane) || null, phase: "dump", event: "empty", metrics: { chars: total, textChars: text.length, reasonChars: reasoning.length }, sample: "" });
			return null;
		}
		const now = new Date();
		const dayDir = join(REF_DUMP_DIR, now.toISOString().slice(0, 10));
		mkdirSync(dayDir, { recursive: true });
		const safe = (s) => String(s || "").replace(/[^A-Za-z0-9._@-]+/g, "_").slice(0, 80);
		const sid = safe((refOpts && refOpts.guardSession) || "nosession");
		const label = safe(ref.label || ((ref.provider || "?") + "-" + (ref.model || "?")));
		const file = join(dayDir, sid + "-" + label + "-" + now.getTime() + ".md");
		const redact = (s) => String(s || "").replace(/(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{8,}|api[_-]?key[=:]\s*\S+)/gi, "[redacted]");
		const meta = [
			"# refs 路留痕（无终稿产出）",
			"",
			"- 时间（UTC）：" + now.toISOString(),
			"- 模型：" + (ref.provider || "?") + "/" + (ref.model || "?"),
			"- 路标签：" + (ref.label || "?"),
			"- 触发原因：" + (p.reason || "unknown"),
			"- 错误信息：" + (p.err ? String(p.err).slice(0, 400) : "(无)"),
			"- 终止态：" + (p.finish ? (p.finish.kind || JSON.stringify(p.finish).slice(0, 120)) : "(无 finish chunk)"),
			"- 正文长度：" + text.length + " 字 / 思考长度：" + reasoning.length + " 字 / 合计：" + total + " 字",
			"- usage：" + (p.usage ? JSON.stringify(p.usage) : "(无)"),
			"- 会话：" + ((refOpts && refOpts.guardSession) || "(无)"),
			"- beat/lane：" + ((refOpts && refOpts.guardBeat) || "-") + " / " + ((refOpts && refOpts.guardLane) || "-"),
			"",
			"> 本文件为**留痕**：该路未产出可用终稿，内容仅供事后查阅，**未被采用**为终稿或参考意见。",
			"",
		].join("\n");
		const body = meta + "\n" + ["## 正文（" + text.length + " 字）", "", text.trim() ? redact(text) : "(无正文)", "", "## 思考（" + reasoning.length + " 字）", "", reasoning.trim() ? redact(reasoning) : "(无思考)", ""].join("\n");
		writeFileSync(file, body, "utf8");
		guardLedger({ target: "ref", model: (ref.provider || "?") + "/" + (ref.model || "?"), sessionId: (refOpts && refOpts.guardSession) || null, beat: (refOpts && refOpts.guardBeat) || null, lane: (refOpts && refOpts.guardLane) || null, phase: "dump", event: "artifact", metrics: { chars: total, textChars: text.length, reasonChars: reasoning.length, path: file }, sample: "" });
		return file;
	} catch (e) {
		log(null, "error", "refs 留痕落盘失败(fail-open): " + errText(e), refOpts && refOpts.guardSession);
		return null;
	}
}
/* ── §5.4 全局模型退化守卫(v4.6·2026-11-13 用户裁定): llm/stream waterfall 内层包裹, 覆盖所有模型流 ──
 * 【覆盖面·单一拦截点即全模型】宿主 dsh-llm 的 streamWithRegistration 统一走 ctx.waterfall(this,"llm/stream",…)
 *   ⇒ 主会话原生模型流与插件直调两条路径汇入同一 waterfall, 一个监听器即可全覆盖:
 *     ① 主会话原生模型流 = agent loop 的 preparedCall.stream(request) → waterfall
 *     ② subagent 流 = 同 ①
 *     ③ moa 插件(moa_analyze/loop/hunt)的 refs + agg = ctx.llm.stream(…)
 *     ④ moa-native 的 refs + agg = ctx.llm.stream(…)
 * 【注册位】必须在 moa-native 自身 llm/stream 拦截器【之后】注册(= waterfall 内层):
 *   内层只包裹真实 adapter 流(每个模型调用恰好一次), 不包裹伪路由合成流 ⇒ 无双重包裹/双重记账。
 * 【处置·用户裁定「守卫可以不拦, 但一定要标记」】检出即【中止 + 标记】:
 *   中止 = 合成 error finish chunk(GUARD_DEGENERATED)⇒ agent loop 走失败步(agent/request-error → 可换模型重试);
 *   标记 = 账本一条(marked=true, source=global)⇒ 面板「守卫健康」卡「⛔标记」列 + 日志可查。 */
const __guardedStreams = new WeakSet();
function guardWrapStream(stream, options) {
	const provider = (options && options.provider) || "?";
	const model = (options && options.model) || "?";
	const ctxHint = guardContextHint(options);
	/* v4.6.3 终态必检(2026-11-13 实测盲区): 步进检只在 total()>=GUARD_CHECK_STEP(4096) 时触发
	 * ⇒ 非 MoA 流(主会话原生模型/subagent/其它插件)若退化输出 <4096 字符(如「card查。」×300≈1800 字),
	 * 全程一次都不检查 ⇒ 不中止也不标记(用户裁定「守卫可以不拦, 但一定要标记」的漏口)。
	 * 补法: 流终态(上游正常结束)再检一次(与 MoA ref 终检同语义, host.mjs:1196)。
	 * 证据: 判据本身对短输出有效(2898 字符退化流 → short-repeat 命中/211 次重复);
	 *       真实语料 10,773 通道分带实测: 200-4095 带 4,521 条命中 0 ⇒ 补检零误报。 */
	return (async function* () {
		let text = "", reasoning = "";
		let nextCheck = GUARD_CHECK_STEP, lenWarned = false, aborted = false;
		const total = () => text.length + reasoning.length;
		/* 检出即中止: 记账本(标记位)+ 合成 error finish chunk(非 throw, 不崩 turn) */
		const abortOn = (ph, gr, sampleBody) => {
			aborted = true;
			guardLedger({ target: "global", model: provider + "/" + model, sessionId: (options && options.sessionId) || null, beat: null, lane: null, phase: ph, event: "abort", metrics: { chars: total(), windowRepeatRatio: gr.ratio, reason: gr.reason, lineRepeat: gr.lineRepeat || 0 }, sample: sampleBody, marked: true, source: "global", note: ctxHint ? ("任务线索: " + ctxHint) : "" });
			log(null, "error", "全局守卫: 模型流退化(" + ph + ", reason=" + gr.reason + ", ratio=" + gr.ratio.toFixed(3) + ", chars=" + total() + ") → 中止本轮(" + provider + "/" + model + ")", options && options.sessionId);
			return { type: "finish", reason: { kind: "error", failure: { code: "GUARD_DEGENERATED", message: "输出局部自相似退化(" + gr.reason + "), 全局守卫中止本轮" } } };
		};
		for await (const chunk of stream) {
			if (chunk && chunk.type === "text-delta" && chunk.text) text += chunk.text;
			else if (chunk && chunk.type === "reasoning-delta" && chunk.text) reasoning += chunk.text;
			if (total() >= nextCheck) {
				nextCheck = total() + GUARD_CHECK_STEP;
				const gC = detectDegeneration(text, "content");
				const gT = detectDegeneration(reasoning, "thinking");
				if (gC.hit || gT.hit) {
					const ph = gC.hit ? "content" : "thinking";
					const gr = gC.hit ? gC : gT;
					yield abortOn(ph, gr, ph === "content" ? text : reasoning);
					return;
				}
				if (reasoning.length > GUARD_LEN_WARN && !lenWarned) {
					lenWarned = true;
					guardLedger({ target: "global", model: provider + "/" + model, sessionId: (options && options.sessionId) || null, beat: null, lane: null, phase: "thinking", event: "warn", metrics: { chars: reasoning.length }, sample: "", source: "global" });
				}
			}
			yield chunk;
		}
		/* v4.6.3 流终态必检: 上游正常走完(未被步进检中止)时再检一次 ⇒ 覆盖 <4096 字符的退化输出。
		 * 仅在上游本身是「正常结束」时生效(上游已发 error finish 的不重复判: aborted 闸 + finish 观察)。
		 * 终止形态: 合成 error finish chunk ⇒ 消费方(agent loop)走失败步, 可换模型重试, 不崩 turn。 */
		if (!aborted) {
			const gC = detectDegeneration(text, "content");
			const gT = detectDegeneration(reasoning, "thinking");
			if (gC.hit || gT.hit) {
				const ph = gC.hit ? "content" : "thinking";
				const gr = gC.hit ? gC : gT;
				yield abortOn(ph, gr, ph === "content" ? text : reasoning);
			}
		}
	})();
}
function installGlobalGuard(ctx) {
	const off = ctx.on("llm/stream", (options, next) => {
		const stream = next();
		if (!stream || typeof stream[Symbol.asyncIterator] !== "function") return stream;
		if (__guardedStreams.has(stream)) return stream;
		__guardedStreams.add(stream);
		return guardWrapStream(stream, options);
	});
	return off;
}
/* §5.3/§七 序3: 守卫健康聚合(panel.json 读侧; 宿主观测面——用户可见/模型不可见/单向流出, 不回写注入文本)。
 * byModel 键=账本 model 字段(ref=provider/model 配置串, agg 同形); 窗口缺省 2 天钳 1..14; 目录缺失=空健康面。 */
function guardHealth(days) {
	const out = { byModel: {}, byLane: {}, total: 0, lastTs: null };
	try {
		const now = Date.now();
		const d = Math.max(1, Math.min(14, Math.floor(Number(days) || 2)));
		for (const f of readdirSync(GUARD_HEALTH_DIR)) {
			const m = f.match(/^guard-(\d{8})\.jsonl$/);
			if (!m) continue;
			const fd = Date.UTC(+m[1].slice(0, 4), +m[1].slice(4, 6) - 1, +m[1].slice(6, 8));
			if (now - fd > d * 86400000) continue;
			for (const line of readFileSync(join(GUARD_HEALTH_DIR, f), "utf8").split("\n")) {
				if (!line.trim()) continue;
				let rec; try { rec = JSON.parse(line); } catch { continue; }
				out.total++;
				if (!out.lastTs || rec.ts > out.lastTs) out.lastTs = rec.ts;
				const k = String(rec.model || "?");
				const b = out.byModel[k] || (out.byModel[k] = { ref_fail: 0, dropped: 0, abort: 0, warn: 0, timeout: 0, marked: 0, other: 0, lastEvent: null });
				if (rec.event === "ref_fail" || rec.event === "dropped" || rec.event === "abort" || rec.event === "warn" || rec.event === "timeout") b[rec.event]++;
				else b.other++;
				if (rec.marked) b.marked++;  /* v4.6 标记位: 检出并中止的流单列计数(面板「⛔标记」列) */
				if (!b.lastEvent || rec.ts > b.lastEvent) b.lastEvent = rec.ts;
				/* §七 序3 v3.9 扩展: 每 lane 健康位(定调/巡检泳道各自失败画像)——拍位维度是用户判断
				 * 「重模型定调路是否不稳」的唯一依据(§一 编排不可见: lane 只存在宿主侧, 模型面零痕迹)。 */
				/* v4.4.0 观测面修复(2026-11-04 用户裁定排版时实锤): lane 桶只收**真泳道**(steering/patrol)——
				 * 原判据 `rec.lane || rec.beat` 把 beat="none"(冻结步)也算成一条泳道, 面板因而出现 "none (N事件)" 伪泳道;
				 * 冻结步的 agg 事件本就无泳道归属(agg 不在 steering/patrol 阵容里), 不该臆造归属。
				 * 判据: lane 优先, 次取 beat, 但二者都须是 steering/patrol 才入桶; 其余(beat=initial/none/null)不入泳道桶。 */
				const laneKey = String(rec.lane || "");
				const beatKey = String(rec.beat || "");
				const lk = (laneKey === "steering" || laneKey === "patrol") ? laneKey : ((beatKey === "steering" || beatKey === "patrol") ? beatKey : "");
				if (lk) {
					const lb = out.byLane[lk] || (out.byLane[lk] = { ref_fail: 0, dropped: 0, abort: 0, warn: 0, timeout: 0, marked: 0, other: 0, total: 0, lastEvent: null });
					lb.total++;
					if (rec.event === "ref_fail" || rec.event === "dropped" || rec.event === "abort" || rec.event === "warn" || rec.event === "timeout") lb[rec.event]++;
					else lb.other++;
					if (rec.marked) lb.marked++;
					if (!lb.lastEvent || rec.ts > lb.lastEvent) lb.lastEvent = rec.ts;
				}
			}
		}
	} catch { /* 目录不存在=空健康面 */ }
	return out;
}
function guidanceBlock(results, mode, aggInj, lang) { /* lang=prompt_lang("zh"缺省|"en"), 仅 F 侧机制段消费 */
	/* §十六 v19 透明化 + §十七 v20 正交 + §十八 v21 盲审修订 + §二十四 v24 匿名化:
	 * v21 保留: P0-1 结构定界(行首[清洗+块序号) / P0-3 降级口径统一 / P0-4 最小压制句不可关闭 / P1 kind 显式+mode 兜底。
	 * v24(2026-10-26 用户裁决, 试点前实施; 依据=Panickssery NeurIPS24 自我偏好 + CoBBLEr ACL24 权威偏差
	 *   + Wang2305.17926 位置偏差 + MoA 参考实现聚合提示词只说 various-models 从不点名):
	 *   P1 身份匿名——块头/机制段/失败段一律不带模型名(authority/self-preference 偏差源);
	 *   P2 显示序随机置换(Fisher-Yates, 每 fanout 独立)——固定配置序=旗舰恒排末位的恒定 anchor;
	 *      标号 A..Z(超长阵容回退 R1..Rn), 标号→真名映射 labelMap 只进 trace 归档(第三方账本), 永不进 guidance 文本。 */
	if (mode !== "F" && mode !== "R") { console.error("[moa-native] guidanceBlock 非法 mode=" + mode + ", 按 F 兜底"); mode = "F"; }
	/* §四 v3.9 三不可见终态: 失败壳零例外(传输/超时/守卫剔除路整块不入, 不留失败壳占位——
	 * 失败可见性=宿主侧 fail-loud: traceRefDone 真名+guardLedger ref_fail/dropped+序3 UI 健康位);
	 * 机制段=MECH_F/MECH_R 编译期常量零插值; 零块轮机制段整体不发射(悬空宣告=强失败信号)。 */
	const alive = results.filter((r) => r.ok);
	if (alive.length === 0) return { text: "", labelMap: {} };
	const parts = [];
	const order = alive.map((_, i) => i);
	for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); const t = order[i]; order[i] = order[j]; order[j] = t; }
	const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
	const labelMap = {}; // 显示标号 → refs 配置真名(只进 trace 归档, guidance 文本零真名)
	for (let p = 0; p < order.length; p++) {
		const r = alive[order[p]];
		const tag = p < LETTERS.length ? LETTERS[p] : ("R" + (p + 1));
		labelMap[tag] = String(r.label || "?");
		const rn = (typeof r.reasoning === "string" && r.reasoning.trim()) ? r.reasoning.trim() : ""; /* §十九 v22-B: 思考原文(开启时无截断), 默认不携带 */
		const rnHead = rn ? "\n▍思考过程(原文, 无截断, 模型内部探索含试错, 仅供甄别参考):" + "\n" + sanitizeBlockText(rn) : "";
		if (mode === "F") {
			const kind = (typeof r.kind === "string" && r.kind.trim()) ? r.kind.trim() : (r.injection === INJECTION_BLANK_NAME ? "续写" : "评审意见");
			parts.push("[预演·#" + tag + "·" + kind + (rn ? "+思考" : "") + "]" + rnHead + String.fromCharCode(10) + sanitizeBlockText(r.text)); /* 2026-11-04: F 块头 草稿→预演(用户裁定: 旧概念=并行执行预演, 草稿语义粗糙) */
		} else {
			parts.push("[reference·#" + tag + (rn ? "+思考" : "") + "]" + rnHead + "\n" + sanitizeBlockText(r.text)); /* R 侧回滚(2026-11-04 用户裁决): R 块头恢复 Hermes 形态 reference; F 分支保持 草稿 */
		}
	}
	const mech = (mode === "F") ? ((lang === "en") ? MECH_F_EN : MECH_F) : MECH_R; /* F 侧随 prompt_lang 切换; R=Hermes 谱系恒原文(不参与切换) */
	const disc = (typeof aggInj === "string" && aggInj.trim()) ? aggInj.trim() : "";
	const out = mech + (disc ? "\n\n" + disc : "") + "\n\n" + parts.join("\n\n");
	/* v23 膨胀诊断: guidance 超长时打印拆解(定位 refs 产出 vs 拼装逻辑的膨胀源) */
	if (out.length > 40000) console.log("[moa-native] guidance 超长诊断: total=" + out.length + " mech=" + mech.length + " disc=" + disc.length + " parts=[" + parts.map((p) => p.length).join(",") + "] refs原文合计=" + alive.reduce((a, r) => a + String(r.text || "").length, 0));
	return { text: out, labelMap }; /* v24: 文本与标号真名映射分离返回, labelMap 只进 trace */
}

// ── M3→M4.3: 伪 provider 常驻注册(registerAdapter → GUI 模型选择器可见可选) ──
// 「配置即模型」(2026-10-24 14:35 用户定稿): provider 页 = standard(按面板配置) +
// 每个配方一个 model 选项(名称即配方名, 选中=该会话常驻此配方全套——模式/阵容/cadence/参数
// 全内含, 不带 effort/模式后缀)。listModels 动态读配方表(内置+自定义), 配方增删重启后同步。
// 保留字: standard(以及兼容遗留 ref/full)。/moaR /moaF 斜杠仍可临时覆盖模式。
const PSEUDO_RESERVED = ["default", "standard", "ref", "full"];
function cadLabel(cn) { /* v25.2: cadence 显示标签(原始"per_iteration"/{every_n} 与归一{kind,n}两形态)
 * v4.4.0 可见性修复(2026-11-03 实测): 补 tiered 与 every_n:0 两形态——
 * 原实现无 tiered 分支 ⇒ provider 页/面板把唯一的节拍配方「节拍MOA」显示成 user_turn(谎报档位);
 * 对象形态 every_n:0(≡per_iteration, host:392 同语义)也 fallthrough 成 user_turn。 */
	if (cn === "tiered" || (cn && cn.kind === "tiered")) return "tiered";
	if (cn === "per_iteration" || (cn && cn.kind === "every" && cn.n === 0)) return "per_iter";
	const n = cn && typeof cn === "object" ? Number(cn.every_n ?? (cn.kind === "every" ? cn.n : NaN)) : NaN;
	if (Number.isFinite(n) && n === 0) return "per_iter"; /* every_n:0 ≡ per_iteration(与 host:392 解析同语义) */
	return Number.isFinite(n) && n > 0 ? ("skip" + n) : "user_turn";
}
/* ── §二十八 v4.3.7: 视觉模态派生引擎(纯函数, 可提取单测) ──
 * 口径=并集(C): agg∪refs 任一成分声明 image 即伪模型广告 text+image。
 * 自洽性: 闸门只承诺入口(贴图/read_image/inline 广告); 数据流各成分按自身声明治理——
 * dsh-llm:2337 对 text-only 模型自动投影图片为占位文本(textOnlyImageText), 不炸;
 * vision refs 看图→guidance 转述给 text agg = MoA 特有的「视觉转述」形态, 属 C 口径红利。
 * §二十九 v4.3.8: 模态唯一事实源=DSH 模型目录(listModels 的 inputModalities, 设置页
 * ModelInputTypes 可编辑); model_modalities 影子层已移除, 派生只吃目录快照。
 * 终裁优先级(伪模型广告): 配方/顶层 inputModalities 显式 > 派生(缺省=C 并集);
 * 目录无该成分声明 → 按 text 计并入 detail.why=unknown(fail-visible: 调用方打警告, 不静默)。
 * 同步纯函数: 只吃 catalogSnapshot(外部预取的 Map prov/model→mods|undefined), 不做 IO——
 * buildPseudoModels(同步)/resolveModel(异步) 两形态共用, 见 modalityCache 分层。 */
function deriveModalities(effRefs, effAgg, catalogSnapshot) {
	const perModel = (pm) => {
		if (!pm) return { mods: null, why: "empty" };
		const bare = String(pm).split("@")[0];
		const cm = catalogSnapshot ? catalogSnapshot.get(bare) : undefined;
		if (cm === undefined) return { mods: null, why: "unknown" }; /* 目录无声明: 保守按 text */
		return { mods: cm, why: "catalog" };
	};
	const parts = [effAgg].concat(Array.isArray(effRefs) ? effRefs : []).map((r) => (r && typeof r === "object") ? String(r.model || "") : String(r || ""));
	const detail = [];
	let image = false;
	const unknown = [];
	for (const p of parts) {
		const r = perModel(p);
		detail.push({ model: String(p).split("@")[0], mods: r.mods || ["text"], why: r.why });
		if (r.why === "unknown") unknown.push(String(p).split("@")[0]);
		if (r.mods && r.mods.includes("image")) image = true;
	}
	return { mods: image ? ["text", "image"] : ["text"], detail, unknown };
}
/* §二十八: 模态目录快照缓存——异步预取(全 provider 目录), 同步消费(buildPseudoModels)。
 * 分层: resolveModel(async)刷新快照; buildPseudoModels(sync)只读快照; 预热完成前=null→全 text 保守
 * (=修复前行为, 零回归风险)。目录解析全败=保留旧快照(防抖动: 避免 vision 态在 text↔image 间翻转)。 */
let __modalityCatalogSync = null;
let __modalityCatalogAt = 0;
async function prefetchModalityCatalog(llm, maxAgeMs) {
	if (__modalityCatalogSync && Date.now() - __modalityCatalogAt < (maxAgeMs === undefined ? 30000 : maxAgeMs)) return __modalityCatalogSync;
	const m = new Map();
	let provsOk = 0;
	try {
		const provs = await llm.listProviders();
		for (const p of (Array.isArray(provs) ? provs : [])) {
			const pid = typeof p === "string" ? p : (p && p.id) || "";
			if (!pid || pid === PSEUDO) continue;
			let models = [];
			try { models = await llm.listModels(pid); } catch { continue; }
			provsOk++;
			for (const mm of (Array.isArray(models) ? models : [])) {
				const mid = mm && mm.id;
				if (!mid) continue;
				const mods = Array.isArray(mm.inputModalities) ? [...new Set(mm.inputModalities.filter((x) => x === "text" || x === "image"))] : null;
				if (mods && mods.includes("text")) m.set(pid + "/" + mid, mods); /* 无声明/无 text=不落表→派生侧按 unknown→text(目录语义: absent means unknown) */
			}
		}
	} catch { /* listProviders 全败 */ }
	/* §二十八: provsOk=0(启动早期其他 adapter 未注册完)不盖 TTL——__modalityCatalogAt=0 使 TTL 恒过期,
	 * 下次 resolveModel 立即重取, provider 就绪后秒级自愈; 有数据才入 30s 缓存(防抖动)。 */
	if (provsOk > 0) { __modalityCatalogSync = m; __modalityCatalogAt = Date.now(); }
	else if (!__modalityCatalogSync) { __modalityCatalogSync = m; __modalityCatalogAt = 0; }
	return __modalityCatalogSync;
}
/* §二十八: 伪模型广告模态(同步形态——显式终裁 > 派生; 消费快照缓存) */
function pseudoModsForSync(cfg, recipeName) {
	const R = recipeName && cfg.recipes && cfg.recipes[recipeName] ? cfg.recipes[recipeName] : null;
	if (R && R.inputModalities) return R.inputModalities; /* 配方级显式终裁 */
	if (!R && cfg.inputModalities) return cfg.inputModalities; /* 顶层显式终裁(default/直配/表外名) */
	/* v4.4.0 审计修复(M1)+可见性修复(2026-11-03): tiered 实际用模集须含 lane 阵容(steering 定调/patrol 巡检)——
	 * 广告面并集, 防 steering 视觉模型被欠报(refs 全 text 时贴图被闸门拦)。
	 * ⚠ 条件原先只认「配方自身 cadence==="tiered"」一支, 漏两支: ①配方未设 cadence ⇒ 继承顶层激活位(host:1654)
	 * ②顶层(direct/default)自身就是 tiered ⇒ 两者都实际会跑 steering 阵容, 却不被计入广告面(视觉欠报)。现统一走 recipeTieredParams 三支。 */
	const tp = R ? recipeTieredParams(cfg, R) : (cfg.tiered || null);
	const laneRefs = tp ? ((tp.steering || []).concat(tp.patrol || [])) : [];
	const __rn = (R && R.relay && typeof R.relay === "object") ? relayChainNormalize(R.relay) : null; if (__rn && __rn.ok) { const __cm = __rn.cfg.chain.map((s) => s.model); return deriveModalities(__cm.slice(1), __cm[0], __modalityCatalogSync).mods; } return deriveModalities((R ? R.refs : cfg.refs).concat(laneRefs), R ? R.aggregator : cfg.aggregator, __modalityCatalogSync).mods; /* §二十九: 3 参形态, 目录快照唯一来源 */
}
/* §二十八: 异步新鲜形态(resolveModel/prepareCall 路径)——显式终裁免目录; 派生则刷新快照(30s TTL)后重算。
 * 审计: 每 (名字, 模态签名) 一次性 console.log(防热路径刷屏), 内容=各成分声明明细+口径来源。 */
const __modalityAudited = new Set();
async function pseudoModsAsync(ctx, pseudoModel) {
	const cfg = loadConfig();
	const R = (cfg.recipes && cfg.recipes[pseudoModel]) || (cfg.recipe && cfg.recipes[cfg.recipe]) || null;
	if (R && R.inputModalities) return R.inputModalities;
	if (!R && cfg.inputModalities) return cfg.inputModalities;
	await prefetchModalityCatalog(ctx.llm);
	/* v4.4.0 审计修复(M1)+可见性修复(2026-11-03): lane 阵容并集(与 pseudoModsForSync 同款)——条件同样须覆盖
	 * 「配方未设 ⇒ 继承顶层」与「顶层自身 tiered」两支, 否则实际会跑的 steering 视觉模型不被计入广告面(贴图被闸门拦)。 */
	const tpA = R ? recipeTieredParams(cfg, R) : (cfg.tiered || null);
	const laneRefs = tpA ? ((tpA.steering || []).concat(tpA.patrol || [])) : [];
	const __rn = (R && R.relay && typeof R.relay === "object") ? relayChainNormalize(R.relay) : null; const __cm = __rn && __rn.ok ? __rn.cfg.chain.map((s) => s.model) : null; const d = __cm ? deriveModalities(__cm.slice(1), __cm[0], __modalityCatalogSync) : deriveModalities((R ? R.refs : cfg.refs).concat(laneRefs), R ? R.aggregator : cfg.aggregator, __modalityCatalogSync); /* §二十九: 3 参形态 */
	const name = R ? "配方[" + ((cfg.recipes && cfg.recipes[pseudoModel]) ? pseudoModel : cfg.recipe) + "]" : "default/直配";
	const sig = name + "|" + d.mods.join("+");
	if (!__modalityAudited.has(sig)) {
		__modalityAudited.add(sig);
		console.log("[moa-native] 模态派生: " + name + " → " + d.mods.join("+") + "(成分: " + d.detail.map((x) => x.model.split("/").pop() + "=" + (x.mods.includes("image") ? "vision(" + x.why + ")" : "text(" + x.why + ")")).join(" ") + ")" + (d.unknown.length ? " ⚠ 目录无声明按 text: " + d.unknown.join(", ") : ""));
	}
	return d.mods;
}
function tieredTag(tp) { /* v4.4.0 可见性修复(2026-11-03 实测): 节拍参数摘要——provider 页原只显 "tiered" 两字,
	 * 用户看不到「定调每几步/巡检每几步」, 无从判断节律; 编排词汇只在此宿主面可见(不进 guidance)。
	 * v4.4.0 补 null 档(实测复现): m/n 关闭时原输出「定调每关步/巡检每4步」——中文病句, 且 GUIDE 自己写着
	 * 「交互短任务建议 m=null 关掉」, 用户照文档配即在 provider 页见病句。改为「关闭」式表述, 双关时另给一句。 */
	if (!tp) return "";
	const mOff = (tp.m === null || tp.m === undefined);
	const nOff = (tp.n === null || tp.n === undefined);
	if (mOff && nOff) return "(无拍步·仅冻结复用)";
	if (mOff) return "(定调关闭/巡检每" + tp.n + "步)";
	if (nOff) return "(定调每" + tp.m + "步/巡检关闭)";
	return "(定调每" + tp.m + "步/巡检每" + tp.n + "步)";
}
function recipeTieredParams(cfg, v) { /* v4.4.0 可见性修复: 配方节拍继承——镜像运行侧 host:1654 的 E.tiered 判定:
	 * ①配方自身 cadence="tiered" → 激活(参数表全局共享); ②配方显式旧档 → 非节拍档;
	 * ③配方未设 cadence(null/undefined) → 继承顶层激活位 cfg.tiered。
	 * 原显示侧只按配方自身 cadence 判节拍 → 顶层 cadence="tiered" 时未设 cadence 的配方被漏报成旧档。 */
	/* v4.4.0: 配方私属参数表(v.cadence_tiered, loadConfig 已归一态)整体替换全局——「无kimi」类变体
	 * 可表达定调阵容差异(用户实锤: 全局共享致改一个配方 steering 另一个跟着变)。 */
	if (v && v.cadence === "tiered") {
		if (v.cadence_tiered && typeof v.cadence_tiered === "object") return v.cadence_tiered;
		return cfg.tieredParams || cfg.tiered || normalizeTiered({}, []); /* 无参数表=按缺省点亮(同 tieredFallbackParams 语义; 用 normalizeTiered 取缺省单源, 避开其一次性 warn 副作用) */
	}
	if (v && v.cadence !== undefined && v.cadence !== null) return null;
	return cfg.tiered;
}
function recipeEffCadence(cfg, v) { /* 配方有效 cadence(未设=随顶层; 顶层 tiered 时归一为 {kind:"tiered"}) */
	return (v && v.cadence !== undefined && v.cadence !== null) ? v.cadence : cfg.cadence;
}
function recipeSummary(r, tp) {
	const short = (s) => { const v = (s && typeof s === "object") ? String(s.model || "") : String(s || ""); return v.split("@")[0].split("/").pop(); };
	/* relay 配方: refs/aggregator 皆为死字段(运行时不读), 摘要必须说 relay 的真实语义,
	 * 否则 banner 会显示 "[→Flash] · F · …" 这种与实际执行完全无关的描述(2026-12-11 用户实锤)。 */
	if (r && r.relay && typeof r.relay === "object") {
		const rn = relayChainNormalize(r.relay);
		if (rn.ok) {
			/* 旧 2 段写法显示 ⇄(与既有 banner 一致); chain 形态用 → 串出全部段(多提供商组合时段数可 >2) */
			const legacy = !Array.isArray(r.relay.chain);
			const segs = rn.cfg.chain.map((s) => short(s.model) + "×" + s.turns).join(legacy ? " ⇄ " : " → ");
			return "[relay " + segs + "] · " + (rn.cfg.chain.length > 1 ? rn.cfg.chain.length + " 段按节拍轮换" : "单段固定模型")
				+ (rn.cfg.passReasoning ? " · 完整 reasoning 平移" : " · 不平移 reasoning") + " · refs/agg 不参与";
		}
	}
	const cad = cadLabel(r && r.cadence);
	const tiered = (cad === "tiered" && tp) ? tieredTag(tp) : "";
	return "[" + (r && Array.isArray(r.refs) ? r.refs.map(short).join("+") : "?") + "→" + short(r && r.aggregator) + "] · " + (r && r.mode ? r.mode : "F") + " · " + cad + tiered;
}
/* 配方拓扑标签(2026-12-12 用户裁定命名方案 A: **只改显示名, id/provider 全不动** ⇒ 老会话零影响)。
 * 【并发】N 路 refs 并行给建议(Promise.all) + agg 亲自执行 ⇒ 每步 N+1 次 LLM 请求; 靠 cadence 降频。
 * 【串行】relay chain 单一路径, 按段序轮换, 不扇出 refs ⇒ 每步 1 次请求; 靠切到便宜模型省钱。两层复用须分开: ①KV 前缀缓存按模型分桶各暖一次(跨模型不共享, 冷测/store:true+previous_response_id+prompt_cache_key/ec 传递四重确证), 生产配方 aggregator+seg1 两桶常热故切段 KV 命中; ②ec 加密推理内容跨模型传递共享 thinking(RUN1 铁证: Flash 带 M4 的 ec 读出推理密码==真值, 无 ec 答不出), 省重复推理=推理内容缓存复用。
 * 路数/段数是成本的主要变量, 故写进显示名(原摘要只有 refs→agg 名单, 看不出规模)。 */
function recipeTopology(r) {
	try {
		if (r && r.relay && typeof r.relay === "object") {
			const rn = relayChainNormalize(r.relay);
			if (rn.ok) return { kind: "串行", n: rn.cfg.chain.length, unit: "段", desc: "单一路径·每步 1 次请求·按段序轮换(KV 分桶各热+ec 跨模型共享 thinking)" };
		}
		const n = (r && Array.isArray(r.refs) ? r.refs.filter((x) => x && (typeof x === "string" ? x.trim() : (x.model && String(x.model).trim()))) : []).length;
		return { kind: "并发", n, unit: "路", desc: "refs 并行给建议 + agg 亲自执行·每步 " + (n + 1) + " 次请求(靠 cadence 降频)" };
	} catch { return { kind: "并发", n: 0, unit: "路", desc: "" }; }
}
function buildPseudoModels() {
	const cfg = loadConfig();
	const mk = (r, base) => { const tp = recipeTopology(r); return { provider: PSEUDO, name: "moa · " + tp.kind + tp.n + tp.unit + " · " + base, desc: "【" + tp.kind + "】" + tp.desc + " —— " + base }; };
	const d = mk({ refs: cfg.refs, aggregator: cfg.aggregator }, "default(默认配置)");
	const out = [
		{ provider: PSEUDO, id: "default", name: d.name, description: "默认配方: " + recipeSummary({ refs: cfg.refs, aggregator: cfg.aggregator, mode: cfg.mode || "F", cadence: cfg.cadence }, cfg.tiered) + " —— " + d.desc + "; 在 MoA-Native 控制台「默认配置」区编辑; /moaR /moaF 可临时覆盖模式", inputModalities: pseudoModsForSync(cfg, null) },
	];
	for (const [k, v] of Object.entries(cfg.recipes || {})) {
		if (PSEUDO_RESERVED.includes(k)) continue; /* 保留字冲突跳过(面板侧应提示避开) */
		/* v4.4.0 可见性修复: 「每轮用此配方」对节拍档说谎(节拍档非拍步=冻结复用, 并非每轮重扇);
		 * 节拍判定走 recipeTieredParams(含「未设 cadence → 继承顶层激活位」这一支, 与运行侧同语义)。 */
		const tp = recipeTieredParams(cfg, v);
		const isTiered = !!tp;
		const rhythm = isTiered ? "按节拍引擎跑(定调/巡检/冻结三态, 非拍步复用最近一拍)" : "每轮用此配方全套(模式/阵容/参数内含)";
		const t = mk(v, k);
		out.push({ provider: PSEUDO, id: k, name: t.name, description: "配方常驻: " + recipeSummary(Object.assign({}, v, { cadence: recipeEffCadence(cfg, v) }), tp) + " —— " + t.desc + " —— 选中=该会话" + rhythm, inputModalities: pseudoModsForSync(cfg, k) });
	}
	return out;
}
function pseudoResolved(provider, model) {
	const m = buildPseudoModels().find((x) => x.id === model);
	/* [实测 Fix] 声明全档 reasoning(efforts 每项必须 {id,name} 双字段, 少 name 报 INVALID_MODEL_REASONING):
	 * M3 注册后 effort 校验链被激活, 任何来源(agent options/persisted header/goal 驱动独立查询)
	 * 传入的 effort 都过校验——伪模型档位无意义, 拦截后换真实 aggregator 时重解析。 */
	const base = m || { provider: PSEUDO, id: String(model || "standard"), name: "moa · " + String(model || "standard"), description: "(表外配方名, 按面板配置执行)", inputModalities: pseudoModsForSync(loadConfig(), null) };
	return { ...base, provider, reasoning: { efforts: [
		{ id: "minimal", name: "Minimal" }, { id: "low", name: "Low" }, { id: "medium", name: "Medium" },
		{ id: "high", name: "High" }, { id: "max", name: "Max" },
	] } };
}
function pseudoFallbackStream(options) {
	return (async function* () {
		yield { type: "finish", reason: { kind: "error", failure: { code: "MOA_NATIVE_INTERCEPTOR_MISS", message: "moa-native adapter fallback: llm/stream 拦截器未接管(插件异常或被禁用?), 检查启动日志" } } };
	})();
}
/* ── §十九 v22-A: 伪模型 contextWindow 透传(修 GUI 上下文圈消失) ──
 * 因果链: 圈分母=request/context 事件的 contextWindow(agent-loop:1262 取 preparedCall.context.
 * contextWindow), 无值时 contextPressure 投影删分母 → 圈隐藏; 伪 adapter prepareCall 原不填
 * context。分子(agg 流 usage)一直在(拦截器逐 chunk 透传)。取值=生效配方 agg 真实模型窗口
 * (agg≡act): resolveModelInfo 实时目录优先(v10c: 正确方法名), 注册表 providers[].models[].
 * contextWindow 兜底; 两源皆无→undefined 不填(不硬编, dsh-llm:2123 校验要求正整数)。 */
function registryContextWindow(provider, model) {
	try {
		const reg = JSON.parse(readFileSync(MODEL_REGISTRY_PATH, "utf8"));
		const ent = (reg.providers || []).find((p) => p && p.id === provider);
		const m = ent && Array.isArray(ent.models) ? ent.models.find((x) => x && x.id === model) : null;
		const w = m && m.contextWindow;
		return (Number.isFinite(w) && w > 0) ? Math.floor(w) : undefined;
	} catch { return undefined; }
}
async function pseudoAggContextWindow(ctx, pseudoModel) {
	try {
		const cfg = loadConfig();
		const R = (cfg.recipes && cfg.recipes[pseudoModel]) || (cfg.recipe && cfg.recipes[cfg.recipe]) || null;
		const rnm = (R && R.relay && typeof R.relay === "object") ? relayChainNormalize(R.relay) : null; if (rnm && rnm.ok) { let best = 0; for (const sm of rnm.cfg.chain.map((s) => s.model)) { const cc = checkedResolve(sm, readSlots(), "relay"); if (cc.err) continue; try { const mm = await ctx.llm.resolveModelInfo(cc.ok.provider, cc.ok.model); const ww = mm && ((mm.context && mm.context.contextWindow !== void 0) ? mm.context.contextWindow : mm.contextWindow); if (Number.isFinite(ww) && ww > 0) best = Math.max(best, Math.floor(ww)); } catch { /* fallthrough 注册表兜底 */ } const wg = registryContextWindow(cc.ok.provider, cc.ok.model); if (Number.isFinite(wg) && wg > 0) best = Math.max(best, Math.floor(wg)); } return best > 0 ? best : undefined; } const c = checkedResolve(R ? R.aggregator : cfg.aggregator, readSlots(), "aggregator");
		if (c.err) return undefined;
		try {
			const m = await ctx.llm.resolveModelInfo(c.ok.provider, c.ok.model);
			const w = m && ((m.context && m.context.contextWindow !== void 0) ? m.context.contextWindow : m.contextWindow); /* Bug A: dsh-llm normalizeModelInfo 返回嵌套 context.contextWindow, 扁平兜底兼容 */
			if (Number.isFinite(w) && w > 0) return Math.floor(w);
		} catch { /* fallthrough 注册表兜底 */ }
		return registryContextWindow(c.ok.provider, c.ok.model);
	} catch { return undefined; }
}
function makePseudoAdapter(ctx) {
	return {
		providerInfo(provider) { return { id: provider, name: "moa" }; }, /* 2026-12-12 用户裁定: provider 显示名简化为 moa(id 不变 ⇒ 老会话零影响) */
		providerRetryPolicy() { return undefined; },
		/* v25.1 审计修复: dsh-llm 对 adapter 硬调用 imageRequest*(带图请求路径), 普通对象无基类默认实现,
		 * 缺方法=TypeError。镜像官方 Adapter 基类默认: 定价无=undefined, target 原样透传。 */
		imageRequestPricing() { return undefined; },
		imageRequestTarget(_provider, _model, image) { return image; },
		listModels() { return Promise.resolve(buildPseudoModels().map((m) => ({ ...m }))); },
		async resolveModel(provider, model) {
			const resolved = Object.assign(pseudoResolved(provider, model), await pseudoCapabilityFields(ctx, model));
			const win = await pseudoAggContextWindow(ctx, model); /* v22-A2: 目录条目同源 window */
			/* §二十八: 模态异步新鲜(快照刷新后重算), 覆盖同步形态的保守值 */
			const mods = await pseudoModsAsync(ctx, model);
			return { ...resolved, inputModalities: mods, ...(win ? { context: { contextWindow: win } } : {}) };
		},
		async prepareCall(provider, model) {
			const resolved = Object.assign(pseudoResolved(provider, model), await pseudoCapabilityFields(ctx, model));
			/* §十九 v22-A: contextWindow=生效配方 agg 真实模型窗口; 请求侧链 preparedCall.context.
			 * contextWindow → agent-loop:1262 → request/context → contextPressure 分母 → GUI 圈。 */
			const win = await pseudoAggContextWindow(ctx, model);
			if (win) console.log("[moa-native] prepareCall: " + provider + "/" + model + " contextWindow=" + win + "(agg 口径)");
			else if (!__pseudoWinWarned.has(provider + "/" + model)) { __pseudoWinWarned.add(provider + "/" + model); console.error("[moa-native] prepareCall: " + provider + "/" + model + " contextWindow 未解析(agg 两源皆无)——GUI 上下文圈将不显示(一次性告警)"); }
			/* v22-A2(2026-10-26 会话 fa451c54 实证修正): context 必须挂在 model 对象内——
			 * dsh-llm prepareCall→normalizeModelInfo 只读 adapterCall.model.context, 顶层 context 被无视 */
			/* §二十八: 模态同挂 model 对象(异步新鲜); read_image 闸(dsh-acp:68)经 resolveModelInfo→resolveModel 消费此值 */
			const mods = await pseudoModsAsync(ctx, model);
			return { model: { ...resolved, inputModalities: mods, ...(win ? { context: { contextWindow: win } } : {}) }, stream: (options) => pseudoFallbackStream(options) };
		},
		stream(options) { return pseudoFallbackStream(options); },
	};
}

// ── M4: mirror 模式缓存实测 v2(场景化测试矩阵) ────────────────────────
// 场景(作用于 refs 侧; agg 永远主会话视角=全量+guidance 尾巴, 作跨场景对照):
//   mirror      baseline: 全量历史+固定尾部提示
//   compact     compactAt 轮后历史替换为摘要(模拟会话压缩) → 观察前缀分叉失效与恢复
//   tail-rotate 尾部提示每轮变化(模拟 refs guidance 内容轮换) → 验证易变内容尾置的缓存友好性
//   trimmed     refs 历史裁剪至尾部 4000 tok 窗口(滑动) → mirror vs trimmed 双模式对照(M4 决策数据)
const PROBE_SYS = "你是一个严谨的代码审查助手, 负责审查一个数据分析管线的正确性。\n背景: 管线处理 RNA-seq 计数矩阵, 步骤包括质控过滤/归一化/差异表达/通路富集。\n你必须: ①指出统计方法选择的隐患 ②检查多重检验校正 ③注意样本量与功效 ④用中文回答。\n格式: 分点列出, 每点附严重度与修改建议。\n" + "审查基准: ".padEnd(400, "数据完整性、批次效应、离群样本、分布假设、效应量方向、置信区间覆盖、可复现性、种子固定、缺失值策略、对照选择、协变量混杂、收敛诊断、共线性、过拟合、报告透明度。");
const PROBE_TOOLS = [
	{ name: "run_r_script", description: "执行一段 R 代码并返回 stdout", parameters: { type: "object", properties: { code: { type: "string" }, timeout: { type: "number" } }, required: ["code"] } },
	{ name: "read_matrix", description: "读取计数矩阵维度/列名/前 N 行", parameters: { type: "object", properties: { path: { type: "string" }, rows: { type: "number" } }, required: ["path"] } },
	{ name: "search_docs", description: "在方法论文档中检索关键词", parameters: { type: "object", properties: { query: { type: "string" }, top_k: { type: "number" } }, required: ["query"] } },
];
const PROBE_TOPICS = [
	["size factor 估计", "极端文库大小差异下 type='ratio' 不稳健"],
	["log2 计数转换", "忽略均值-方差关系与伪计数偏倚"],
	["富集检验选择", "硬截断丢排序信息, 基因集重叠未校正"],
	["批次效应处理", "limma 批次校正与 DESeq2 design 阵混用风险"],
	["多重检验校正", "BH 与 q-value 报告口径不一致"],
	["离群样本判定", "PCA 与样本距离阈值未预先声明"],
	["效应量方向", "log2FC 与显著性方向矛盾时未复核"],
	["置信区间覆盖", "Wald 区间在小样本下覆盖率不足"],
	["种子固定", "resampling 类方法 seed 未集中管理"],
	["缺失值策略", "低计数过滤阈值与文献 CPM 口径混用"],
	["协变量混杂", "性别/批次/文库大小共线性未检查"],
	["收敛诊断", "iterate 型估计未报收敛轮数"],
	["共线性", "design 阵秩亏风险"],
	["过拟合", "小样本高维建模未交叉验证"],
	["报告透明度", "参数版本与运行环境未归档"],
];
const PROBE_SEVS = ["高", "中", "中高", "低"];
/* 确定性生成 n 轮(可复现, 不依赖随机); 每轮 QA ~200 tok, 30 轮历史 ~6k tok
 * 使 trimmed 4000 窗口场景有充分区分度 */
function genProbeTurns(n) {
	const turns = [];
	for (let i = 0; i < n; i++) {
		const [topic, risk] = PROBE_TOPICS[i % PROBE_TOPICS.length];
		const round = Math.floor(i / PROBE_TOPICS.length) + 1;
		const samples = 6 + ((i * 7) % 18);
		const fold = 2 + ((i * 3) % 12);
		const genes = 500 + ((i * 137) % 4000);
		const q = "审查点 " + (i + 1) + "(" + (round === 1 ? "首轮" : "第" + round + "轮复核") + "): 关于" + topic + "——当前管线用 " + samples + " 个样本、" + genes + " 个基因, 差异阈值 " + fold + " 倍。已知风险: " + risk + "。请评估该风险在本配置下的实际影响, 给出修改建议与严重度评级, 并说明若维持现状结论稳健性会受多大影响。";
		const a = "(意见 审查点" + (i + 1) + ") " + risk + "; 在 " + samples + " 样本/" + genes + " 基因/" + fold + " 倍阈值配置下建议: ①预先声明判定标准 ②补充敏感性分析 ③报告效应量与置信区间。严重度: " + PROBE_SEVS[i % PROBE_SEVS.length] + "。维持现状则结论稳健性下降约 " + (10 + ((i * 11) % 40)) + "%。";
		turns.push({ q, a });
	}
	return turns;
}
const approxTok = (msg) => Math.ceil(JSON.stringify(msg.content).length / 1.4); /* 中文主导校准(1 字≈1 tok); ÷2.2 曾致 30 轮估 ~3600 恒低于 4000 线, trimmed 裁剪从未触发(实跑 read 涨至 5568 实锤) */
async function probeCall(llm, provider, model, opts) {
	let usage = null, text = "", finish = null;
	const base = { provider, model, ...opts, maxTokens: 300 };
	let resolved = base;
	try { resolved = { ...base, ...(await llm.resolveCallConfig(base)) }; } catch { resolved = base; }
	for await (const c of llm.stream(resolved)) {
		if (c.type === "text-delta") text += c.text;
		else if (c.type === "usage") usage = c.usage;
		else if (c.type === "finish") finish = c.reason;
	}
	return { usage, text: text.slice(0, 150), finish: finish?.kind };
}
async function runCacheProbe(llm, opt = {}) {
	const turns = Math.min(Math.max(opt.turns || 5, 1), 40);
	const scenario = opt.scenario || "mirror";
	const compactAt = Math.min(Math.max(opt.compactAt || Math.floor(turns / 2), 1), turns - 1);
	const trimBudget = Math.max(opt.trimBudget || 4000, 200);
	const ROSTER = [
		{ tag: "ref1/agg", provider: "zai-coding-cn", model: "glm-5.3-Flash" },
		{ tag: "ref2", provider: "qwen-token-plan-openai", model: "qwen3.8-flash" },
		{ tag: "ref3", provider: "minimax-cn-direct", model: "MiniMax-M3.1-Flash" },
	];
	const TURNS = genProbeTurns(turns);
	const rows = [];
	const events = [];
	/* 契约对齐 dsh-moa callModel(生产验证形态): ①system 走顶层 system 字段;
	 * ②content 一律 parts 数组 [{type:"text",text}]; ③assistant 必带 source。 */
	const mkUser = (text) => ({ role: "user", content: [{ type: "text", text }] });
	const mkAssist = (text) => ({ role: "assistant", content: [{ type: "text", text }], source: { kind: "model", provider: "moa-native-refs", model: "text" } });
	/* trimmed 场景: refs 历史裁剪(保留首条+尾部累计 ≤trimBudget 滑动窗口, 对齐裁剪器语义) */
	const trimWindow = (hist) => {
		if (scenario !== "trimmed") return hist;
		let acc = 0, cut = 0;
		for (let i = hist.length - 1; i >= 1; i--) { acc += approxTok(hist[i]); if (acc > trimBudget) { cut = i + 1; break; } }
		return cut <= 1 ? hist : [hist[0], ...hist.slice(cut)];
	};
	const history = [];
	console.log("[moa-native/probe] 场景=" + scenario + " turns=" + turns + (scenario === "compact" ? " compactAt=" + compactAt : "") + (scenario === "trimmed" ? " trimBudget=" + trimBudget : "") + " (refs 侧场景, agg 恒全量)");
	for (let t = 0; t < TURNS.length; t++) {
		if (scenario === "compact" && t === compactAt && history.length) {
			const done = TURNS.slice(0, t).map((x, i) => "#" + (i + 1) + PROBE_TOPICS[i % PROBE_TOPICS.length][0]).join("; ");
			history.length = 0;
			history.push(mkUser("[会话压缩摘要] 此前 " + t + " 轮审查已覆盖: " + done + "。全部意见已归档, 共识与分歧已提炼, 后续审查围绕新要点展开, 已有结论不再重复展开。当前管线配置与审查基准维持不变。"));
			events.push({ turn: t + 1, kind: "COMPACT", note: "历史替换为摘要消息, 前缀树自此分叉" });
			console.log("[moa-native/probe] === COMPACT 事件 @turn" + (t + 1) + "(历史 " + t + " 轮 → 单条摘要) ===");
		}
		const { q, a } = TURNS[t];
		const tail = mkUser(q);
		const t0 = Date.now();
		/* 尾部提示: tail-rotate 场景每轮变化(模拟 guidance 内容轮换; 真实形态=refs 输出天然不同) */
		const mirrorHint = scenario === "tail-rotate"
			? mkUser("(参考请求 #" + (t + 1) + ": 直接给出你对当前问题的独立分析, 勿调用工具。本轮参考盐值 " + ((t * 7919) % 10000) + ", 焦点侧重 " + PROBE_TOPICS[t % PROBE_TOPICS.length][0] + ", 变体 " + ((t * 31) % 97) + ")")
			: mkUser("(参考请求: 直接给出你对当前问题的独立分析, 勿调用工具)");
		const refHist = trimWindow(history);
		const outs = await Promise.all(ROSTER.map(async (r) => {
			try {
				return { tag: r.tag, ...(await probeCall(llm, r.provider, r.model, { system: PROBE_SYS, messages: [...refHist, tail, mirrorHint], tools: PROBE_TOOLS })) };
			} catch (e) { return { tag: r.tag, error: errText(e).slice(0, 200) }; }
		}));
		const guidance = outs.map((o) => "[" + o.tag + "] " + (o.text || o.error || "")).join("\n");
		let agg = { usage: null, finish: "skipped" };
		/* agg = 主会话视角: compact 场景主会话历史同样被压缩; trimmed 只作用于 refs;
		 * guidance 尾巴天然每轮不同(refs 输出) */
		const aggHist = scenario === "trimmed" ? history : refHist;
		try { agg = await probeCall(llm, ROSTER[0].provider, ROSTER[0].model, { system: PROBE_SYS, messages: [...aggHist, tail, mkUser("各路意见:\n" + guidance + "\n\n综合以上给出最终回答。")], tools: PROBE_TOOLS }); } catch (e) { agg = { usage: null, error: errText(e).slice(0, 200) }; }
		for (const o of [...outs, { tag: "agg(=ref1)", ...agg }]) {
			const u = o.usage || {};
			rows.push({ turn: t + 1, tag: o.tag, input: u.inputTokens ?? null, cacheRead: u.cacheReadTokens ?? null, cacheWrite: u.cacheWriteTokens ?? null, output: u.outputTokens ?? null, finish: o.finish || o.error?.slice(0, 40) });
			console.log("[moa-native/probe] turn" + (t + 1) + " " + o.tag + " in=" + (u.inputTokens ?? "-") + " read=" + (u.cacheReadTokens ?? "-") + " write=" + (u.cacheWriteTokens ?? "-") + " (" + (Date.now() - t0) + "ms)");
		}
		history.push(tail, mkAssist(a));
	}
	const byTag = {};
	for (const r of rows) {
		byTag[r.tag] = byTag[r.tag] || { in: 0, read: 0, write: 0, turns: [], errors: [], hits: [] };
		if (r.error) byTag[r.tag].errors.push("t" + r.turn + " " + r.error);
		if (r.turn > 1) { byTag[r.tag].in += r.input || 0; byTag[r.tag].read += r.cacheRead || 0; byTag[r.tag].write += r.cacheWrite || 0; }
		const tot = (r.input || 0) + (r.cacheRead || 0);
		byTag[r.tag].turns.push("t" + r.turn + ":" + (r.input ?? "?") + "r" + (r.cacheRead ?? "?"));
		byTag[r.tag].hits.push(tot > 0 ? Math.round(100 * (r.cacheRead || 0) / tot) : null);
	}
	const summary = Object.fromEntries(Object.entries(byTag).map(([k, v]) => [k, {
		hitRate: v.in + v.read > 0 ? +(100 * v.read / (v.read + v.in)).toFixed(1) : null,
		uncachedIn: v.in, cacheRead: v.read, cacheWrite: v.write, perTurn: v.turns, hitSeq: v.hits,
		...(v.errors.length ? { errors: v.errors } : {}),
	}]));
	console.log("[moa-native/probe] ===== 命中率汇总(t2 起, scenario=" + scenario + ") =====");
	for (const [k, v] of Object.entries(summary)) console.log("[moa-native/probe] " + k + " " + v.hitRate + "% (uncached=" + v.uncachedIn + " read=" + v.cacheRead + " write=" + v.cacheWrite + ")");
	/* 落盘(mirror-probe-runs/<scenario>-<ts>.json, 全量 rows+events+summary) */
	let outFile = null;
	try {
		const outDir = join(homedir(), ".dsh", "mirror-probe-runs");
		mkdirSync(outDir, { recursive: true });
		const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
		outFile = join(outDir, scenario + "-" + ts + ".json");
		writeFileSync(outFile, JSON.stringify({ meta: { ran_at: new Date().toISOString(), scenario, turns, compactAt, trimBudget, roster: ROSTER, events }, summary, rows }, null, 2), "utf8");
		console.log("[moa-native/probe] 报告落盘: " + outFile);
	} catch (e) { console.error("[moa-native/probe] 落盘失败(结果仅随工具返回): " + errText(e)); }
	return JSON.stringify({ summary, events, report_file: outFile });
}

// ── 插件主体 ──
function apply(ctx) {
	/* v4.5.3: profile 感知——dsh 启动的 profile 挂 ctx.profileContext(dir=当前 profile 目录)。
	 * 有则把配置重指到该 profile 独立文件(桌面 desktop 与生产 web 从此各持各的配置);
	 * 无该字段(旧版宿主/非 dsh 组合)=回落模块加载时的 web 路径, 行为与 4.5.2 一致。 */
	if (ctx && ctx.profileContext && typeof ctx.profileContext.dir === "string" && ctx.profileContext.dir) {
		NATIVE_CONFIG_PATH = join(ctx.profileContext.dir, "moa-native.config.json");
		console.log("[moa-native] 配置随 profile 解析: " + NATIVE_CONFIG_PATH + " (profile=" + (ctx.profileContext.name || "?") + ")");
	}
	const fanoutCache = new Map(); // key → {text, ts}
	const pendingMoa = new WeakMap(); // Agent → turn(标记该 turn 是 MoA 轮)

	// ① agent/pre-step: /moa 前缀检测+剥除(唯一能看/改 messages 的点)
	// ⚠ 0.2.2-rc.1 轨: 路由不再在这里或 agent/request 里改, 而是**把伪路由写成 selection**。
	//   本监听器保留两职: (a) 剥除 /moa 前缀; (b) 打标 pendingMoa(供 rc.3 轨的 agent/request 用)。
	//   rc.1 轨真正的路由设置在下面的 agent/inbox/claimed 监听器(更早, 早于 selection 固化)。
	const offPreStep = ctx.on("agent/pre-step", async (payload, next) => {
		try {
			/* 【本层职责】剥除 /moa 前缀 + 打标 pendingMoa(供 agent/request 用)。
			 * 【为何不做 messages 注入】buildRequest 的 messages 来源是 `session.deriveMessages()`
			 *   (会话历史), **不是** pre-step 返回的 decision.messages(dsh-agent-loop/lib/index.js:1099);
			 *   decision.messages 只被用于判长度与挑 runtime-context 落库 ⇒ pre-step 改的 messages
			 *   不进 provider 请求。请求级注入只能经 llm/stream 拦截器(那层唯一能改发往 provider 的 messages)。 */
			const msgs = payload && payload.messages;
			if (!Array.isArray(msgs)) return next();
			for (let i = 0; i < msgs.length; i++) {
				const m = msgs[i];
				if (!m || m.role !== "user") continue;
				const raw = typeof m.content === "string" ? m.content : flattenText(m.content);
				const mt = MOA_PREFIX.exec(raw.trimStart());
				if (!mt) continue;
				const mode = mt[1] === "R" ? "R" : mt[1] === "F" ? "F" : null; // null=按面板默认
				let content;
				if (typeof m.content === "string") {
					content = raw.trimStart().replace(MOA_PREFIX, "").trim() || ".";
				} else {
					// parts 形态: 只改第一个 text part
					content = m.content.map((p, idx) => (idx === 0 && p && p.type === "text" && typeof p.text === "string")
						? { ...p, text: (p.text.trimStart().replace(MOA_PREFIX, "").trim()) || "." } : p);
				}
				const out = msgs.slice();
				out[i] = { ...m, content };
				pendingMoa.set(payload.agent, { turn: payload.turn, mode });
				log(null, "info", "/moa" + (mt[1] || "") + " 前缀命中(turn " + payload.turn + ", mode=" + (mode || "默认") + "), 已剥除并标记 MoA 轮", payload.agent && payload.agent.id);
				/* v25.1 审计修复: 走 next() 保 waterfall 默认注入(runtimeContext project 等)与下游监听器,
				 * 再在其结果上剥除 /moa 前缀——旧直接短路 {kind:"enter"} 丢失默认 fallback 注入的消息
				 * (官方 agent-loop preStep 默认 fallback 负责 runtimeContext 注入)。 */
				try {
					const d = await next();
					if (d && Array.isArray(d.messages) && d.messages.length) {
						const out2 = d.messages.slice();
						for (let j = 0; j < out2.length; j++) {
							const m2 = out2[j];
							if (!m2 || m2.role !== "user") continue;
							const raw2 = typeof m2.content === "string" ? m2.content : flattenText(m2.content);
							if (!raw2 || !raw2.trimStart().match(MOA_PREFIX)) continue;
							out2[j] = { ...m2, content: (typeof m2.content === "string")
								? (raw2.trimStart().replace(MOA_PREFIX, "").trim() || ".")
								: m2.content.map((p, idx2) => (idx2 === 0 && p && p.type === "text" && typeof p.text === "string") ? { ...p, text: (p.text.trimStart().replace(MOA_PREFIX, "").trim() || ".") } : p) };
							break;
						}
						return { ...d, messages: out2 };
					}
				} catch (e) { log(null, "error", "pre-step next() 异常(回落直接 enter): " + errText(e), payload.agent && payload.agent.id); }
				return { kind: "enter", messages: out };
			}
		} catch (e) { log(null, "error", "pre-step 异常(放行): " + errText(e), payload.agent && payload.agent.id); }
		return next();
	});

	// ── ①-b agent/inbox/claimed: 0.2.2-rc.1 轨的伪路由落点 ────────────────
	// 官方 agent-loop 的 claim() 在 preStep 内发射本事件(:106-109), 且**早于**同函数
	// 里 :671 的 `const selection = this.model.current()` ⇒ 在此同步写 selection, :671 立刻读到。
	// 载荷 = {message, turn, agent}: agent 由 dsh-agent 的 agentEvents.fused() 注入(:359-362)。
	// ⚠ 无重入风险: 本事件走 dispatch.emit(纯事件派发, 不碰 session.append) ⇒
	//   不在 dsh-session 的 `appending` 守卫区间内(dsh-session/lib/index.js:1580/1591/1601/1603)
	//   ⇒ 监听器内调 agent.model.select() → session.append('model/selection') 不会被拦。
	// ⚠ 投影同步更新: session.append 同步 commit(dsh-session:1536-1545, :1599/:1601) ⇒
	//   session/event 观察者同步跑 ⇒ session-projection 的 eager drive(:79-81)同步 fold
	//   ⇒ modelSelection 投影的 pending 立即更新 ⇒ :671 的 current() 读到新值。
	//
	// ⚠ 粘住问题(必须处理): request/header 事件会把「匹配的 pending」退休, 但 lastUsed
	//   保留该路由(dsh-agent/lib/types/model-selection.js:56-59) ⇒ current() = pending ?? lastUsed
	//   ⇒ 伪路由会成为 lastUsed ⇒ **后续每一个普通 step 都会读到伪路由**(与 rc.3「仅该 turn
	//   是 MoA 轮」不符)。故每个 step 前都要把 selection 设回真路由。
	// ⚠ 真路由从哪来: agent.options 是**创建时快照**(agent-loop:539 赋值后无写入) ⇒ 用户 GUI
	//   后改选的路由不在里面 ⇒ 不能用它复位(会把用户选择覆盖回旧路由)。
	//   合法来源只有两处: ① 宿主投影的 lastUsed(但可能是伪路由) ② 插件自己记。
	//   ⇒ 取 ②: 插件监听「用户改选」入口, 自行记账。宿主唯一的用户改选入口是
	//   `session/selectModel` RPC(dsh-api-session-controller:704-727) ⇒ 但插件拿不到该 RPC。
	//   ⇒ 故用「agent/model.current() 的**真路由快照**」: 每次读到非伪路由的 current() 时记下来。
	const offClaimed = ctx.on("agent/inbox/claimed", (payload) => {
		try {
			const agent = payload && payload.agent;
			/* 轨道判据: 能力检测 + 逃生舱(route_track 配置, 独立 mtime 缓存热读)。
			 * 两条轨互斥, 必须用**同一判据**, 否则会出现「rc.1 轨只写 selection 不复位」
			 * 或「rc.3 轨误写 selection」的半吊子状态。 */
			if (!useSelectionTrack(agent)) return; // rc.3 轨: 走下面的 agent/request 旧逻辑
			const m = payload.message;
			if (!m || m.role !== "user") return;
			const raw = typeof m.content === "string" ? m.content : flattenText(m.content);
			const cur = agent.model.current();
			if (!raw || !raw.trimStart().match(MOA_PREFIX)) {
				// 非 MoA 轮: 把 selection 从可能残留的伪路由复位回 **MoA 轮之前的选择**。
				// 复位目标 = preMoaSelection 账本(可能是真路由, 也可能是 GUI 常驻的配方伪路由)
				// ⇒ 两种用户用法都能正确回到原语义(见 preMoaSelection 注释)。
				// ⚠ 仅当当前确实是**本插件写的**伪路由时才复位:
				//   否则会覆盖用户刚做的改选; 且 GUI 常驻配方场景下当前伪路由是**用户自己选的**
				//   (不是残留) ⇒ 复位会破坏常驻语义(见 moaForcedPseudo 注释)。
				const forced = moaForcedPseudo.get(agent);
				const back = preMoaSelection.get(agent);
				/* ⚠ 四重判据, 缺一即破坏用户语义:
				 *   ① back 有账本(=MoA 轮之前确有真路由选择)
				 *   ② forced 有记录(=本插件确实写过伪路由; GUI 常驻配方场景下没有 ⇒ 不复位)
				 *   ③ 当前确是伪路由
				 *   ④ 当前伪模型名 == 本插件写入的那个(=不是用户中途改选的别的配方)
				 * ⚠ turn 边界: 同 turn 内用户追加消息(非 /moa)也会触发 claimed ⇒ 无 turn 判据会误复位,
				 *   中断进行中的 MoA turn(rc.3 轨不会: pendingMoa 按 turn 匹配 ⇒ 同 turn 继续改写伪路由)。 */
				const sameTurn = !!forced && forced.turn === payload.turn;
				/* ⚠ 可观测性(2026-11-05 实测补): 区分「已复位」与「无需复位」。
				 *   实测现象: rc.1 轨下跨 turn 的普通消息**看不到**复位日志, 但投影里
				 *   lastUsed 已是真路由 ⇒ 结论: 那时 current() 本身已是真路由(宿主在续会话/
				 *   新 turn 时用默认模型覆盖了 selection)⇒ **无需**复位 ⇒ 不写 model/selection。
				 *   ⇒ 若日志只打「写了 selection」那一种, 会让人误以为复位没生效。
				 *   ⚠ 判据 ③ 失败(当前不是伪路由)时**只记不写**, 绝不覆盖用户/宿主的路由。 */
				const needReset = !!(back && !sameTurn && forced && cur && cur.provider === PSEUDO && cur.model === forced.model);
				if (needReset) {
					agent.model.select(back);
					moaForcedPseudo.delete(agent);
					preMoaSelection.delete(agent);
					log(null, "info", "rc.1 轨: selection 复位回 MoA 前选择 " + back.provider + "/" + back.model, agent.id);
				} else if (forced && cur && cur.provider === PSEUDO && cur.model === forced.model && sameTurn) {
					/* 同 turn 内用户追加消息 ⇒ **不**复位(保持 MoA 轮语义, 与 rc.3 轨一致)。 */
					log(null, "info", "rc.1 轨: 同 turn 追加消息 ⇒ 保持伪路由(不复位, 与 rc.3 轨语义一致)", agent.id);
				}
				return;
			}
			const mt = MOA_PREFIX.exec(raw.trimStart());
			if (!mt) return;
			const mode = mt[1] === "R" ? "R" : mt[1] === "F" ? "F" : null; // null=按面板默认
			const pseudoModel = mode === "R" ? "ref" : mode === "F" ? "full" : "standard";
			// ⚠ 配方识别: GUI 常驻选配方时, 用户选的配方名才是 options.model ⇒ :1810 的
			//   `cfg.recipes[options.model]` 命中该配方。本行写 standard/ref/full 时 R=null
			//   ⇒ 回落顶层 refs/aggregator(与今天 /moa 前缀路径完全一致)。
			// ⚠ effort: 伪模型**声明了全档 reasoning**(pseudoResolved :1538-1541) ⇒ effort 校验能过
			//   ⇒ 这里可以带上用户当前的 effort(不剥)。反之则须像旧路径那样 delete 掉。
			// ⚠ 记账: 覆盖前先记住「MoA 轮之前的选择」⇒ 供后续非 MoA 轮复位。
			// ⚠ 但**不能**把常驻配方的伪路由记进去: 那种情况下「MoA 轮之前的选择」就是
			//   用户自己选的常驻配方(仍是伪路由)⇒ 记进去等于没记, 且复位判据会失效。
			//   ⇒ 只在当前是**真路由**时记账(常驻配方场景由 moaForcedPseudo 守卫自然跳过复位)。
			if (cur && cur.provider !== PSEUDO) {
				preMoaSelection.set(agent, cur.reasoningEffort === undefined
					? { provider: cur.provider, model: cur.model }
					: { provider: cur.provider, model: cur.model, reasoningEffort: cur.reasoningEffort });
			}
			const eff = cur && cur.provider !== PSEUDO ? cur.reasoningEffort : undefined;
			agent.model.select(eff === undefined
				? { provider: PSEUDO, model: pseudoModel }
				: { provider: PSEUDO, model: pseudoModel, reasoningEffort: eff });
			moaForcedPseudo.set(agent, { model: pseudoModel, turn: payload.turn });
			log(null, "info", "rc.1 轨: selection ← 伪路由 " + PSEUDO + "/" + pseudoModel + " (turn " + payload.turn + ", mode=" + (mode || "默认") + ")", agent.id);
		} catch (e) {
			log(null, "error", "inbox/claimed 异常(不阻断): " + errText(e), payload.agent && payload.agent.id);
		}
	});

	// ② agent/request: 查标记改路由(同 turn 每次请求都改; llm/stream 侧靠指纹缓存区分)
	// ⚠ 0.2.2-rc.1 轨: 宿主在 prepareRequest 后硬断言「proposedConfig 不得与 selection 不同」
	//   (dsh-agent-loop/lib/index.js:1000-1001) ⇒ 本段在 rc.1 会抛错崩 turn。
	//   ⇒ rc.1 轨跳过改写(路由已由 inbox/claimed 写成 selection); rc.3 轨保持原逻辑逐字不动。
	const offRequest = ctx.on("agent/request", async (payload, next) => {
		const base = await next();
		try {
			/* 轨道判据(与上面 inbox/claimed **同一判据**: 能力检测 + route_track 逃生舱)。
			 * rc.1 轨不改路由(改则崩 turn); rc.3 轨走下面的改写逻辑(逐字不动)。
			 * ⚠ payload.agent 确实存在: agent-loop 的 this.dispatch = agentEvents(loopCtx, this)
			 *   (dsh-agent-loop:542) ⇒ agentEvents.fused 注入 agent(dsh-agent:359-362) ⇒
			 *   本守卫在 rc.1 上必然生效(不是"可能拿到 undefined"的乐观假设)。 */
			if (useSelectionTrack(payload.agent)) return base;
			const mark = pendingMoa.get(payload.agent);
			if (!mark || mark.turn !== payload.turn) return base;
			if (!base || typeof base !== "object") return base;
			/* mode → 伪 model: R=ref / F=full / null(默认)=standard */
			const pseudoModel = mark.mode === "R" ? "ref" : mark.mode === "F" ? "full" : "standard";
			/* [历史实测 Fix] 伪路由剥 reasoningEffort(rc.3 轨旧逻辑, **本行保持逐字不动**)。
			 * ⚠ 原因注释已过期, 以 pseudoResolved 为准: 伪模型**现已声明全档** reasoning
			 *   (minimal/low/medium/high/max) ⇒ effort 校验本身能过, 不再是 UNSUPPORTED 硬炸。
			 *   ⚠ 但本行仍剥 effort = 双保险: ①拦截后 forward 按 agg 槽位 effort 重解析, 不丢失
			 *   ②rc.1 轨断言比较 effort(两侧恒等, 见 model-fallback 同款订正注)⇒ 少一个变量少一分风险。 */
			const rewritten = { ...base, provider: PSEUDO, model: pseudoModel };
			delete rewritten.reasoningEffort;
			log(null, "info", "agent/request 改写路由 → " + PSEUDO + "/" + pseudoModel + " (turn " + payload.turn + ")", payload.agent && payload.agent.id);
			return rewritten;
		} catch (e) {
			log(null, "error", "request 异常(放行原配置): " + errText(e), payload.agent && payload.agent.id);
			return base;
		}
	});

	// ③ llm/stream: 条件拦截主链路
	// ⚠ cordis waterfall 同步返回 listener 返回值, llm/stream 消费端不 await(agent/request 会 await, 两者不同)——
	//    listener 必须同步返回 AsyncIterable: 拦截主体放 async generator(消费端开始迭代时才执行)。
	//    若写成 async listener, 连"放行 next()"都会被包成 Promise, 污染全进程所有 llm.stream 调用(headless 实测炸点)。
	const offStream = ctx.on("llm/stream", (options, next) => {
		try {
			if (!options || options.provider !== PSEUDO) return next();
			if (!Array.isArray(options.messages) || !options.messages.length) return next(); // 防御: 理论不可达(空 messages 不进模型)
			const cfg = loadConfig();
			const slots = readSlots();
			/* M4.3 配置即模型: options.model=配方名(用户 provider 页手选常驻)优先;
			 * 否则面板选定 cfg.recipe; 都无→直配。ref/full 为兼容遗留的直配模式入口。 */
			const modelIsRecipe = cfg.recipes && cfg.recipes[options.model] ? options.model : null;
			const R = (modelIsRecipe && cfg.recipes[modelIsRecipe]) || (cfg.recipe && cfg.recipes[cfg.recipe]) || null;
			const recipeUsed = modelIsRecipe || (R ? cfg.recipe : null);
			const effRefs = R ? R.refs : cfg.refs;
			const effAgg = R ? R.aggregator : cfg.aggregator;
			/* §十七 v20: agg 注入(纪律段)有效值——配方覆盖 > 顶层默认 */
			const effAggInjName = (R && typeof R.aggInjection === "string" && R.aggInjection) ? R.aggInjection : (cfg.aggInjection || AGG_INJ_DEFAULT_NAME);
			/* M4: 有效模式优先级——伪 model 显式(ref/full, /moaR//moaF) > 配方 mode 绑定 > 面板默认 cfg.mode > F 兜底(2026-10-24 15:30 用户裁定默认 full) */
			const explicitMode = options.model === "ref" ? "R" : options.model === "full" ? "F" : null;
			const mode = explicitMode || (R && R.mode) || cfg.mode || "F";
			/* 配方参数透传(cadence 形态归一: 与 config 同解析规则) */
			let effCadence = cfg.cadence;
			if (R && R.cadence !== undefined) {
				if (R.cadence === "per_iteration") effCadence = { kind: "every", n: 0 }; /* v25.2: per_iteration≡n:0 */
				else if (R.cadence && typeof R.cadence === "object" && Number.isFinite(R.cadence.every_n) && R.cadence.every_n >= 0) effCadence = { kind: "every", n: Math.min(EVERY_N_MAX, Math.floor(R.cadence.every_n)) };
				else if (R.cadence === "tiered") effCadence = { kind: "tiered" }; /* 验证期修复: 配方级 tiered 原跌回 user_turn——配方选节拍=全局 cadence_tiered 参数生效 */
				else effCadence = { kind: "user_turn" };
			}
			const effSettle = (R && Number.isFinite(R.settle_ms)) ? R.settle_ms : cfg.settle_ms;
			const effMaxTok = (R && R.reference_max_tokens !== undefined) ? R.reference_max_tokens : cfg.reference_max_tokens;
			const effDebug = (R && R.debug !== undefined) ? R.debug : cfg.debug;
			const E = { ...cfg, cadence: effCadence, tiered: recipeTieredParams(cfg, R), settle_ms: effSettle, reference_max_tokens: effMaxTok, debug: effDebug }; /* v4.4.0: E.tiered 统一走 recipeTieredParams(配方私属表优先于全局; 原内联三支与其重复且漏私属表位) + 无参数表时按缺省点亮(原静默熄火退化 user_turn); 配方显式旧档 cadence(非 tiered)→null; 未设=随顶层激活位 */
			/* M4.2 层4: disabled_models 引用告警(不阻断; 阵容是显式决策, 只提示) */
			const disWarn = (r, what) => { if (r && cfg.disabledModels.includes(r.provider + "/" + r.model)) log(cfg, "error", what + " 引用了已禁用模型 " + r.provider + "/" + r.model + "(disabled_models)——fail-loud 继续执行, 请检查面板开关", options.sessionId); };
			const aggC = checkedResolve(effAgg, slots, "aggregator");
			disWarn(aggC.ok, "aggregator");
			if (aggC.err) { log(cfg, "error", aggC.err + " → 放行(伪路由无 adapter 将报 NO_ADAPTER, 请修配置)", options.sessionId); return next(); }
			const agg = aggC.ok;
			/* [盲审 Fix1] purpose 辅助调用(compaction/session-title)不走 MoA 但也不能放行到伪 adapter
			 * (必然 INTERCEPTOR_MISS 错误流, 常驻形态下 compaction 系统性硬失败)——直转真实 aggregator。
			 * §二十六 v27: 直转通道与 subagent 门控共用(purpose 不消耗 every_n 计数, 先判)。 */
			/* §二十六 v27+§3.1 v3.9 三态门控: passthrough(默认直转)/every_n(旧档周期)/beat(单拍单 lane)/
			 * replica(子会话按自身生效节律跑完整引擎)/full(旧行为同权全扇)。laneOverride=beat 放行时的 lane 记名(宿主侧)。 */
			let laneOverride = null;
			const gateBypass = (() => {
				if (options.purpose) return true; /* Fix1 原语义, 不计门控 */
				/* 【relay 沿袭·2026-12-12】配方带 relay.chain ⇒ subagent **不走** bypass, 直接沿袭 relay 链。
				 * 【为什么】主会话用 relay-M4轮换 时 subagent 默认继承该路由(省略 provider/model 即继承),
				 * 但 gateBypass(passthrough 默认档) 在 relay 分支**之前**就 return aggregator ⇒ subagent
				 * 永远走不到 relay ⇒ "subagent 也用 relay" 这个需求无法兑现。
				 * 【为什么不用把 relay 分支整体提前】relay 分支体量大且含 trace/flatten/平移逻辑, 整体前移风险高;
				 * 只在门控里让路 = 最小改动, 且主会话行为完全不变(主会话本就不受门控, 见下一行)。
				 * 【语义】subagent 有自己的 sessionId ⇒ relayPickAgg 按其自身 session 计段序,
				 * 即每个子代理从 seg1 起步独立轮换(不与主会话共享节拍), 这是期望行为。 */
				if (R && R.relay && typeof R.relay === "object" && Array.isArray(R.relay.chain) && R.relay.chain.length) {
					/* 【relay 子代理档位·2026-12-14】inherit ⇒ 沿袭整条链(原行为); segment/cheapest ⇒
					 * 仍返回 false(必须进 relay 分支), 但 relay 分支里用 relaySubagentPin 固定到某段。
					 * 所以门控层对两者都是"不直转 aggregator", 区别只在分支内的段定位。 */
					if (cfg.debug) {
						const _pin = (typeof sessionOriginOf === "function" && sessionOriginOf(options.sessionId) === "subagent") ? relaySubagentPin(R.relay) : null;
						log(cfg, "info", "subagent 门控: 配方带 relay ⇒ " + (_pin ? (_pin.kind === "recipe" ? ("改走配方「" + _pin.recipe + "」(relay.subagent=recipe)") : ("固定段 seg" + (_pin.segIndex + 1) + "(relay.subagent=" + (R.relay.subagent && R.relay.subagent.mode || "?") + ")")) : "沿袭 relay 链") + "(不直转 aggregator)", options.sessionId);
					}
					return false;
				}
				if (sessionOriginOf(options.sessionId) !== "subagent") return false; /* 主会话不受门控 */
				const pol = cfg.subagentPolicy || { mode: "passthrough" };
				if (pol.mode === "full") return false; /* 旧行为: 子会话同权全扇 */
				if (pol.mode === "replica") { /* tiered 激活时引擎按子会话自身 turnKey 计拍(§3.2 replica: 续聊新 user 清零); 旧档按全局 cadence 原语义(≈full) */
					if (cfg.debug) log(cfg, "info", "subagent 门控 replica → 进入引擎(" + (E.tiered ? "自身节律" : "全局 cadence 旧语义") + ")", options.sessionId); /* v4.4.0 审计修复(L2): 档位判定随 E.tiered(配方级激活时 cfg.tiered=null 仍真跑节律, 原日志误报旧语义) */
					return false;
				}
				if (pol.mode === "beat") { /* 固定每 N 次一拍单 lane 扇出(patrol=防漂移校订/steering=周期方向复评) */
					const n = (subagentGateCounts.get(options.sessionId) || 0) + 1;
					if (subagentGateCounts.size > 512) subagentGateCounts.delete(subagentGateCounts.keys().next().value);
					subagentGateCounts.set(options.sessionId, n);
					if ((n - 1) % pol.every === 0) { if (cfg.debug) log(cfg, "info", "subagent 门控 beat[" + pol.lane + "] 第 " + n + " 次 → 放行单拍扇出", options.sessionId); laneOverride = pol.lane; return false; }
					if (cfg.debug) log(cfg, "info", "subagent 门控 beat[" + pol.lane + "] 第 " + n + " 次未到期(每 " + pol.every + " 次)→ 直转", options.sessionId);
					return true;
				}
				if (pol.mode === "passthrough") { if (cfg.debug) log(cfg, "info", "subagent 门控 passthrough → 直转 aggregator(零 refs 扇出)", options.sessionId); return true; }
				const n = (subagentGateCounts.get(options.sessionId) || 0) + 1; /* every_n(旧档 v27 兼容) */
				if (subagentGateCounts.size > 512) subagentGateCounts.delete(subagentGateCounts.keys().next().value); /* 插入序淘汰, 防膨胀 */
				subagentGateCounts.set(options.sessionId, n);
				if ((n - 1) % pol.n === 0) { if (cfg.debug) log(cfg, "info", "subagent 门控 every_n 第 " + n + " 次请求 → 放行完整 MoA", options.sessionId); return false; }
				if (cfg.debug) log(cfg, "info", "subagent 门控 every_n 第 " + n + " 次未到期(每 " + pol.n + " 次)→ 直转 aggregator", options.sessionId);
				return true;
			})();
			if (gateBypass) {
				return (async function* () {
					let s; try { toolUpdateObsRecord(cfg, options, "bypass", await servingToolCapability(ctx, agg.provider, agg.model)); } catch { /* 观测不影响主链路 */ }
					/* W1.5-b(2026-12-05): agg 直调补 ALS 打标(note="moa-native/agg")
					 * 只包住 ctx.llm.stream 这一次调用(最小作用域)⇒ refs 不会被误记成 agg。
					 * 保持原 catch 兜底语义(带 effort 的 resolveCallConfig 失败 ⇒ 退回裸调用)。 */
					try { s = await await ctx.llm.stream(await ctx.llm.resolveCallConfig({ ...options, provider: agg.provider, model: agg.model, ...(agg.effort ? { reasoningEffort: agg.effort } : {}), purpose: MOA_INNER_PURPOSE }));; }
					catch { s = await await ctx.llm.stream({ ...options, provider: agg.provider, model: agg.model, purpose: MOA_INNER_PURPOSE });; }
					yield* s;
				})();
			}
			/* ═══ relay 独立流程(2026-12-11): 选中带 relay 字段的配方 ⇒ 不扇出 refs, 按 chain 段序轮换 agg + 完整 reasoning 平移 ═══ */
			if (R && R.relay && typeof R.relay === "object" && R.relay.chain && Array.isArray(R.relay.chain) && R.relay.chain.length) {
				return (async function* () {
					/* 【relay 启用闸门·2026-12-14】fail-closed: 前置条件未满足 ⇒ **不进入 relay**(用户裁定:
					 * 未完成修订就不得开启), 直接以明确错误终止并给出修订指引, 绝不静默降级成"看似正常但思维链断裂"。
					 * 主会话与子代理都要过闸(子代理同样依赖 pi-ai 补丁)。 */
					const _isSub = sessionOriginOf(options.sessionId) === "subagent";
					const _pf = relayPreflight(cfg, R.relay, _isSub);
					if (!_pf.ok) {
						log(cfg, "error", "relay 启用闸门未通过 ⇒ 已拒绝进入 relay: " + _pf.why + (_pf.fix ? " | 修订: " + _pf.fix : ""), options.sessionId);
						yield { type: "finish", reason: { kind: "error", failure: { code: "RELAY_PREFLIGHT_FAILED", message: "relay 前置检查未通过, 已拒绝开启: " + _pf.why + (_pf.fix ? "。修订方式: " + _pf.fix : "") } } };
						return;
					}
					if (_pf.skipped) log(cfg, "warn", "relay 启用闸门: 用户以 relayPreflight:false 显式关闭了 pi-ai 补丁强制检查(其余检查仍生效)", options.sessionId);
					/* 【relay 子代理档位·2026-12-14】子代理且 relay.subagent=segment/cheapest ⇒ 固定段(不轮换);
					 * recipe ⇒ 整条链换成另一个 relay 配方(仍按本 session 计步轮换, 且不再递归解析目标配方的 subagent 防循环);
					 * 主会话与 inherit 档 ⇒ pin=null, 走原计步轮换。 */
					const subPin = _isSub ? relaySubagentPin(R.relay) : null;
					let pickRc = R.relay, pickPin = subPin, subRecipeUsed = null, subEffortOverride = "";
					if (subPin && subPin.kind === "recipe") {
						const tgtRecipe = (cfg.recipes && cfg.recipes[subPin.recipe]) || null;
						if (tgtRecipe && tgtRecipe.relay && typeof tgtRecipe.relay === "object" && Array.isArray(tgtRecipe.relay.chain) && tgtRecipe.relay.chain.length) {
							pickRc = tgtRecipe.relay; pickPin = null; subRecipeUsed = subPin.recipe;
							subEffortOverride = subPin.effort || ""; /* recipe 档 effort 覆盖: 整链生效(否则面板控件静默失效) */
							log(cfg, "info", "subagent 门控: 子代理改走 relay 配方「" + subPin.recipe + "」(" + tgtRecipe.relay.chain.length + " 段)", options.sessionId);
						} else {
							log(cfg, "warn", "subagent 门控: relay.subagent.recipe「" + subPin.recipe + "」不存在或不是有效 relay 配方 ⇒ 回落沿袭本链", options.sessionId);
						}
					}
					const pick = relayPickAgg(pickRc, options.sessionId || "-", options.messages, pickPin);
					const tr = tracePush(cfg, { kind: "relay", mode: "relay", recipe: subRecipeUsed || recipeUsed || null, sessionId: options.sessionId || null, status: "running", relay: { phase: pick.phase, segIndex: pick.segIndex, segCount: pick.segCount, step: pick.step, turnSeq: pick.turnSeq, reset: !!pick.reset } });
					const cur = checkedResolve(pick.model, slots, "relay-" + pick.phase);
					if (cur.err) {
						log(cfg, "error", "relay " + pick.phase + " 模型解析失败: " + cur.err, options.sessionId);
						traceAggDone(tr, false, 0, cur.err); traceFinish(tr, "failed");
						yield { type: "finish", reason: { kind: "error", failure: { code: "RELAY_RESOLVE", message: cur.err } } };
						return;
					}
					const a = cur.ok; try { toolUpdateObsRecord(cfg, options, "relay", await servingToolCapability(ctx, a.provider, a.model)); } catch { /* 观测不影响主链路 */ }
					/* 段级 effort 优先于模型串的 @effort 后缀(段配置显式声明 > 字符串隐式约定) */
					const eff = subEffortOverride || pick.effort || a.effort || "";
					const doPass = pickRc.passReasoning !== false; /* recipe 档 ⇒ 用目标配方的平移设置 */
					const fr = doPass ? relayFlattenReasoning(options.messages, { provider: a.provider, model: a.model }) : { msgs: options.messages, kept: 0, flattened: 0 };
					const msgs = fr.msgs;
					if (cfg.debug) {
						const thN = (options.messages || []).reduce((n, m) => n + (m && m.role === "assistant" && Array.isArray(m.content) ? m.content.filter((b) => b && b.type === "reasoning" && b.text).length : 0), 0);
						log(cfg, "info", "relay 第 " + pick.step + " 步 → " + pick.phase + "(" + a.model + (eff ? "@" + eff : "") + ") 平移=" + doPass + " 历史reasoning=" + thN + "块" + (doPass ? " 原生保留=" + (Number.isFinite(fr.keptBlocks) ? fr.keptBlocks : fr.kept) + "条 转text=" + fr.flattened + "块" : "") + " 轮=" + pick.turnSeq, options.sessionId);
					}
					const fw = { ...options, provider: a.provider, model: a.model, ...(eff ? { reasoningEffort: eff } : {}), messages: msgs, purpose: MOA_INNER_PURPOSE };
					let chars = 0, finErr = null, usage = null;
					let relReason = "", relToolCalls = 0; /* 本轮 reasoning 全文与工具调用计数(标签逃逸检测用) */
					/* 【标签逃逸检测·2026-12-12】只记 warn 不阻断: 检出"模型在自己 thinking 通道里写了 </reason
					 * 且本轮无正文且无工具调用" —— 这正是两次真实泄漏的形态(turn63: 只有 1 个 reasoning 块、
					 * 零 text 块、reasoning 尾部 </reason、agg.chars=0)。
					 * 【为什么三条件】实测 71 条含闭合标签的消息里: textLen==0 占 59/71, 有 toolCall 占 66/71,
					 * 既无正文又无工具只 5/71(含两次泄漏) ⇒ 有 toolCall 的"只思考"是正常形态, 不告警。 */
					relayTagEscapeProbe(options.messages, a, pick, cfg, options.sessionId);
					try {
						traceAggStart(tr, a.provider, a.model, eff);
						let s;
						try { s = await await ctx.llm.stream(await ctx.llm.resolveCallConfig(fw));; }
						catch { s = await await ctx.llm.stream(fw);; }
						for await (const chunk of s) {
							if (chunk && chunk.type === "text-delta" && chunk.text) chars += chunk.text.length;
							else if (chunk && chunk.type === "reasoning-delta" && chunk.text) relReason += chunk.text;
							else if (chunk && chunk.type === "tool-call-delta") relToolCalls += 1;
							else if (chunk && chunk.type === "usage" && chunk.usage) { /* 捕获 usage chunk(pi-ai 流内 'usage' 类型)——
							 * 原实现只透传 text-delta/finish, 丢弃了 usage ⇒ trace 里没有 token 统计, 面板无法显示缓存命中。
							 * 字段口径与 usage-ledger/lib.mjs normalizeUsage 同源(inputTokens/outputTokens/cacheReadTokens/cacheWriteTokens)。 */
								const u = chunk.usage;
								const nn = (x) => (typeof x === "number" && isFinite(x)) ? x : 0;
								usage = { inTok: nn(u.inputTokens !== undefined ? u.inputTokens : u.input), outTok: nn(u.outputTokens !== undefined ? u.outputTokens : u.output), cacheR: nn(u.cacheReadTokens), cacheW: nn(u.cacheWriteTokens) };
							}
							else if (chunk && chunk.type === "finish" && chunk.reason && chunk.reason.kind === "error") finErr = (chunk.reason.failure && chunk.reason.failure.code) || "error";
							yield chunk;
						}
						if (usage) { try { tr.agg.usage = usage; } catch { /* noop */ } }
						/* 三条件齐了才算真泄漏: ①本轮 reasoning 含 </reason 或成对 <reasoning> ②本轮无正文 ③本轮无工具调用 */
						if (relReason && !chars && !relToolCalls) {
							const esc = /<\/reason\b/i.test(relReason) || /<reasoning\b[^>]*>[\s\S]*<\/reasoning>/i.test(relReason);
							if (esc) {
								log(cfg, "warn", "relay 标签逃逸: 第 " + pick.step + " 步 " + a.model + " 本轮无正文无工具, 且 reasoning 内含闭合标签(尾部=" + JSON.stringify(relReason.slice(-24)) + ")", options.sessionId);
								guardLedger({ target: "relay", model: a.provider + "/" + a.model, sessionId: options.sessionId || null, phase: "relay", event: "tag-escape", marked: true, source: "relay-tag-escape", metrics: { chars: chars, reasonChars: relReason.length, toolCalls: relToolCalls, step: pick.step, seg: pick.segIndex }, sample: relReason.slice(-160) });
							}
						}
						traceAggDone(tr, !finErr, chars, finErr); traceFinish(tr, finErr ? "failed" : "done");
					} catch (e) {
						traceAggDone(tr, false, chars, errText(e)); traceFinish(tr, "failed"); throw e;
					} finally {
						/* 【2026-12-15 修复】消费方提前 return/break(用户 abort 断开流)时 generator 在 yield chunk 处被
						 * return() 关闭——catch 不触发, 原分支又无 finally ⇒ tr 永久 running ⇒ live.json 永远回传该条,
						 * dock「⭕ AGG 流式中」残留(20min 兜底前 1s 快轮询)。与 fanout 分支 v25.1 的同款幂等兜底。 */
						if (tr && tr.status === "running") { traceAggDone(tr, false, chars, "interrupted(消费方断开)"); traceFinish(tr, "failed"); }
					}
				})();
			}
			return (async function* () {
				try { toolUpdateObsRecord(cfg, options, "fanout", await servingToolCapability(ctx, agg.provider, agg.model)); } catch { /* 观测不影响主链路 */ } /* v23: roster 纳入指纹(配方+阵容+agg)——防同消息异配方缓存串味 */
				/* v3.8 缓存键归一: tiered 档 rosterKey=recipe+mode+agg(refs 段删除——拍位阵容随 beat 合法漂移,
				 * 保留则谐波拍写入的缓存冻结步查不到=同 turn 断链); agg 段保留(v23 防串味不收窄) */
				const __gk = JSON.stringify([mode, effRefs, effAgg, effAggInjName, E]); const rosterKey = E.tiered
					? ((recipeUsed || "direct") + "|" + mode + "|" + String(effAgg || "?"))
					: ((recipeUsed || "direct") + "|" + effRefs.map((r) => (r && typeof r === "object") ? String(r.model || r.injection || "?") : String(r)).join("+") + "|" + String(effAgg || "?") + "|gk=" + __gk);
				const fp = turnFingerprint(options.messages, options.sessionId, rosterKey);
				const cached = fanoutCache.get(fp.key);
				/* M2/v25.2 cadence 决策 + §一 v3.9 节拍引擎: 旧档=fanoutDue(跳N步语义不变);
				 * tiered 档=beat(s) 短路链——拍位≠none 无条件重建(绕过正/负缓存); 非拍位=冻结复用,
				 * 缓存 miss(任何原因)=patrol 复燃兜底扇出(统一复燃规则); 步计数=单调化真实 user 标识
				 * (独立 TURN_STEP Map, 不挂 fanoutCache——TTL/容量淘汰连带清零会错拍)。 */
				const fresh = cached && Date.now() - cached.ts < (cached.negative ? NEG_CACHE_TTL_MS : CACHE_TTL_MS);
				const b = E.tiered ? beat(turnStepBump(options.sessionId, turnFingerprintKey(options.messages, options.sessionId)), E.tiered) : null;
				const lane = laneOverride || ((b && b !== "none") ? beatLane(b, E.tiered) : (E.tiered && !fresh ? "patrol" : null)); /* none+miss=复燃→patrol 兜底; v4.4.0 审计修复(host审计#4b): beat 门控放行 lane=显式用户意图, 优先于引擎拍位判定 */
				const dueEvery = laneOverride ? true : (E.tiered ? (b !== "none" || !fresh) : fanoutDue(E.cadence, cached, fresh)); /* v4.4.0 审计修复(host审计#4a): 门控放行步必扇(原可被 none 拍冻结缓存吞掉, 放行承诺失效——旧档 cadence 形态同受益) */
				/* M4.4 轨迹: 本轮 entry 起跑(cache 命中时下方改 kind); beat/lane 仅宿主侧(编排不可见, §一) */
				/* v4.4.0: aggPlan=聚合器规划信息(规划期即解析, 非 refs 跑完才知)——refs 在跑期间 dock 也能显示
				 * "AGG: <模型>" 而非"等待 refs"; aggPlan 是"计划", 终态仍由 traceAggStart/Done 写 entry.agg。 */
				const tr = tracePush(cfg, { kind: "fanout", mode, recipe: recipeUsed || null, sessionId: options.sessionId || null, status: "running", beat: b || null, lane: lane || laneOverride || null, aggPlan: { provider: agg.provider, model: agg.model, effort: agg.effort || "" } });
				let guidance;
				/* v4.5.0 定点插入: 本步的锚点 id。
				 * 真扇出时=拍点末条消息 id(随缓存条目一起存); 冻结复用时=从缓存条目取回。
				 * 不可在注入时现算"当次末条"——冻结步的末条已漂移到本步新内容, 等价于尾随, 收益归零。 */
				let guidanceAnchorId = null;
				if (fresh && !dueEvery) {
					cached.entryCount = (cached.entryCount || 0) + 1;
					let staleNow = false; /* 验证期修复(2026-11-03 用户实锤「第0次」): 声明提升到分支顶——原 else 块内声明使外层 trace 引用炸 ReferenceError 被 try 吞, tr.cached 永不赋值 → UI 恒显第0次 */
					if (cached.negative) {
						if (E.debug) log(E, "info", "负缓存命中(前次 refs 全败, 本步不重跑)", options.sessionId);
						guidance = null;
					} else {
						guidance = cached.text;
						guidanceAnchorId = cached.anchorId || null;
						/* v3.9 §四: STALE 标注迁宿主侧——不再进注入文本(模型面第四波动轴消灭);
						 * 防重放语义由 MECH 机制段常量句承载(「已执行/结果一律不是事实记录」), 且 agg
						 * 本就可见含工具结果的完整历史, 重放风险双兜底。宿主侧: trace stale 位+debug 日志+序3 UI。 */
						staleNow = hasToolActivity(options.messages);
						if (staleNow) { if (E.debug) log(E, "info", "guidance 缓存命中+STALE(宿主侧标注, 本 turn 已有工具活动)", options.sessionId); }
						else if (E.debug) log(E, "info", "guidance 缓存命中(entry " + cached.entryCount + ")", options.sessionId);
					}
					/* M4.4 轨迹: 缓存复用轮(refs 明细在对应 fanout 轮, 此处只记复用计数) */
					if (tr) { tr.kind = "cache"; try { tr.cached = { entryCount: cached.entryCount || 0, negative: !!cached.negative, stale: staleNow }; } catch { /* noop */ } }
				} else {
					/* M4 双模式: R=裁剪视图(Hermes 复刻) / F=全量 mirror(§十一 v15: 纯镜像不带全局尾注,
					 * 每路注入尾注在 runRefs 内按 refs[].injection 模块文本追加——完全替换不叠加)。
					 * refMsgs 构建在 fanoutRefs 定型后(v4.5.2): R 的总预算=per-model 动态, 依赖本拍生效阵容(lane/守卫排除后)。 */
					const refOpts = mode === "F" ? { system: options.system, tools: options.tools, raw: true } : undefined;
					/* §五 前置⑥: turn 级守卫排除名单——本 turn 已剔除路不再重扇(防剔除→复燃→再剔除扇出风暴);
					 * fpKey 变=新 turn, 名单自动作废; 全排除=零块降级直转(设计性缺位, 不写负缓存不记全败)。 */
					let gExcl = turnGuardExcl.get(options.sessionId || "-");
					if (gExcl && gExcl.fpKey !== fp.key) { turnGuardExcl.delete(options.sessionId || "-"); gExcl = null; }
					const refLabelOf = (r) => (r && typeof r === "object") ? String(r.model || "") : String(r || "");
					/* §一 拍位阵容: steering 拍(或 beat 门控 laneOverride)=定调阵容(空则回落 effRefs,
					 * normalizeTiered 已 warn); patrol 拍/复燃=effRefs(tiered.patrol 显式数组留 Phase-2);
					 * 守卫排除名单在 lane 集合上再过滤 */
					/* §一 拍位阵容(验证期补齐 patrol 消费——原 Phase-2 遗留): steering 拍=定调阵容(空回落 effRefs);
					 * patrol 拍/复燃=巡检专属阵容(未配=tiered.patrol null→沿用 refs, §二「巡检沿用 refs」缺省);
					 * 守卫排除名单在生效 lane 集合上再过滤 */
					const laneBaseRaw = ((laneOverride || lane) === "steering")
						? ((E.tiered && E.tiered.steering.length) ? E.tiered.steering : effRefs)
						: ((E.tiered && E.tiered.patrol && E.tiered.patrol.length) ? E.tiered.patrol : effRefs);
					/* v4.4.0 lane 注入继承: lane 自有阵容(steering/patrol 显式数组)缺注入=随 refs 上级
					 * (refs 全体同注入名则承之; 不统一落默认 fail-visible; 显式 lane 注入不覆盖);
					 * 沿用 refs 本体(空 lane 回落)时 refs 自带注入, 不重解析。 */
					const laneIsCustom = E.tiered && (((laneOverride || lane) === "steering") ? (E.tiered.steering && E.tiered.steering.length) : (E.tiered.patrol && E.tiered.patrol.length));
					const laneBase = laneIsCustom ? resolveLaneInjections(laneBaseRaw, effRefs, E) : laneBaseRaw;
					const fanoutRefs = (gExcl && gExcl.labels.size) ? laneBase.filter((r) => !gExcl.labels.has(refLabelOf(r))) : laneBase;
					/* v4.5.2: R 总预算=per-model 动态(min-of-fleet)——各路按 registry 窗口算 (win×0.9−8192)×1.5 字符, 全队取最小;
					 * 窗口缺失的路按保守 128k 基准参与取 min(不跳过, 防缺失路被大窗路暴露到超窗); 显式配置 ref_input_char_budget=封顶;
					 * 空阵容/极端→REF_INPUT_CHAR_BUDGET 兜底。F 不走此路。 */
					let rInputBudget = E.ref_input_char_budget;
					if (mode !== "F") {
						const fleet = refFleetCharBudget(fanoutRefs, slots, E.ref_input_char_budget_explicit ? E.ref_input_char_budget : undefined, registryContextWindow);
						rInputBudget = fleet.budget;
						for (const pm of (fleet.missingModels || [])) {
							if (!__refWinWarned.has(pm)) { __refWinWarned.add(pm); log(E, "warn", "ref " + pm + " 在 registry 无 contextWindow 字段, 按保守 128k 窗基准参与 R 视图预算(min-of-fleet); 建议在 DSH-MoA-model-registry.json 为该模型补 contextWindow 以启用精确适配", options.sessionId); }
						}
						if (E.debug) log(E, "info", "R 视图预算: per-model 动态 " + fleet.budget + " 字符(最小基准 " + fleet.fromWindow + ", " + fleet.resolved + " 路精确/" + fleet.missing + " 路保守" + (E.ref_input_char_budget_explicit ? ", 显式配置封顶 " + E.ref_input_char_budget : "") + ")", options.sessionId);
					}
					const refMsgs = mode === "F" ? options.messages : referenceMessages(options.messages, { tool: E.ref_tool_result_budget, input: rInputBudget });
					if (!fanoutRefs.length) {
						/* 【成因唯一 2026-12-07】压制已删 ⇒ 本分支**只剩一种成因**: 守卫剔除全部路。
						 *   (原第二种成因「终审拍按裁定压制拍位常规 refs」随压制删除而消失。) */
						log(E, "info", "本 turn refs 全部被守卫剔除 → 零块降级直转(不写缓存)", options.sessionId);
						guidance = null;
						/* v4.4.0 审计修复(P3-2): 零块降级**不在此收尾**——原此处提前把整轮终态置 done 并归档,
						 * 而归档是即时快照(JSON.stringify(entry)), 故归档行**永久缺 agg 终态**; 且幂等闸(finishedAt)
						 * 随后拦掉 agg 段的终态收尾 → agg 失败也显 done(内存环说谎)+ 横幅提前消失。
						 * 改为由 agg 段(终态 + finally)统一收尾: 归档仍恰好一次、totalTurns 仍 +1, 终态与归档内容恢复正确。 */
					} else {
					if (E.debug) log(E, "info", "refs fanout[" + mode + (recipeUsed ? ":" + recipeUsed : "") + "]: " + fanoutRefs.length + " 路, " + (mode === "F" ? "全量镜像 " + options.messages.length + " 条+每路注入尾注" : "裁剪视图 " + refMsgs.length + " 条消息") + (dueEvery ? (E.tiered ? "(拍位到期重跑: " + (lane || "patrol") + ")" : "(every_n 到期重跑)") : "") + (fanoutRefs.length < effRefs.length ? "(守卫排除 " + (effRefs.length - fanoutRefs.length) + " 路)" : ""), options.sessionId);
					const effRefsStr = effRefs.map((r) => (r && typeof r === "object") ? String(r.model || "?") + (r.injection && r.injection !== INJECTION_DEFAULT_NAME ? "[" + r.injection + "]" : "") : String(r)).join("+");
					const job = makeStageJob(ctx, "moa-native refs 咨询[" + mode + (recipeUsed ? ":" + recipeUsed : "") + "](" + effRefsStr + ")");
					let refsOut;
					try { refsOut = await runRefs(ctx.llm, { ...E, refs: fanoutRefs }, refMsgs, options.signal, job, slots, refOpts, tr);; }
					catch (e) { traceFinish(tr, "failed"); job.done(false); throw e; } /* v4.4.0 审计修复(host审计#2b): runRefs 包装异常原在 try 外——补收尾防 tr 永久 running+job 关账, fail-loud 上抛 */
					const { ok, results, droppedLabels } = refsOut;
					if (droppedLabels && droppedLabels.length) {
						let e2 = turnGuardExcl.get(options.sessionId || "-");
						if (!e2 || e2.fpKey !== fp.key) { if (turnGuardExcl.size > 512) turnGuardExcl.delete(turnGuardExcl.keys().next().value); e2 = { fpKey: fp.key, labels: new Set() }; turnGuardExcl.set(options.sessionId || "-", e2); } /* v4.4.0 审计修复(host审计#5): FIFO 512 上限防无界泄漏(对齐 subagentGateCounts) */
						for (const dl of droppedLabels) e2.labels.add(dl);
					}
					/* [盲审 Fix4] 取消检查: 上游已 abort 时不再拼 guidance/发 aggregator(无消费者的计费请求) */
					if (options.signal && options.signal.aborted) {
						log(cfg, "info", "上游已取消 → 终止本轮 MoA(不发 aggregator)", options.sessionId);
						traceFinish(tr, "aborted");
						job.done(false);
						return;
					}
					if (ok === 0) {
						log(cfg, "error", "refs 全败(" + results.map((r) => r.err).join("; ").slice(0, 200) + ") → 跳过注入, 降级直转 aggregator", options.sessionId);
						guidance = null;
					} else {
						/* §二十四 v24: guidanceBlock 返回 {text,labelMap}; 标号→真名映射只挂 trace entry
						 * (归档于 finish 序列化本 entry, 同 tr.cached 后置突变模式), guidance 文本零真名 */
						const gb = guidanceBlock(results, mode, aggInjectionText(E, effAggInjName), E.promptLang);
						guidance = gb.text;
						if (tr) { try { tr.labelMap = gb.labelMap; } catch { /* noop */ } }
						if (E.debug) log(E, "info", "guidance 已生成并缓存(" + guidance.length + " 字)", options.sessionId);
					}
					/* [盲审 Fix7] 缓存统一在此写(含全败负缓存): 防 refs 故障期每工具步全阵容重跑 */
					if (fanoutCache.size >= CACHE_MAX) {
						fanoutCache.delete(fanoutCache.keys().next().value);
					}
					fanoutCache.set(fp.key, ok === 0
						? { negative: true, ts: Date.now(), entryCount: 0 }
						: { text: guidance, ts: Date.now(), entryCount: 0, anchorId: guidanceAnchorIdOf(options.messages) }); /* v25.2: msgCount 通道退役(STALE 判据回归注入感知版); v4.5.0: 缓存条目携带拍点锚点(真扇出时的拍点末条消息 id), 冻结步据此把 guidance 插回原位 */
					job.done(true);
					} /* 守卫排除非空分支闭合 */
				}
				/* v4.5.0 guidance 定点插入(缓存友好化): guidance 钉在拍点锚点之后, 而非尾随。
				 * 尾随形态下断点落在末条(=guidance 本身), 下一轮 guidance 不在同一位置 ⇒
				 * 公共前缀只到拍点历史 ⇒ guidance 每步重付。定点形态 [拍点历史][G][新增]
				 * ⇒ [拍点历史][G] 逐字节稳定 ⇒ 整段命中, 每步只付增量。
				 * 护栏: ①不改 options.messages(只造新数组) ⇒ refs 镜像仍干净;
				 *       ②锚点按消息 id 定位(replace 会移动下标); ③不插在 tool_use 与其
				 *       tool_result 之间; ④锚点不可用 ⇒ 回落尾随(安全退化)。 */
				let newMessages = options.messages;
				if (guidance) {
					if (E.guidanceAnchor) {
						/* 锚点来源: 冻结复用步=缓存条目自带的 anchorId(真扇出时的拍点末条 id);
						 * 真扇出步=本拍末条 id(此刻即拍点)。二者都不可现算"当次末条"——
						 * 冻结步的末条已漂到本步新内容, 那样插等于尾随, 收益归零。 */
						const anchorId = guidanceAnchorId || guidanceAnchorIdOf(options.messages);
						const ins = guidanceAnchorInsert(options.messages, anchorId, guidance);
						newMessages = ins.messages;
						if (ins.anchored) {
							if (E.debug) log(E, "info", "guidance 定点插入(锚点 " + String(anchorId).slice(0, 8) + "… 之后)", options.sessionId);
						} else if (E.debug) {
							log(E, "info", "guidance 定点插入回落尾随(" + ins.reason + ")", options.sessionId);
						}
					} else {
						newMessages = [...options.messages, { role: "user", content: [{ type: "text", text: guidance }] }];
					}
				}
				/* 内层 agg 请求必须标 `purpose`(MOA_INNER_PURPOSE)。
				 * 【机制】moa-native 的 llm/stream 拦截器**嵌套**调用 ctx.llm.stream(fw) 转发 agg
				 *   ⇒ 嵌套调用再次进入 waterfall; DSH timeline 插件也监听 llm/stream(prepend 最外层),
				 *   其快照守卫是 `options.purpose === void 0`(dsh-timeline/lib/index.js:2425)
				 *   ⇒ 带 purpose 的请求不被当主会话对话抓快照。
				 *   内层 agg 带 sessionId 且 signal 与主会话同引用 ⇒ 不标 purpose 时 timeline 会抓到
				 *   **改写后**的 messages(含 guidance 注入)并在报告请求里原样重放 ⇒ 污染报告。
				 * 【不影响】① provider 请求体不含 purpose(只进 header 准备); ② 拦截器第一行
				 *   `provider !== PSEUDO ⇒ 放行`, 内层 provider 是真实 provider ⇒ 行为不变;
				 *   ③ 唯一按值特判的是 purpose === "compaction"(加 header) ⇒ 本键对模型零影响。 */
				const fw = { ...options, provider: agg.provider, model: agg.model, ...(agg.effort ? { reasoningEffort: agg.effort } : {}), messages: newMessages, purpose: MOA_INNER_PURPOSE };
				/* M4.4 轨迹: aggregator 起跑→流耗尽回填(输出=会话消息本身, 只记 chars 不重复存全文) */
				traceAggStart(tr, agg.provider, agg.model, agg.effort);
				let s;
				try { s = await await ctx.llm.stream(await ctx.llm.resolveCallConfig(fw));; } catch { try { s = await await ctx.llm.stream(fw);; } catch (e2) { traceAggDone(tr, false, 0, errText(e2)); traceFinish(tr, "failed"); throw e2; } } /* v4.4.0 审计修复(host审计#2): 双抛路径纳入收尾——原 catch 内裸 stream 再抛会绕过下方 try/finally, tr 永久 running(dock 永久快轮询) | W1.5-b(2026-12-05): 主 agg 转发补 ALS 打标 note="moa-native/agg" */
				let aggChars = 0, finErr = null;
				let aggText = "", aggReason = "", aggGuardNext = GUARD_CHECK_STEP, aggLenWarned = false;
				try {
					for await (const chunk of s) {
						if (chunk && chunk.type === "text-delta" && chunk.text) { aggChars += chunk.text.length; aggText += chunk.text; }
						else if (chunk && chunk.type === "reasoning-delta" && chunk.text) aggReason += chunk.text;
						else if (chunk && chunk.type === "finish" && chunk.reason && chunk.reason.kind === "error") finErr = (chunk.reason.failure && chunk.reason.failure.code) || "error";
						/* §五 前置⑤ agg 流守卫(独立通道非透传): 双通道合并预算达步长即检; 检出即中止当轮+
						 * 合成 error finish(fail-loud 无静默重启, v3.8 裁定); 重试交还 DSH agent 循环既有失败步语义 */
						if (E.guard !== false) {
							const gTot = aggText.length + aggReason.length;
							if (gTot >= aggGuardNext) {
								aggGuardNext = gTot + GUARD_CHECK_STEP;
								const gC = detectDegeneration(aggText, "content");
								const gT = detectDegeneration(aggReason, "thinking");
								if (gC.hit || gT.hit) {
									const ph = gC.hit ? "content" : "thinking", gr = gC.hit ? gC : gT;
									finErr = "GUARD_DEGENERATED";
									guardLedger({ target: "agg", model: (agg.provider || "?") + "/" + (agg.model || "?"), sessionId: options.sessionId || null, beat: b || null, lane: lane || laneOverride || null, phase: ph, event: "abort", metrics: { chars: gTot, windowRepeatRatio: gr.ratio }, sample: ph === "content" ? aggText : aggReason });
									log(E, "error", "aggregator 流退化(" + ph + ", ratio=" + gr.ratio.toFixed(2) + ") → 中止当轮生成(error finish, fail-loud)", options.sessionId);
									yield { type: "finish", reason: { kind: "error", failure: { code: "GUARD_DEGENERATED", message: "输出局部自相似退化, 守卫中止当轮" } } };
									break;
								}
								if (aggReason.length > GUARD_LEN_WARN && !aggLenWarned) { aggLenWarned = true; guardLedger({ target: "agg", model: (agg.provider || "?") + "/" + (agg.model || "?"), sessionId: options.sessionId || null, beat: b || null, lane: lane || laneOverride || null, phase: "thinking", event: "warn", metrics: { chars: aggReason.length }, sample: "" }); }
							}
						}
						yield chunk;
					}
					/* v4.6.3 agg 流终态必检: 步进检只在 gTot>=GUARD_CHECK_STEP(4096) 触发 ⇒ agg 退化输出
					 * <4096 字符时一次都不检(与全局守卫同款盲区)。补终态检: 上游正常走完时再检一次。
					 * 终态检命中 ⇒ finErr=GUARD_DEGENERATED ⇒ traceAggDone/traceFinish 记 failed ⇒
					 * 轨迹面板呈现 agg failed(GUARD_DEGENERATED); 消费方收到 error finish 走失败步。 */
					if (E.guard !== false && !finErr) {
						const gC = detectDegeneration(aggText, "content");
						const gT = detectDegeneration(aggReason, "thinking");
						if (gC.hit || gT.hit) {
							const ph = gC.hit ? "content" : "thinking", gr = gC.hit ? gC : gT;
							finErr = "GUARD_DEGENERATED";
							guardLedger({ target: "agg", model: (agg.provider || "?") + "/" + (agg.model || "?"), sessionId: options.sessionId || null, beat: b || null, lane: lane || laneOverride || null, phase: ph, event: "abort", metrics: { chars: aggText.length + aggReason.length, windowRepeatRatio: gr.ratio, reason: gr.reason }, sample: ph === "content" ? aggText : aggReason });
							log(E, "error", "aggregator 流终检退化(" + ph + ", reason=" + gr.reason + ", ratio=" + gr.ratio.toFixed(2) + ") → 中止当轮生成(error finish, fail-loud)", options.sessionId);
							yield { type: "finish", reason: { kind: "error", failure: { code: "GUARD_DEGENERATED", message: "输出局部自相似退化(" + gr.reason + "), 守卫中止当轮" } } };
						}
					}
					/* 【归档 2026-12-10】终审拍(finalReview)整链已移除——agg 流不再做 DONE 首行探测/截断,
					 * 不再有预审 refs 与终稿路。此处只保留常规 agg 流消费 + 守卫 + 终态检。 */
					traceAggDone(tr, !finErr, aggChars, finErr);
					traceFinish(tr, finErr ? "failed" : "done");
				} catch (e) {
					traceAggDone(tr, false, aggChars, errText(e));
					traceFinish(tr, "failed");
					throw e;
				} finally {
					/* v25.1 审计修复: 消费方提前 return/break(断开流)时 generator 在此收尾——
					 * 补终态防 entry 永久 running(dock 永久快轮询)。正常/异常路径已置终态, 此处幂等。 */
					if (tr && tr.status === "running") { traceAggDone(tr, false, aggChars, "interrupted(消费方断开)"); traceFinish(tr, "failed"); }
				}
			})();
		} catch (e) {
			log(null, "error", "llm/stream 拦截器异常: " + errText(e), options && options.sessionId);
			return next();
		}
	});

	ctx.effect(() => () => {
		for (const off of [offPreStep, offClaimed, offRequest, offStream]) { try { if (typeof off === "function") off(); else if (off && typeof off.dispose === "function") off.dispose(); } catch { /* noop */ } }
		try { if (offProbe && typeof offProbe.dispose === "function") offProbe.dispose(); } catch { /* noop */ }
		try { if (adapterDispose) adapterDispose(); } catch { /* noop */ }
	}, name + ".register");
	// M3: 伪 provider 注册(失败不阻断 M1/M2 形态——斜杠触发与拦截链不依赖 adapter)
	let adapterDispose = null;
	try {
		adapterDispose = ctx.llm.registerAdapter([PSEUDO], makePseudoAdapter(ctx)); /* v22-A: 传 ctx 供 contextWindow 双源解析 */
		console.log("[moa-native] 伪 provider 已注册(GUI 可选 moa-native · standard/ref/full 三形态)");
		/* §二十八 v4.3.7: 模态目录预热(异步 fire-and-forget; 完成前伪模型按全 text 保守=修复前行为, 零回归) */
		prefetchModalityCatalog(ctx.llm, 0).then(() => {
			const cfg = loadConfig();
			const names = [null].concat(Object.keys(cfg.recipes || {}).filter((k) => !PSEUDO_RESERVED.includes(k)));
			const sz = __modalityCatalogSync ? __modalityCatalogSync.size : 0;
			console.log("[moa-native] 模态目录预热完成(" + sz + " 模型): " + (sz === 0 ? "(目录空——其他 provider 未就绪, 已设恒重试, resolveModel 时自动补全) " : "") + names.map((k) => (k || "default") + "=" + pseudoModsForSync(cfg, k).join("+")).join(", "));
		}).catch(() => { /* 预热失败不阻断; 伪模型维持全 text */ });
	} catch (e) { console.error("[moa-native] registerAdapter 失败(常驻形态不可用, /moa 斜杠不受影响): " + errText(e)); }
	const cfgBoot = loadConfig();
	/* v25.1 审计修复(P1 纯净安装): 阵容引用未注册 provider 时显性告警(不阻断启动; /moa 轮将 NO_ADAPTER fail-loud) */
	(async () => {
		try {
			const provs = await ctx.llm.listProviders();
			const ids = new Set((Array.isArray(provs) ? provs : []).map((p) => (typeof p === "string" ? p : (p && p.id) || "")).filter(Boolean));
			if (!ids.size) return;
			const wanted = [cfgBoot.aggregator].concat(cfgBoot.refs.map((r) => (r && typeof r === "object") ? String(r.model || "") : String(r)));
			const missing = [...new Set(wanted.map((pm) => String(pm || "").split("/")[0]).filter((p) => p && !ids.has(p)))];
			if (missing.length) console.warn("[moa-native] ⚠ 阵容引用未注册 provider: " + missing.join(", ") + " —— 面板配置真实模型前 /moa 轮将失败(fail-loud, 默认阵容为本机特化)");
		} catch { /* listProviders 不可用=放行 */ }
	})();

	// M4 前置: mirror 模式缓存实测工具(诊断件, DSH 形态组装×多轮×各端 cacheRead 计量)
	// 契约对齐 dsh-moa TOOL_BASE: 顶层 name/description/parameters + output{schema,render}
	// (render=模型唯一可见通道; 首版 OpenAI function 包装+无 output → 注册被拒
	//  "tool \"undefined\" must declare output", web-run.err.log 06:05 实锤)
	const offProbe = (() => {
		try {
			return ctx.tools.register({
				name: "moa_cache_probe",
				description: "M4 mirror 模式缓存实测 v2(场景矩阵): 虚拟 DSH 组装(system+tools+逐轮历史)× 3 路 flash ref + 1 路 agg。场景(作用于 refs, agg 恒全量对照): mirror=基线全量 / compact=compactAt 轮后历史替换为摘要(模拟会话压缩) / tail-rotate=尾部提示每轮变化(guidance 轮换) / trimmed=refs 裁剪 4000 滑动窗口(双模式对照)。逐轮记录 cacheRead/cacheWrite/input+命中序列, 报告落盘 mirror-probe-runs/。",
				timeoutMs: undefined,
				parameters: {
					type: "object",
					properties: {
						turns: { type: "number", description: "轮数 1-40, 默认 5; 长程建议 30" },
						scenario: { type: "string", enum: ["mirror", "compact", "tail-rotate", "trimmed"], description: "场景, 默认 mirror" },
						compactAt: { type: "number", description: "compact 场景的压缩轮次, 默认 turns/2" },
						trimBudget: { type: "number", description: "trimmed 场景窗口预算(tok), 默认 4000; 历史不足时可调低(如 1500)保证裁剪触发" },
					},
				},
				output: {
					schema: { type: "object", additionalProperties: true },
					render: (_args, value) => {
						try {
							const raw = typeof value === "string" ? JSON.parse(value) : value || {};
							const s = raw.summary || {};
							const lines = ["[moa-native 缓存探针 v2 完成] 命中率(t2 起):"];
							for (const [k, v] of Object.entries(s)) {
								lines.push("  " + k + ": " + v.hitRate + "% (uncached=" + v.uncachedIn + " read=" + v.cacheRead + " write=" + v.cacheWrite + ")");
								if (Array.isArray(v.hitSeq) && v.hitSeq.length) lines.push("    命中序列: " + v.hitSeq.join(","));
								if (Array.isArray(v.perTurn) && v.perTurn.length) lines.push("    逐轮: " + v.perTurn.join(" "));
								if (Array.isArray(v.errors) && v.errors.length) lines.push("    ⚠ errors: " + v.errors.join(" | "));
							}
							if (Array.isArray(raw.events) && raw.events.length) lines.push("  事件: " + raw.events.map((e) => e.kind + "@t" + e.turn).join(", "));
							if (raw.report_file) lines.push("  报告: " + raw.report_file);
							return [{ type: "text", text: lines.join("\n") }];
						} catch (e) { return [{ type: "text", text: "[moa-native] probe render 失败: " + String(e) }]; }
					},
				},
				async execute(args) { return JSON.parse(await runCacheProbe(ctx.llm, args || {})); },
			});
		} catch (e) { console.error("[moa-native] cache_probe 注册失败: " + errText(e)); return null; }
	})();

	// §七 v8: HTTP 直读端点——typert result 通道在浏览器端有字段过滤(rawJson 字符串亦被滤,
	// 2026-10-24 v7 实测), 普通 HTTP 无 schema 处理(skill-scout status.json 同款通道)。
	try {
		/* cordis ctx.inject 签名: cb 参数是 ctx, 服务经 c.get 取(skill-scout-v2 同款,
		 * 首版把参数当服务直接 .register → 'cannot get property register without inject') */
		ctx.inject(["webServer", "connection"], (c) => {
			const webServer = c.get("webServer");
			if (!webServer || typeof webServer.register !== "function") return;
			/* v4.6.4 安全修复(awesome #16562 审计): webServer.register 的 HTTP 路由不走 DSH 访问检查,
			 * 浏览器里任意网页都能请求这些端点(读端点可被 DNS rebinding 读走 trace/配置/成本;
			 * eval.json POST 以 text/plain simple request 不触发 CORS 预检即可启动 eval 真实计费)。
			 * 修复 = 官方 inspector 同款 requestRejection: Host/Origin 栅栏 + 已认证 live Peer
			 * (GUI 同源 fetch 自带认证 cookie, 面板不受影响)。
			 * ⚠ cordis 陷阱(沙箱实测): ctx.inject 回调作为插件体运行, 注入服务只挂在回调参数 c
			 * (新 fiber ctx)上, 外层闭包 ctx.connection === undefined → handler 抛 TypeError →
			 * webServer 兜底 400 空 body; 故经 c.get("connection") 取, 勿写 ctx.connection。 */
			const conn = c.get("connection");
			/* ★ alpha.2 适配(2026-11-24, 换包后首启熔断根因): alpha.2 按 rc.2 条目
			 * connection-page-peer **移除了 connection.requestRejection**, 认证下沉到宿主:
			 * webServer.register 路由默认 auth:'required', handler 被调用前已过宿主 authorize()
			 * (dsh-host-webserver :501/:594 admission.kind==='deny' ⇒ 401/503/forbidden)。
			 * 原实现无条件调 conn.requestRejection ⇒ alpha.2 下每个 HTTP 请求抛
			 * `TypeError: conn.requestRejection is not a function` ⇒ safe-mode 连续 5 次
			 * boot-fail:l1 ⇒ 熔断 HALTED(03:50 实测)。
			 * ⇒ 能力检测: rc.1 有 requestRejection 沿用原栅栏; alpha.2 无则交宿主
			 *   (官方迁移指引第 2/3 条: 「受保护路由保持认证要求」+「移除重复认证调用」)。
			 *   本端点不声明 auth:'anonymous' ⇒ 默认 required ⇒ 安全不降级。 */
			const connGuard = (req, res) => {
				if (typeof conn?.requestRejection !== "function") return false;
				const refused = conn.requestRejection(req);
				if (refused !== undefined) {
					res.writeHead(refused, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
					res.end(JSON.stringify({ ok: false, error: refused === 401 ? "unauthorized" : "forbidden" }));
					return true;
				}
				return false;
			};
			ctx.effect(() => webServer.register({
				kind: "exact",
				path: "/moa-native/panel.json",
				handler: async (req, res) => {
					if (connGuard(req, res)) return;
					let body;
					try {
						const svc = ctx.get("nativeCfg");
						const [l, m] = await Promise.all([svc.list(), svc.models()]);
						/* 【relay 闸门状态·2026-12-14】面板需在 relay 编辑区**显式声明**前置条件是否满足,
						 * 不让用户配完才发现被闸门拒绝。patchOk = pi-ai 跨模型 ec 补丁是否已应用(进程级缓存)。 */
						body = JSON.stringify({ ok: true, list: l, models: m, health: guardHealth(2), relayGate: { patchOk: piAiEcPatchPresent(), enforced: _relayPfEnforced } }); /* §七 序3: 守卫健康面(宿主观测, 单向流出) */
					} catch (e) { body = JSON.stringify({ ok: false, error: errText(e) }); }
					res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
					res.end(body);
				},
			}));
			ctx.effect(() => webServer.register({
				kind: "exact",
				path: "/moa-native/efforts.json",
				handler: async (req, res) => {
					if (connGuard(req, res)) return;
					const u = new URL(req.url, "http://x");
					const provider = u.searchParams.get("provider") || "", model = u.searchParams.get("model") || "";
					let body;
					try {
						const svc = ctx.get("nativeCfg");
						body = JSON.stringify(await svc.efforts(provider, model));
					} catch (e) { body = JSON.stringify({ ok: false, error: errText(e), efforts: null }); }
					res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
					res.end(body);
				},
			}));
			ctx.effect(() => webServer.register({
				kind: "exact",
				path: "/moa-native/trace-archive.json",
				handler: async (req, res) => {
					if (connGuard(req, res)) return;
					const u = new URL(req.url, "http://x");
					const date = (u.searchParams.get("date") || "").replace(/[^0-9]/g, "").slice(0, 8);
					let body;
					try {
						if (!/^\d{8}$/.test(date)) { body = JSON.stringify({ ok: false, error: "date=YYYYMMDD required" }); }
						else {
							const text = traceArchiveRead(date);
							const lines = text.split("\n").filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
							body = JSON.stringify({ ok: true, date, count: lines.length, entries: lines.slice(-100).reverse() });
						}
					} catch (e) { body = JSON.stringify({ ok: false, error: errText(e) }); }
					res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
					res.end(body);
				},
			}));
		ctx.effect(() => webServer.register({
			kind: "exact",
			path: "/moa-native/trace.json",
			handler: async (req, res) => {
				if (connGuard(req, res)) return;
				const u = new URL(req.url, "http://x");
				const limit = Math.min(Math.max(parseInt(u.searchParams.get("limit") || "60", 10) || 60, 1), TRACE_MAX);
				const ws = (u.searchParams.get("ws") || "").trim(); /* 工作区隔离闸: 非空=只返回该 ws 的轮次 */
				let body;
				try {
					const all = traceRing.slice(-limit).reverse(); /* 新→旧 */
					/* ws 过滤(entry.ws 优先, 旧行动态反查) */
					const filtered = ws ? all.filter((e) => { const w = e.ws || wsOf(e.sessionId); return w === ws; }) : all;
					/* 会话聚合(L1 列表数据源) */
					const bySid = new Map();
					for (const e of filtered) {
						const sid = e.sessionId || "(unknown)";
						let g = bySid.get(sid);
						if (!g) { g = { sid, ws: e.ws || wsOf(e.sessionId) || null, turns: 0, firstTs: e.ts, lastTs: e.ts, recipes: new Set(), running: false }; bySid.set(sid, g); }
						g.turns++;
						if (e.ts < g.firstTs) g.firstTs = e.ts;
						if (e.ts > g.lastTs) g.lastTs = e.ts;
						if (e.recipe) g.recipes.add(e.recipe);
						if (e.status === "running" || (e.agg && e.agg.status === "running")) g.running = true;
					}
					const sessions = [...bySid.values()].sort((a, b) => b.lastTs - a.lastTs).map((g) => ({ ...g, recipes: [...g.recipes] }));
					/* 借鉴点②: refs/agg 统计聚合(基于过滤后轮次) */
					const refStats = new Map();
					let aggCalls = 0, aggMs = 0, aggChars = 0, aggFails = 0;
					for (const e of filtered) {
						for (const r of (e.refs || [])) {
							const key = (r.provider || "?") + "/" + (r.model || "?") + (r.effort ? "@" + r.effort : "");
							let s = refStats.get(key);
							if (!s) { s = { key, calls: 0, ms: 0, chars: 0, fails: 0, timeouts: 0, salvaged: 0 }; refStats.set(key, s); }
							s.calls++;
							if (Number.isFinite(r.ms)) s.ms += r.ms;
							if (Number.isFinite(r.chars)) s.chars += r.chars;
							if (r.status === "failed") s.fails++;
							/* v4.4.0: timeout 独立终态必须同时计入失败统计——否则新增 timeout 态会让"该路失败"从
							 * 失败率里静默消失(比不加标记更糟: 用户看到 0 失败却少一路意见)。单列 timeouts 字段。 */
							if (r.status === "timeout") { s.fails++; s.timeouts++; }
							/* v4.4.0: salvaged(思考兜底)单列, **不计入 fails**——它是一条成功但内容异源的路
								* (正文=思考原文顶替), 与 timeout(失败)语义相反, 混进失败率会误导。 */
							if (r.salvaged) s.salvaged++;
						}
						if (e.agg) { aggCalls++; if (Number.isFinite(e.agg.ms)) aggMs += e.agg.ms; if (Number.isFinite(e.agg.chars)) aggChars += e.agg.chars; if (e.agg.status === "failed") aggFails++; }
					}
					const stats = {
						refs: [...refStats.values()].map((s) => ({ ...s, avgMs: s.calls ? Math.round(s.ms / s.calls) : 0, avgChars: s.calls ? Math.round(s.chars / s.calls) : 0 })).sort((a, b) => b.calls - a.calls),
						agg: { calls: aggCalls, avgMs: aggCalls ? Math.round(aggMs / aggCalls) : 0, avgChars: aggCalls ? Math.round(aggChars / aggCalls) : 0, fails: aggFails },
					};
					/* 借鉴点①: 成本估算(读时计算不落盘——价格表会变)。
					 * ★ [2026-12-05 批次B·费用实际记录] 旧实现只认 config.prices(生产 config **无该键** ⇒ 整段落空
					 *   ⇒ trace.json 的 cost 恒为 null), 且只算**输出侧** chars/2 粗估(input 侧 p.in 从未被读)。
					 *   新实现: ①价表走**盘上 RMB 价表**(loadTracePricing), 与 usage-ledger/lib.mjs 同源同单位
					 *   (元/百万 token) ⇒ 看板与 trace 数字可比, 不引入第四套价表;
					 *   ②token 优先用 provider 的**真实 usage**(refs 侧由 callRef 的 usage chunk 落进 entry.refs[i].usage;
					 *   agg 侧 usage 已随会话日志被 usage-ledger 记账 ⇒ **此处不重复计 agg 的 token**, 只计 refs);
					 *   ③无 usage 时回退 chars/2 粗估(保留旧行为作兜底, 并在 note 里标明口径)。
					 *   ⚠ config.prices 仍被支持(优先级最高, 供用户手动覆盖), 但不再是唯一来源。 */
					let prices = null, cost = null;
					try {
						const raw = JSON.parse(readFileSync(NATIVE_CONFIG_PATH, "utf8"));
						if (raw && raw.prices && typeof raw.prices === "object") prices = raw.prices;
					} catch { /* config 无 prices → 走盘上价表 */ }
					{
						const disk = loadTracePricing();
						/* 价表合并: 盘上价表为底, config.prices 覆盖(键形如 "prov/model") */
						const priceOf = (provider, model, effort) => {
							if (!provider || !model) return null;
							const pm = provider + "/" + model;
							if (prices) {
								const p = prices[pm] || prices[provider + "/" + model + (effort ? "@" + effort : "")] || prices[provider];
								if (p && (Number.isFinite(p.in) || Number.isFinite(p.out) || Number.isFinite(p.cache))) return p;
							}
							const dp = disk.priceOf(provider, model);
							return dp;
						};
						let c = 0, matched = false;
						let refsChars = 0, refsIn = 0, refsOut = 0, refsCache = 0, refsWithUsage = 0, refsNoUsage = 0;
						for (const e of filtered) {
							for (const r of (e.refs || [])) {
								if (Number.isFinite(r.chars)) refsChars += r.chars;
								const u = r.usage;
								const p = priceOf(r.provider, r.model, r.effort);
								if (u && Number.isFinite(u.inputTokens)) {
									/* 真实 token: inputTokens=未缓存输入, cacheReadTokens/cacheWriteTokens 分列(DSH 契约) */
									const inTok = Number.isFinite(u.inputTokens) ? u.inputTokens : 0;
									const outTok = Number.isFinite(u.outputTokens) ? u.outputTokens : 0;
									const cacheTok = (Number.isFinite(u.cacheReadTokens) ? u.cacheReadTokens : 0) + (Number.isFinite(u.cacheWriteTokens) ? u.cacheWriteTokens : 0);
									refsIn += inTok; refsOut += outTok; refsCache += cacheTok; refsWithUsage++;
									if (p) {
										if (Number.isFinite(p.in)) c += (inTok / 1e6) * p.in;
										if (Number.isFinite(p.out)) c += (outTok / 1e6) * p.out;
										if (Number.isFinite(p.cache)) c += (cacheTok / 1e6) * p.cache;
										matched = true;
									}
								} else {
									refsNoUsage++;
									if (p && Number.isFinite(p.out)) { c += ((r.chars || 0) / 2 / 1e6) * p.out; matched = true; } /* 回退: chars/2 粗估输出侧 */
								}
							}
						}
						if (matched) {
							const totalTok = refsIn + refsOut + refsCache;
							cost = {
								costRmb: Math.round(c * 10000) / 10000,
								refsChars, refsIn, refsOut, refsCache, refsWithUsage, refsNoUsage,
								totalTok,
								/* 口径说明: refs 真实 usage 优先(输入/输出/缓存三档分别计价); 无 usage 的路回退 chars/2 粗估输出侧;
								 * 模型未入价表时落 provider 级兜底价(同 usage-ledger 既有口径);
								 * agg token **不在此计**(agg usage 已随会话日志由 usage-ledger 记账, 计两遍=双计)。 */
								note: "refs 侧真实 usage 计价(元/百万, 与 usage-ledger 同源价表); 无 usage 的路回退 chars/2 粗估输出侧; 模型未入价表走 provider 兜底价; agg 不在此计(已随会话日志记账, 避免双计)",
								pricingSource: prices ? "config.prices + 盘上价表" : "盘上价表",
							};
						}
					}
					/* 可选工作区清单(下拉数据; 全 ring 扫) */
					const wss = new Set();
					for (const e of traceRing) { const w = e.ws || wsOf(e.sessionId); if (w) wss.add(w); }
					body = JSON.stringify({ ok: true, entries: filtered, capacity: TRACE_MAX, totalTurns, sessions, stats, prices, cost, workspaces: [...wss].sort() });
				} catch (e) { body = JSON.stringify({ ok: false, error: errText(e) }); }
				res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
				res.end(body);
			},
		}));
			ctx.effect(() => webServer.register({
				kind: "exact",
				path: "/moa-native/live.json",
				/* §十三 v17: dock 数据源——当前会话最新 trace entry 的精简实时视图(零新增埋点, ring 逐事件更新) */
				handler: async (req, res) => {
					if (connGuard(req, res)) return;
					const u = new URL(req.url, "http://x");
					const sid = u.searchParams.get("sid") || "";
					let found = null;
					for (let i = traceRing.length - 1; i >= 0; i--) {
						const e = traceRing[i];
						if (!sid || e.sessionId === sid) { found = e; break; }
					}
					const body = found ? { ok: true, entry: {
						sid: found.sessionId, seq: found.seq, turnInSession: Number.isFinite(found.turnInSession) ? found.turnInSession : null,
						kind: found.kind || "fanout", mode: found.mode || "?", recipe: found.recipe || null, status: found.status, ts: found.ts, finishedAt: found.finishedAt || null,
						cached: found.cached || null,
						/* v4.4.0: beat/lane 下发(dock 显示"本拍=定调/巡检/冻结")——拍位本只存宿主侧 trace, live.json 投影层丢弃,
						 * 用户无从判断当前是定调拍还是巡检拍(2026-11-03 用户实锤)。编排词汇仅此可见, 不进 guidance。 */
						beat: found.beat || null, lane: found.lane || null,
						/* 【节拍可观测·2026-12-14】relay 节拍字段下发(dock 显示"第N步·segX/Y·轮M·新轮旗舰")——
						 * 原投影丢弃 relay 段 ⇒ 轮内第 3 拍切到 flash 段时 dock 只显模型名, 用户误读为「userturn 没走旗舰」(2026-12-14 实锤)。
						 * 非 relay 条目(fanout/cache)无该字段 ⇒ null; 老归档行无 reset ⇒ false, 渲染侧容错。 */
						relay: found.relay ? { step: found.relay.step, seg: (Number.isFinite(found.relay.segIndex) ? found.relay.segIndex : -1) + 1, segCount: found.relay.segCount || 0, turnSeq: found.relay.turnSeq, reset: !!found.relay.reset } : null,
						refs: (found.refs || []).map((r) => ({ n: String(r.label || "?").split("/").pop(), s: r.status, ms: r.status === "running" ? Date.now() - r.startTs : (r.ms || 0), c: r.chars || 0, e: r.err ? sanitizeErr(r.err) : null, sv: r.salvaged ? 1 : 0 })),
						/* v4.4.0: agg 优先取终态 entry.agg, refs 在跑期间回落 aggPlan(规划期即知聚合器是谁)——
						 * 原投影 refs 未完时 agg=null → dock 只能显示"AGG: 等待 refs", 拿不到模型名。
						 * plan=true 表示"规划中未起跑", 老归档行无 aggPlan → 两级回落不炸渲染。 */
						agg: found.agg
							? { s: found.agg.status, ms: found.agg.status === "running" ? Date.now() - found.agg.startTs : (found.agg.ms || 0), c: found.agg.chars || 0, m: String(found.agg.model || "").split("/").pop() }
							: (found.aggPlan ? { s: "pending", ms: 0, c: 0, m: String(found.aggPlan.model || "").split("/").pop(), plan: true } : null),
					} } : { ok: true, entry: null };
					res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
					res.end(JSON.stringify(body));
				},
			}));
		/* §二十一 eval: A/B 盲测端点——moa-native(伪 provider 完整管线) vs 直连单模型。
		 * POST /moa-native/eval.json {dataset?, limit?, offset?, arms?, baseline?, judges?} → 后台 run;
		 * GET  /moa-native/eval.json?run=<id> 查进度/summary; 无参列历史 runs。
		 * 设计: 每题双路生成(A=provider 'moa-native' 触发拦截器 refs→guidance→agg 完整管线,
		 * 并用 traceRing 自检 fanout 真跑防 purpose 直转静默绕过; B=直接单模型) →
		 * 每 (arm, judge) 位置互换判两遍([[A]]/[[B]]/[[tie]]) → 逐事件 append 落盘可审计。 */
		ctx.effect(() => {
			const EVAL_DIR = join(homedir(), ".dsh", "moa-native-eval");
			/* v4.4.0: eval 死线上调——eval A 臂跑完整管线(refs→guidance→agg), refs 单路死线已放宽到 600s,
			 * 与本 eval 死线同值 → 一路贴死线再叠 agg 必然超线, MoA 臂会被系统性误判为超时(A/B 盲测结论失真)。
			 * 属"放宽 refs 闸"的下游必改项, 非顺手改。 */
			const EVAL_IDLE_MS = 600000, EVAL_DEADLINE_MS = 1200000;
			const EVAL_MAX_LIMIT = 100, EVAL_MAX_BODY = 8 * 1024 * 1024;
			/* §二十一 白名单根: 配置化(loadConfig.evalDatasetRoots)热读(改 config 即生效);
			 * resolve 规范化在此处(与 dp 同形态 startsBy), ~/.dsh 根(EVAL_DIR)恒在兜底 */
			const evalAllowRoots = () => {
				const roots = [EVAL_DIR];
				for (const r of loadConfig().evalDatasetRoots || []) roots.push(resolve(r));
				return roots;
			};
			const evalJobs = new Map();
			const JUDGE_SYS = "You are an impartial judge comparing two AI responses to the same question. Work strictly in this order: (1) For each response separately, silently assess correctness, completeness, reasoning quality, and helpfulness — identify at least one concrete strength or flaw per response as evidence. Do NOT let presentation order, length, or formatting influence you (ignore length/formatting differences unless they harm clarity). (2) Only after that assessment, write a brief comparison (2-4 sentences) of the concrete differences that matter. (3) End your reply with exactly one verdict line: [[A]] if Response A is better, [[B]] if Response B is better, [[tie]] if they are equally good.";
			const evalCall = async (llm, spec, messages, system) => {
				const base = { provider: spec.provider, model: spec.model, ...(spec.effort ? { reasoningEffort: spec.effort } : {}), ...(Number.isFinite(spec.temperature) ? { temperature: spec.temperature } : {}), ...(system ? { system } : {}), messages };
				let o = base;
				try { o = await llm.resolveCallConfig(base); } catch { o = base; }
				delete o.purpose; /* purpose 标记走 compaction 通道会绕过 MoA 拦截器直转 agg——eval 必须走完整管线 */
				const t0 = Date.now();
				let text = "", reasoning = "", usage = null, finish = null;
				const ctl = new AbortController();
				let idleTimer = null, deadlineTimer = null;
				const touch = () => { clearTimeout(idleTimer); idleTimer = setTimeout(() => { try { ctl.abort(new Error("STREAM_IDLE:" + Math.round(EVAL_IDLE_MS / 1000) + "s 无 chunk")); } catch { /* noop */ } }, EVAL_IDLE_MS); if (idleTimer && typeof idleTimer.unref === "function") idleTimer.unref(); };
				deadlineTimer = setTimeout(() => { try { ctl.abort(new Error("EVAL_DEADLINE:" + Math.round(EVAL_DEADLINE_MS / 1000) + "s 总超时")); } catch { /* noop */ } }, EVAL_DEADLINE_MS);
				if (deadlineTimer && typeof deadlineTimer.unref === "function") deadlineTimer.unref();
				touch();
				try {
					for await (const c of llm.stream({ ...o, signal: ctl.signal })) {
						touch();
						if (c.type === "text-delta" && c.text) text += c.text;
						else if (c.type === "reasoning-delta" && c.text) reasoning += c.text;
						else if (c.type === "usage") usage = c.usage;
						else if (c.type === "finish") finish = c.reason;
					}
				} catch (e) {
					return { ok: false, err: errText(e), text: text.slice(0, 2000), usage, ms: Date.now() - t0 };
				} finally { clearTimeout(idleTimer); clearTimeout(deadlineTimer); }
				if (!text.trim() && reasoning) text = reasoning; /* thinking 模型 max-tokens 耗尽兜底(callRef 同款) */
				if (!text.trim()) {
					const fk = finish ? (finish.kind || "null") : "no-finish";
					const fd = finish && finish.failure ? (finish.failure.code + ":" + finish.failure.message).slice(0, 120) : "";
					return { ok: false, err: "空输出(finish=" + fk + (fd ? " " + fd : "") + ")", text: "", usage, ms: Date.now() - t0 };
				}
				const finErr = finish && finish.kind === "error" ? ((finish.failure && finish.failure.code) || "error") : null;
				return { ok: !finErr, err: finErr, text, usage, ms: Date.now() - t0 };
			};
			const extractVerdict = (t) => {
				const ms = [...String(t || "").matchAll(/\[\[\s*(A|B|tie)\s*\]\]/gi)];
				return ms.length ? ms[ms.length - 1][1].toLowerCase() : null;
			};
			const judgeOnce = async (llm, judge, prompt, ra, rb) => {
				const txt = "[Question]\n" + prompt + "\n\n[Response A]\n" + ra + "\n\n[The conversation ends]\n\n[Response B]\n" + rb + "\n\n[The conversation ends]\n\nWhich response is better? End with exactly one line: [[A]], [[B]] or [[tie]].";
				const msgs = [{ role: "user", content: [{ type: "text", text: txt }] }];
				let r;
				try {
					r = await evalCall(llm, { ...judge, temperature: 0 }, msgs, JUDGE_SYS); /* judge-v2: 低温判决(噪声主源修复) */
					if (!r.ok && r.err && /temperature/i.test(String(r.err))) r = await evalCall(llm, judge, msgs, JUDGE_SYS); /* 端点拒绝温度参数时裸回退 */
				}
				catch (e) { return { verdict: null, text: "", ms: null, err: errText(e) }; }
				return { verdict: r.ok ? extractVerdict(r.text) : null, text: r.ok ? r.text : "", ms: Number.isFinite(r.ms) ? r.ms : null, err: r.err || null };
			};
			const summarize = (dir, armNames) => {
				try {
					const rd = (f) => { try { return readFileSync(join(dir, f), "utf8").split("\n").filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };
					const gens = rd("gen.jsonl"), jdgs = rd("judge.jsonl");
					const genStats = {};
					for (const g of gens) {
						const k = g.arm || "?";
						if (!genStats[k]) genStats[k] = { n: 0, ok: 0, chars: 0, ms: 0, inTok: 0, outTok: 0, cacheRead: 0, moaPipeline: 0 };
						const s = genStats[k];
						s.n++; if (g.ok) s.ok++;
						if (Number.isFinite(g.chars)) s.chars += g.chars;
						if (Number.isFinite(g.ms)) s.ms += g.ms;
						const u = g.usage || {};
						if (Number.isFinite(u.inputTokens)) s.inTok += u.inputTokens;
						if (Number.isFinite(u.outputTokens)) s.outTok += u.outputTokens;
						if (Number.isFinite(u.cacheReadTokens)) s.cacheRead += u.cacheReadTokens;
						if (g.moaPipeline) s.moaPipeline++;
					}
					for (const s of Object.values(genStats)) { s.avgChars = s.n ? Math.round(s.chars / s.n) : 0; s.avgMs = s.n ? Math.round(s.ms / s.n) : 0; }
					/* 裁决合成双口径(judge-v2): win/lose/tie=strict 保守口径(两序不一致→tie, 跨judge不一致→tie, 向后兼容旧读法);
					 * avgWin/avgLose/avgTie/avgScore=Arena 官方口径(每judge两序平均分 a=1/tie=0.5/b=0 → 跨judge平均 → 题级均值, 连续量) */
					const byQJ = new Map();
					for (const j of jdgs) {
						const k = j.qid + "|" + j.pair + "|" + j.judge;
						if (!byQJ.has(k)) byQJ.set(k, {});
						const slot = j.order === "ba" ? "v2" : "v1";
						let v = j.skipped ? null : (j.verdict || null);
						if (v && slot === "v2") v = v === "a" ? "b" : (v === "b" ? "a" : "tie");
						byQJ.get(k)[slot] = v;
					}
					const byQ = new Map();
					for (const [k, v] of byQJ) {
						const jv = (v.v1 && v.v1 === v.v2) ? v.v1 : "tie";
						const sc = (x) => x === "a" ? 1 : x === "b" ? 0 : 0.5;
						const avgJ = (v.v1 && v.v2) ? (sc(v.v1) + sc(v.v2)) / 2 : null; /* 该 judge 两序平均 */
						const sep = k.indexOf("|");
						const qid = k.slice(0, sep), pair = k.slice(sep + 1, k.lastIndexOf("|"));
						if (!byQ.has(pair)) byQ.set(pair, new Map());
						const cur = byQ.get(pair).get(qid) || { stricts: [], avgs: [] };
						cur.stricts.push(jv);
						if (avgJ !== null) cur.avgs.push(avgJ);
						byQ.get(pair).set(qid, cur);
					}
					const pairs = {};
					for (const pair of armNames) {
						const t = { win: 0, lose: 0, tie: 0, judged: 0, avgWin: 0, avgLose: 0, avgTie: 0, avgScore: null };
						const m = byQ.get(pair) || new Map();
						let sSum = 0, sN = 0;
						for (const cur of m.values()) {
							t.judged++;
							/* strict: 跨 judge 一致才定论 */
							const s0 = cur.stricts[0];
							const sv = cur.stricts.every((x) => x === s0) ? s0 : "tie";
							if (sv === "a") t.win++; else if (sv === "b") t.lose++; else t.tie++;
							/* avg: 题分=各 judge 平均分的均值(Arena 官方 style) */
							if (cur.avgs.length) {
								const qs = cur.avgs.reduce((x, y) => x + y, 0) / cur.avgs.length;
								sSum += qs; sN++;
								if (qs > 0.5) t.avgWin++; else if (qs < 0.5) t.avgLose++; else t.avgTie++;
							}
						}
						if (sN) t.avgScore = Math.round((sSum / sN) * 1000) / 1000;
						pairs[pair] = t;
					}
					writeFileSync(join(dir, "summary.json"), JSON.stringify({ updatedAt: Date.now(), gen: genStats, pairs }, null, 2));
				} catch (e) { console.error("[moa-native/eval] summarize 失败(继续): " + errText(e)); }
			};
			const runEval = async (job) => {
				const append = (f, obj) => { try { appendFileSync(join(job.dir, f), JSON.stringify(obj) + "\n"); } catch { /* noop */ } };
				try {
					for (let i = 0; i < job.questions.length; i++) {
						const q = job.questions[i];
						/* v23.2 并行化: 三路生成并发(A1/A2/baseline 互不依赖)+judge 全并发(2arm×2judge×2order 同时)——
						 * 串行实测单题 40min+(k3.1-pro 单裁 5.5min×8), 50 题将超 30h 不可行 */
						const gens = {};
						await Promise.all(job.armRunners.map(async (arm) => {
							let r;
							try {
								/* v23.1 自检修正: ring 满(TRACE_MAX)后 shift 维持长度不变, slice(ringBefore) 恒空——
								 * 改按末位 seq 单调对比(shift 不影响 seq), 新增 fanout/cache entry 即触发 */
								const ringBefore = arm.spec.provider === PSEUDO ? (traceRing.length ? Number(traceRing[traceRing.length - 1].seq ?? 0) : 0) : -1;
								r = await evalCall(job.llm, arm.spec, [{ role: "user", content: [{ type: "text", text: q.prompt }] }]);
								if (ringBefore >= 0) r.moaPipeline = traceRing.some((e) => e && (e.seq === undefined || Number(e.seq) > ringBefore) && (e.kind === "fanout" || e.kind === "cache"));
							} catch (e) { r = { ok: false, err: errText(e) }; }
							r.qid = q.uid; r.arm = arm.name; r.spec = arm.spec.provider + "/" + arm.spec.model + (arm.spec.effort ? "@" + arm.spec.effort : "");
							r.chars = (r.text || "").length;
							gens[arm.name] = r;
							append("gen.jsonl", r);
						}));
						const b = gens.__baseline__;
						const jThunks = [];
						for (const arm of job.armNames) {
							const a = gens[arm], pairOk = !!(a && a.ok && b && b.ok);
							for (const judge of job.judges) {
								for (const order of ["ab", "ba"]) {
									jThunks.push((async () => {
										let v = null, ms = null, jtext = "";
										if (pairOk) {
											const ra = order === "ab" ? a.text : b.text, rb = order === "ab" ? b.text : a.text;
											const jr = await judgeOnce(job.llm, judge, q.prompt, ra, rb);
											v = jr.verdict; ms = jr.ms; jtext = jr.text || "";
										}
										append("judge.jsonl", { qid: q.uid, pair: arm, judge: judge.provider + "/" + judge.model, order, verdict: v, ms, skipped: !pairOk, ...(jtext ? { text: jtext } : {}) }); /* judge-v2: 判决全文落盘(先分析后verdict过程可审计) */
									})());
								}
							}
						}
						await Promise.all(jThunks);
						job.done = i + 1;
						try { writeFileSync(join(job.dir, "meta.json"), JSON.stringify({ run_id: job.runId, status: "running", done: job.done, total: job.questions.length, ts: Date.now() }, null, 2)); } catch { /* noop */ }
						summarize(job.dir, job.armNames);
					}
					job.status = "done";
				} catch (e) { job.status = "failed"; job.error = errText(e); console.error("[moa-native/eval] run 失败: " + errText(e)); }
				try { writeFileSync(join(job.dir, "meta.json"), JSON.stringify({ run_id: job.runId, status: job.status, error: job.error || null, done: job.done, total: job.questions.length, ts: Date.now() }, null, 2)); } catch { /* noop */ }
				summarize(job.dir, job.armNames);
				try { evalJobs.delete(job.runId); } catch { /* noop */ } /* v25.1: 结束即出表(并发闸只数 running; 历史查询走 meta.json) */
			};
			const readBody = (req) => new Promise((ok2, bad) => {
				const chunks = []; let n = 0;
				req.on("data", (c) => { n += c.length; if (n > EVAL_MAX_BODY) { bad(new Error("body too large")); try { req.destroy(); } catch { /* noop */ } } else chunks.push(c); });
				req.on("end", () => ok2(Buffer.concat(chunks).toString("utf8")));
				req.on("error", bad);
			});
			return webServer.register({
				kind: "exact",
				path: "/moa-native/eval.json",
				handler: async (req, res) => {
					const send = (obj) => { res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }); res.end(JSON.stringify(obj)); };
					if (connGuard(req, res)) return;
					try {
						if (req.method === "POST") {
							const body = JSON.parse((await readBody(req)) || "{}");
							const activeRuns = [...evalJobs.values()].filter((j) => j.status === "running");
							if (activeRuns.length >= 2) return send({ ok: false, error: "已有 " + activeRuns.length + " 个 eval run 在跑(上限 2)——计费保护; 用 GET ?run= 查进度" }); /* v25.1 审计修复: eval 并发/成本闸 */
							const limit = Math.min(Math.max(parseInt(body.limit ?? 20, 10) || 20, 1), EVAL_MAX_LIMIT);
							const offset = Math.max(parseInt(body.offset ?? 0, 10) || 0, 0);
							const allowRoots = evalAllowRoots();
							const dp = resolve(String(body.dataset || join(EVAL_DIR, "data", "questions.jsonl")));
							const underRoot = (p, r) => { const n = (x) => String(x).replace(/\\/g, "/").replace(/\/+$/, ""); return n(p) === n(r) || n(p).startsWith(n(r) + "/"); }; /* v25.1 审计修复: 前缀比对改路径边界(旧 startsWith 兄弟目录穿透: 根 D:\a 放行 D:\a-evil) */
							if (!allowRoots.some((r) => underRoot(dp, r))) return send({ ok: false, error: "dataset 路径不在白名单内(仅 " + allowRoots.join(" | ") + ")" });
							const lines = readFileSync(dp, "utf8").split("\n").filter((l) => l.trim());
							const all = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((x) => x && typeof x.prompt === "string" && x.prompt.trim());
							const questions = all.slice(offset, offset + limit).map((x, i) => ({ uid: String(x.uid || "q" + (offset + i)), prompt: x.prompt }));
							if (!questions.length) return send({ ok: false, error: "题集为空(path=" + dp + ", offset=" + offset + ")" });
							const arms = (Array.isArray(body.arms) && body.arms.length ? body.arms : [{ name: "G53全量MOA" }, { name: "default" }]).map((a) => (typeof a === "string" ? { name: a } : a));
							const baseline = body.baseline && body.baseline.provider ? body.baseline : { provider: "zai-coding-cn", model: "glm-5.4", effort: "max" };
							const judges = (Array.isArray(body.judges) && body.judges.length ? body.judges : [{ provider: "kimi-coding", model: "k3.1-pro" }, { provider: "deepseek-official", model: "deepseek-v4-pro" }]).filter((j) => j && j.provider && j.model);
							const runId = new Date().toISOString().replace(/[-:T.]/g, "").slice(0, 14) + "-" + Math.random().toString(36).slice(2, 6);
							const dir = join(EVAL_DIR, runId);
							mkdirSync(dir, { recursive: true });
							const armSpec = (a) => a.provider ? { provider: a.provider, model: a.model, effort: a.effort } : { provider: PSEUDO, model: a.model || a.name, effort: a.effort };
							const job = {
								runId, dir, questions, judges, llm: ctx.llm,
								armNames: arms.map((a) => a.name),
								armRunners: [...arms.map((a) => ({ name: a.name, spec: armSpec(a) })), { name: "__baseline__", spec: baseline }],
								status: "running", done: 0, error: null,
							};
							evalJobs.set(runId, job);
							writeFileSync(join(dir, "meta.json"), JSON.stringify({ run_id: runId, status: "running", done: 0, total: questions.length, dataset: dp, offset, limit, arms: job.armNames, baseline, judges, ts: Date.now() }, null, 2));
							runEval(job).catch(() => { /* runEval 内部已兜 */ });
							console.log("[moa-native/eval] run " + runId + " 启动: " + questions.length + " 题 × [" + job.armNames.join("+") + "] vs " + baseline.provider + "/" + baseline.model + (baseline.effort ? "@" + baseline.effort : "") + ", judges=" + judges.map((j) => j.provider + "/" + j.model).join("+"));
							return send({ ok: true, run_id: runId, total: questions.length, dir, query: "GET /moa-native/eval.json?run=" + runId });
						}
						const u = new URL(req.url, "http://x");
						const run = u.searchParams.get("run");
						if (run) { if (!/^\d{8,14}-[a-z0-9]{1,8}$/.test(run)) return send({ ok: false, error: "run 参数非法: 仅接受 <8-14位时间戳>-<1-8位小写字母数字> 的 run id" }); const __runDir = resolve(EVAL_DIR, run); const __norm = (x) => String(x).replace(/\\/g, "/").replace(/\/+$/, ""); if (__norm(__runDir) !== __norm(EVAL_DIR) && !__norm(__runDir).startsWith(__norm(EVAL_DIR) + "/")) return send({ ok: false, error: "run 参数非法: 解析后不在 eval 目录内" });
							const job = evalJobs.get(run);
							if (job) {
								let summary = null;
								try { summary = JSON.parse(readFileSync(join(job.dir, "summary.json"), "utf8")); } catch { /* noop */ }
								return send({ ok: true, run: { id: run, status: job.status, done: job.done, total: job.questions.length, error: job.error, dir: job.dir }, summary });
							}
							try {
								const summary = JSON.parse(readFileSync(join(__runDir, "summary.json"), "utf8"));
								const meta = JSON.parse(readFileSync(join(__runDir, "meta.json"), "utf8"));
								return send({ ok: true, run: meta, summary });
							} catch { return send({ ok: false, error: "run 不存在: " + run }); }
						}
						let runs = [];
						try { runs = readdirSync(EVAL_DIR).filter((d) => /^\d{8,14}-/.test(d)).sort().reverse().slice(0, 20).map((d) => { try { return JSON.parse(readFileSync(join(EVAL_DIR, d, "meta.json"), "utf8")); } catch { return { run_id: d, status: "?" }; } }); } catch { /* noop */ }
						return send({ ok: true, eval_dir: EVAL_DIR, runs });
					} catch (e) { return send({ ok: false, error: errText(e) }); }
				},
			});
		});
			console.log("[moa-native] panel.json HTTP 端点已注册(v8 数据直读通道+efforts 惰性端点+trace 归档读取+live dock+eval 盲测)"); try { ctx.effect(() => webServer.register({ kind: "exact", path: "/moa-native/toolupdate.json", handler: async (req, res) => { if (connGuard(req, res)) return; let body; try { body = JSON.stringify(await buildToolUpdateTable(ctx)); } catch (e) { body = JSON.stringify({ ok: false, error: errText(e) }); } res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }); res.end(body); } })); } catch (e) { console.error("[moa-native] toolupdate.json 端点注册失败: " + errText(e)); }
		});
	} catch (e) { console.error("[moa-native] panel.json 端点注册失败: " + errText(e)); }

	// M4.2: 面板数据通道(nativeCfg service + remote 网关; list/models/save, 保存热生效)
	ctx.effect(() => {
		let __gw = null, __off = false;
		try {
			const readRaw = () => { try { return JSON.parse(readFileSync(NATIVE_CONFIG_PATH, "utf8")); } catch { return {}; } };
			ctx.provide("nativeCfg", {
				async list() {
					const raw = readRaw();
					const cfg = loadConfig();
					const offCatalogWarn = scanOffCatalog(cfg, await catalogSnapshot(ctx)); /* v4.5.3: 表外扫描(30s TTL 目录快照), 结果随 effective.warnings 下发 */
					/* M4.4.1 诊断: raw 原样打印(定位 client 显示 fallback 的丢失层) */
					if (cfg.debug) { try { console.log("[moa-native] list 诊断: raw=" + JSON.stringify(raw).slice(0, 500)); } catch { /* noop */ } } /* v25.1: 诊断行挂 debug 闸(原每次打开面板打 500 字配置进日志) */
					/* M4.4.2 fix: rawJson 字符串直通——浏览器端 typert 对嵌套对象结果做字段过滤
					 * (实测: mode/cadence 标量幸存, refs 数组/aggregator 被滤), JSON 字符串不受对象解码影响; raw 保留兼容 */
					return { ok: true, rawJson: JSON.stringify(raw), raw, effective: { mode: cfg.mode, recipe: cfg.recipe, recipes: cfg.recipes, refs: cfg.refs, aggregator: cfg.aggregator, disabledModels: cfg.disabledModels, promptLang: cfg.promptLang, injectionDefault: injDefaultOf(cfg), injectionDefaultZh: INJECTION_DEFAULT_TEXT, injectionDefaultEn: INJECTION_DEFAULT_TEXT_EN, aggInjection: cfg.aggInjection || AGG_INJ_DEFAULT_NAME, aggInjections: cfg.aggInjections || {}, aggInjDefault: aggDisciplineDefaultOf(cfg), aggInjDefaultZh: AGG_DISCIPLINE_DEFAULT_TEXT, aggInjDefaultEn: AGG_DISCIPLINE_DEFAULT_TEXT_EN, aggInjForRefsBlank: aggDisciplineForRefsBlankOf(cfg), aggInjForRefsBlankZh: AGG_DISCIPLINE_FORREFSBLANK_TEXT, aggInjForRefsBlankEn: AGG_DISCIPLINE_FORREFSBLANK_TEXT_EN, mechF: (cfg.promptLang === "en") ? MECH_F_EN : MECH_F, mechFZh: MECH_F, mechFEn: MECH_F_EN, mechR: MECH_R, routeTrack: cfg.routeTrack, routeTrackEffective: (routeTrackCached() === "auto" ? "auto(能力检测)" : routeTrackCached()), warnings: offCatalogWarn ? (cfg.warnings || []).concat([offCatalogWarn]) : (cfg.warnings || []) } }; /* v4.5.3: warnings 并入表外扫描结果 */ /* v4.4.0: effective 各内置文本随 prompt_lang 解析(单一事实源) + promptLang 下发; 2026-11-04 补: 四件内置文本 zh/en 双变体齐下发(mechFZh/En·injectionDefaultZh/En·aggInjDefaultZh/En·aggInjForRefsBlankZh/En)——面板 🌐 切换即时显示对应语言(不等保存), 单字段(随已存语言)保留向后兼容; 2026-11-05 补: routeTrack 轨道逃生舱可见性(当前配置值 + 实际生效形态) */
				},
				async models() {
					const out = { providers: {}, slots: {}, runtime_ok: false, effortsBy: {} };
					/* 源1: DSH 运行时实时枚举(权威; dsh-moa 同款——listModels 必须 await, 漏 await
					 * 则 Array.isArray(Promise)=false 整体落空, 2026-09-11 实证) */
					try {
						const provs = await ctx.llm.listProviders();
						for (const p of (Array.isArray(provs) ? provs : [])) {
							try {
								const midx = typeof p === "string" ? p : (p && (p.id || p.provider || p.name));
								if (!midx) continue;
								out.runtime_ok = true;
								const ms = await ctx.llm.listModels(midx);
								out.providers[midx] = (Array.isArray(ms) ? ms : []).map((m) => (m && typeof m === "object" ? (m.id || m.model || String(m)) : String(m))).filter(Boolean);
							/* §二十九 v4.3.8: per-model 模态随模型表顺路收集(同循环零额外调用, client 徽章数据源) */
							if (!out.modsBy) out.modsBy = {};
							for (const m of (Array.isArray(ms) ? ms : [])) {
								if (m && typeof m === "object" && m.id && Array.isArray(m.inputModalities)) {
									const v = [...new Set(m.inputModalities.filter((x) => x === "text" || x === "image"))];
									if (v.length) out.modsBy[midx + "/" + m.id] = v;
								}
							}
								/* v10: 实时 reasoning.efforts 收集(档位随模型表一次带到端点) */
								for (const m of (Array.isArray(ms) ? ms : [])) {
									if (m && typeof m === "object" && m.id && m.reasoning && Array.isArray(m.reasoning.efforts)) {
										out.effortsBy[midx + "/" + m.id] = m.reasoning.efforts.map((e) => (e && typeof e === "object" ? e.id : String(e))).filter(Boolean);
									}
								}
							} catch (e) { console.error("[moa-native] models: listModels(" + ((typeof p === "string" ? p : (p && p.id)) || "?") + ") 失败: " + errText(e)); }
						}
					} catch (e) { console.error("[moa-native] models: listProviders 失败: " + errText(e)); }
					/* 源2: MoA 注册表兜底(实时枚举不可用/拿不全时, 面板仍有模型可选; dsh-moa 同款) */
					try {
						const reg = JSON.parse(readFileSync(MODEL_REGISTRY_PATH, "utf8"));
						for (const p of (Array.isArray(reg.providers) ? reg.providers : [])) {
							if (!p || typeof p.id !== "string") continue;
							const cur = out.providers[p.id] || [];
							for (const m of (Array.isArray(p.models) ? p.models : [])) {
								if (m && typeof m.id === "string" && !cur.includes(m.id)) cur.push(m.id);
							/* v10b: 注册表静态档位(listModels 返回剥掉 reasoning; reasoningEfforts/thinkingBudgets) */
							const eff = m && (Array.isArray(m.reasoningEfforts) ? m.reasoningEfforts : ((m.thinkingBudgets && typeof m.thinkingBudgets === "object") ? Object.keys(m.thinkingBudgets) : null));
							if (m && typeof m.id === "string" && eff && eff.length) out.effortsBy[p.id + "/" + m.id] = eff;
							}
							if (cur.length) out.providers[p.id] = cur;
						}
					} catch (e) { console.error("[moa-native] models: 注册表兜底失败: " + errText(e)); }
					try { out.slots = readSlots(); } catch (e) { console.error("[moa-native] models: readSlots 失败: " + errText(e)); }
					/* M4.4.1 诊断: 成功路径也打一行摘要(面板打开时一次) */
					console.log("[moa-native] models 诊断: providers=" + Object.keys(out.providers).map((k) => k + "(" + out.providers[k].length + ")").join(",") + " | slots=" + Object.keys(out.slots).length + " | runtime_ok=" + out.runtime_ok);
					if (!Object.keys(out.providers).length) console.error("[moa-native] models: providers 全空(runtime_ok=" + out.runtime_ok + ")——实时与注册表两源皆无数据");
					/* M4.4.2 fix: 同 list——providers/slots 对象走 JSON 字符串直通, 原字段保留兼容 */
					return { ok: true, providersJson: JSON.stringify(out.providers), slotsJson: JSON.stringify(out.slots), effortsJson: JSON.stringify(out.effortsBy), modsJson: JSON.stringify(out.modsBy || {}), runtime_ok: out.runtime_ok, providers: out.providers, slots: out.slots, effortsBy: out.effortsBy, modsBy: out.modsBy || {} };
				},
				/* M4.2.2: 按需单查模型 effort 档位(resolveModel 缓存友好, client 选定模型后调);
				 * resolveModel 不可达(实时目录缺失)时注册表兜底(reasoningEfforts/thinkingBudgets) */
				async efforts(provider, model) {
					try {
						/* v10c: 正确方法名是 resolveModelInfo(LlmRuntime, dsh-llm:2111); resolveModel 在另一类, 实测 not a function */
						const m = await ctx.llm.resolveModelInfo(provider, model);
						const eff = m && m.reasoning && Array.isArray(m.reasoning.efforts) ? m.reasoning.efforts.map((e) => (e && typeof e === "object" ? e.id : String(e))).filter(Boolean) : null;
						return { ok: true, efforts: eff };
					} catch (e) {
						try {
							const reg = JSON.parse(readFileSync(MODEL_REGISTRY_PATH, "utf8"));
							const ent = (reg.providers || []).find((p) => p && p.id === provider);
							const m2 = ent && Array.isArray(ent.models) ? ent.models.find((x) => x && x.id === model) : null;
							const eff = m2 && Array.isArray(m2.reasoningEfforts) ? m2.reasoningEfforts
								: (m2 && m2.thinkingBudgets && typeof m2.thinkingBudgets === "object") ? Object.keys(m2.thinkingBudgets)
								: null;
							if (eff && eff.length) return { ok: true, efforts: eff, source: "registry" };
						} catch { /* 注册表无此条 → 如实报错 */ }
						return { ok: false, error: errText(e), efforts: null };
					}
				},
				/* M4.4: 运行轨迹查询(内存 ring 新→旧; refs advisory 全文在此, 重启即清) */
			async trace(limit) {
				const n = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), TRACE_MAX) : 20;
				return { ok: true, entries: traceRing.slice(-n).reverse(), capacity: TRACE_MAX };
			},
			async save(patch) {
					try {
						if (!patch || typeof patch !== "object") return { ok: false, error: "patch 非对象" };
						const cur = readRaw();
						const next = { ...cur, ...patch };
						/* §二十八: null=显式清除(派生回落)——merge 语义下删键不清存储, 顶层 inputModalities 切回派生依赖此 */
						for (const k of Object.keys(next)) if (next[k] === null) delete next[k];
						/* 阵容字段整体替换语义(refs/recipes/slots/disabled_models 数组/对象由面板发全量) */
						mkdirSync(dirname(NATIVE_CONFIG_PATH), { recursive: true });
						moaAtomicWrite(NATIVE_CONFIG_PATH, JSON.stringify(next, null, 2) + "\n");
						const cfg = loadConfig();
						console.log("[moa-native] 面板保存生效: mode=" + cfg.mode + (cfg.recipe ? " recipe=" + cfg.recipe : " refs=" + cfg.refs.join("+")) + " agg=" + cfg.aggregator);
						return { ok: true, saved: next, effective: { mode: cfg.mode, recipe: cfg.recipe, warnings: cfg.warnings || [] } }; /* v4.4.0 审计修复(client#4): 告警随保存回执即时回显(原 normalizeTiered warn 要重开面板才见) */
					} catch (e) { return { ok: false, error: errText(e) }; }
				},
			}, "nativeCfg.provide");
			/* v25.1 P0: 网关改异步挂载(ensureTypert 失败=纯净安装无此嵌套包, 只降级 typert 通道) */
			ensureTypert().then((T) => {
				if (!T || __off) return;
				try {
					class NativeCfgGateway extends T {
						constructor(c) { super(c, "nativeCfgGw", { namespace: "nativeCfg" }); }
					}
					Object.defineProperty(NativeCfgGateway.prototype, "@deepseek-ai/dsh-typert-protocol/remote-methods", { value: { version: 1, methods: [
						{ method: "list", invocation: { kind: "direct" } },
						{ method: "models", invocation: { kind: "direct" } },
						{ method: "efforts", invocation: { kind: "direct" } },
						{ method: "save", invocation: { kind: "direct" } },
						{ method: "trace", invocation: { kind: "direct" } },
					] } });
					NativeCfgGateway.prototype.list = async () => { const svc = ctx.get("nativeCfg"); return svc ? svc.list() : { ok: false, error: "内部服务不可用" }; };
					NativeCfgGateway.prototype.models = async () => { const svc = ctx.get("nativeCfg"); return svc ? svc.models() : { ok: false, error: "内部服务不可用" }; };
					NativeCfgGateway.prototype.efforts = async (provider, model) => { const svc = ctx.get("nativeCfg"); return svc ? svc.efforts(provider, model) : { ok: false, error: "内部服务不可用", efforts: null }; };
					NativeCfgGateway.prototype.save = async (patch) => { const svc = ctx.get("nativeCfg"); return svc ? svc.save(patch) : { ok: false, error: "内部服务不可用" }; };
					NativeCfgGateway.prototype.trace = async (limit) => { const svc = ctx.get("nativeCfg"); return svc ? svc.trace(limit) : { ok: false, error: "内部服务不可用", entries: [] }; };
					__gw = new NativeCfgGateway(ctx);
					console.log("[moa-native] nativeCfg remote 网关已挂载(面板数据通道)");
				} catch (e) {
					console.error("[moa-native] nativeCfg 网关挂载失败(面板不可用, 斜杠/拦截链不受影响): " + errText(e));
				}
			});
			return () => { __off = true; try { if (__gw && typeof __gw.dispose === "function") __gw.dispose(); } catch { /* noop */ } };
		} catch (e) {
			console.error("[moa-native] nativeCfg 服务注册失败(面板不可用, 斜杠/拦截链不受影响): " + errText(e));
			return () => {};
		}
	}, name + ".cfgGateway");
	/* §九 v13: 启动回填(今日归档→ring, 续号)+ totalTurns 统计——重启后面板直接显示昨日轮次 */
	traceRestore();
	console.log("[moa-native] M4.1 已注册: agent/pre-step(前缀+R/F 模式捕获) + agent/request(路由) + llm/stream(拦截); mode=" + (cfgBoot.mode || "按配方/R兜底") + (cfgBoot.recipe ? " recipe=" + cfgBoot.recipe : " refs=" + cfgBoot.refs.map((r) => (r && typeof r === "object") ? String(r.model || "?") : String(r)).join("+") + " agg=" + cfgBoot.aggregator) + "; cadence=" + (cfgBoot.cadence.kind === "every" ? "every_n×" + cfgBoot.cadence.n : (cfgBoot.cadence.kind === "tiered" ? "tiered·节拍" : "user_turn")) + " + STALE + settle(" + cfgBoot.settle_ms + "ms); fail-loud(refs 无 fallback); 注入模块=" + (Object.keys(cfgBoot.injections || {}).length + 2) + " 枚(默认🔒+空白🔒" + (Object.keys(cfgBoot.injections || {}).length ? "+自建" + Object.keys(cfgBoot.injections).length : "") + "); agg注入=" + (cfgBoot.aggInjection || "agg_default") + "; trace=" + (cfgBoot.trace === false ? "off" : "on(ring" + TRACE_MAX + "+归档回填)"));
	/* v4.4.0: refs 超时闸生效值上日志(配置层生效的可观测面)——闸值来自全局 ref_deadline_ms/ref_idle_ms
	 * 或逐槽 ref_overrides[label].deadline_ms/idle_ms(逐槽优先), 缺省落常量。
	 * 不打这一行=用户改了超时配置却无法从日志确认是否生效(v4.4.0 用户裁定「不要让慢模型被抛弃」的验收缺口)。 */
	console.log("[moa-native] refs 超时闸: deadline=" + cfgBoot.ref_deadline_ms + "ms idle=" + cfgBoot.ref_idle_ms + "ms(逐槽 ref_overrides[label].deadline_ms/idle_ms 优先; 超时=独立终态 timeout, 不盲重试)");
	if (cfgBoot.tiered) console.log("[moa-native] 节拍档: initial=" + cfgBoot.tiered.kind + " n=" + cfgBoot.tiered.n + " m=" + cfgBoot.tiered.m + " anchor=" + cfgBoot.tiered.anchor + " steering=" + cfgBoot.tiered.steering.length + " 路 patrol=" + (cfgBoot.tiered.patrol ? cfgBoot.tiered.patrol.length + " 路" : "沿用 refs"));
	else if (cfgBoot.tieredParams) console.log("[moa-native] 节拍参数表在盘(steering=" + cfgBoot.tieredParams.steering.length + " 路, n=" + cfgBoot.tieredParams.n + ", m=" + cfgBoot.tieredParams.m + ")但顶层 cadence 非 tiered——配方级 cadence=\"tiered\" 命中时按此表点亮"); /* v4.4.0 验证期修复配套: 参数表/激活位解耦的可观测面 */
	/* v4.6 全局模型退化守卫注册(必须在上面的 llm/stream 拦截器【之后】= waterfall 内层):
	 * 内层只包裹真实 adapter 流 ⇒ 每个模型调用恰好一次检测/一次记账, 且不包裹伪路由合成流。 */
	const offGlobalGuard = installGlobalGuard(ctx);
	ctx.effect(() => () => { try { if (typeof offGlobalGuard === "function") offGlobalGuard(); else if (offGlobalGuard && typeof offGlobalGuard.dispose === "function") offGlobalGuard.dispose(); } catch { /* noop */ } }, name + ".globalGuard");
	console.log("[moa-native] 全局退化守卫已注册(llm/stream 内层): 覆盖主会话原生模型流 + subagent + moa/mmoa-native 全部模型流; 检出即中止并标记(账本 ~/.dsh/moa-native-health, 面板「⛔标记」列)");
}

/* ⚠ 2026-11-05 修订: **webServer 从模块级 inject 移出**(llm / tools 保留为真依赖)。
 *   原 `inject = ["llm","tools","webServer"]` = webServer 是**硬依赖** ⇒ 在**没有 webServer 的
 *   宿主**(headless / SDK / ACP)上 fiber 永远 pending ⇒ **整个插件不加载** ⇒
 *   伪 adapter 注册、llm/stream 拦截、/moa 前缀捕获、rc.1 轨的 selection 写入**全部失效**,
 *   只为换取几个面板端点 —— 代价与收益完全失衡。
 *   实测(沙箱 C, 0.2.2-rc.1 headless profile):
 *     "dsh: warning: 2 entries did not activate
 *      moa-native (...): pending (waiting for service: webServer)"
 *   ⇒ 改为: llm/tools 仍是硬依赖(伪 adapter 必须注册、llm/stream 必须拦), 但 **webServer 改成
 *     运行期 ctx.inject(["webServer"], …) 延迟挂载**(apply() 内已有同款写法, 见 webServer 端点块)
 *     ⇒ 面板在 web 宿主照常, 在 headless/SDK 上只是没有面板, **核心能力不受影响**。
 *   ⚠ cordis 无「可选依赖」语义(inject 缺服务 ⇒ fiber pending ⇒ 不激活),
 *     所以「可选」只能靠**运行期 ctx.inject** 实现。 */
const inject = ["llm", "tools"];
export { apply, inject, name }; let __moaAtomicSeq = 0; function moaAtomicWrite(file, data) { __moaAtomicSeq += 1; const tmp = file + ".tmp-" + process.pid + "-" + Date.now() + "-" + __moaAtomicSeq; writeFileSync(tmp, data, "utf8"); renameSync(tmp, file); }
/* ── §三十: toolUpdate / systemPromptUpdate 能力声明(2026-12-25) ─────────────
 * dsh-llm 的 projectToolUpdates(messages, tools, modelInfo.toolUpdate, toolHistory) 按 route 声明分流:
 * 有 toolUpdate → 后加的 tool 以 deferLoading:true 声明 + developer tool-addition 消息追加(保前缀);
 * 无声明 → 整份 tools 重发 + 剥 developer。声明位 = adapter resolveModel()/prepareCall() 的
 * LlmResolvedModelInfo.toolUpdate/systemPromptUpdate(dsh-llm index.ts:804-836, 992-993)。
 * 本段: 伪模型 → 真实 serving 路由(agg; relay 逐段)的声明, ctx.llm.resolveModelInfo 实时读(不缓存),
 * 只在真实路由自己声明时才给伪模型同值(auto, 绝不凭空声明); toolUpdateOverride 可逐 route 覆盖。
 * ⚠ 机制边界(2026-12-25 源码核实): moa-native 的 llm/stream 监听器对 PSEUDO 短接 waterfall(不调
 *   next()) ⇒ 伪模型 modelInfo 不进 dsh-llm adapterStream 的 projectToolUpdates(唯一调用点
 *   index.ts:1106) ⇒ 此声明=元数据层(可观测/request-context), 不改变发往 provider 的请求;
 *   真投影由内层真实 route 的 adapter 自己的 modelInfo 决定(见 toolupdate.json 的分层)。
 * 位置: 本段整体置于文件末尾(export 之后) —— 行号零位移纪律(审计报告 424 处行级引用 + verify-v49
 *   C5/C9 符号:行号对账依赖既有行号)。函数声明提升, const 在模块求值末初始化, apply 之后才被调用。 */
const TOOL_UPDATE_MODES = ["addition-only", "in-history"];
function toolUpdateOverrideOf(cfg, provider, model) {
	const ov = cfg && cfg.toolUpdateOverride;
	if (!ov) return "auto";
	const k = String(provider) + "/" + String(model);
	return Object.prototype.hasOwnProperty.call(ov, k) ? ov[k] : "auto";
}
async function routeToolCapability(ctx, provider, model) {
	/* 真实 route 自己的声明(dsh-llm normalizeModelInfo 已校验; 这里再收紧取值, 非法值按无声明) */
	let toolUpdate, systemPromptUpdate;
	try {
		const m = await ctx.llm.resolveModelInfo(provider, model);
		if (m && TOOL_UPDATE_MODES.includes(m.toolUpdate)) toolUpdate = m.toolUpdate;
		if (m && m.systemPromptUpdate === "in-history") systemPromptUpdate = "in-history";
	} catch { /* 路由解析失败 → 无声明(fail-safe: 不凭空声明) */ }
	return { ...(toolUpdate ? { toolUpdate } : {}), ...(systemPromptUpdate ? { systemPromptUpdate } : {}) };
}
function applyToolUpdateOverride(cap, ov) {
	/* 只作用于伪模型声明层: off=撤 toolUpdate; 补值=改/补声明; systemPromptUpdate 始终随真实路由 */
	const out = { ...cap };
	if (ov === "off") delete out.toolUpdate;
	else if (ov === "addition-only" || ov === "in-history") out.toolUpdate = ov;
	return out;
}
async function servingToolCapability(ctx, provider, model) {
	const cfg = loadConfig();
	const raw = await routeToolCapability(ctx, provider, model);
	const ov = toolUpdateOverrideOf(cfg, provider, model);
	const eff = applyToolUpdateOverride(raw, ov);
	return { provider, model, toolUpdate: eff.toolUpdate || null, systemPromptUpdate: eff.systemPromptUpdate || null, rawToolUpdate: raw.toolUpdate || null, rawSystemPromptUpdate: raw.systemPromptUpdate || null, override: ov };
}
function pseudoCapabilitySources(cfg, pseudoModel) {
	/* 与 pseudoAggContextWindow 同款配方解析: 伪 model 名命中配方 > 面板选定 cfg.recipe > 顶层直配 */
	const R = (cfg.recipes && cfg.recipes[pseudoModel]) || (cfg.recipe && cfg.recipes[cfg.recipe]) || null;
	const nrm = (R && R.relay && typeof R.relay === "object") ? relayChainNormalize(R.relay) : null;
	if (nrm && nrm.ok) return { kind: "relay", srcs: nrm.cfg.chain.map((s, i) => ({ role: "seg" + (i + 1), entry: s.model })), refs: [] };
	return { kind: "fanout", srcs: [{ role: "aggregator", entry: R ? R.aggregator : cfg.aggregator }], refs: (R ? R.refs : cfg.refs) || [] };
}
async function pseudoCapabilityDecl(ctx, pseudoModel) {
	/* 伪模型的 static 声明: 所有 serving 段一致才声明(relay 多段取交集; 不一致/任一段解析失败→不声明)。
	 * 每请求重新解析(不缓存死): 链切段时伪模型无法预知当前段, 故取交集; 当前段能力见 per-request 观测。 */
	const cfg = loadConfig();
	const { kind, srcs } = pseudoCapabilitySources(cfg, pseudoModel);
	const per = [];
	for (const s of srcs) {
		const c = checkedResolve(s.entry, readSlots(), s.role);
		if (c.err) { per.push({ role: s.role, entry: String(s.entry), error: c.err, toolUpdate: null, systemPromptUpdate: null, override: "auto" }); continue; }
		per.push({ role: s.role, ...(await servingToolCapability(ctx, c.ok.provider, c.ok.model)) });
	}
	const agree = (key) => (per.length > 0 && per.every((x) => x[key] === per[0][key])) ? per[0][key] : null;
	const decl = {};
	if (agree("toolUpdate")) decl.toolUpdate = agree("toolUpdate");
	if (agree("systemPromptUpdate")) decl.systemPromptUpdate = agree("systemPromptUpdate");
	return { kind, per, decl };
}
const __toolUpdateAudited = new Set();
async function pseudoCapabilityFields(ctx, pseudoModel) {
	/* 供 resolveModel/prepareCall 展开进 LlmResolvedModelInfo(只带合法取值, 非法值会被 dsh-llm 抛 INVALID_MODEL_INFO) */
	try {
		const d = await pseudoCapabilityDecl(ctx, pseudoModel);
		const sig = pseudoModel + "|" + JSON.stringify(d.decl) + "|" + JSON.stringify(d.per.map((x) => [x.role, x.provider, x.model, x.toolUpdate, x.systemPromptUpdate, x.override]));
		if (!__toolUpdateAudited.has(sig)) {
			__toolUpdateAudited.add(sig);
			console.log("[moa-native] toolUpdate 能力声明: " + pseudoModel + " → " + (d.decl.toolUpdate ? "toolUpdate=" + d.decl.toolUpdate : "toolUpdate=—") + ", " + (d.decl.systemPromptUpdate ? "systemPromptUpdate=" + d.decl.systemPromptUpdate : "systemPromptUpdate=—") + " | serving: " + d.per.map((x) => x.role + "=" + (x.provider ? x.provider + "/" + x.model : "解析失败") + (x.toolUpdate ? "(" + x.toolUpdate + ")" : "(—)")).join(", "));
		}
		return d.decl;
	} catch { return {}; }
}
const TOOL_UPDATE_OBS_MAX = 40; /* 每请求透传观测 ring 容量(初版占位值, 待长链路验证后审视) */
const toolUpdateObsRing = [];
function toolUpdateInputsOf(options) {
	/* 拦截器转发给内层真实 route 的工具更新投影输入(只读快照, 证明 deferLoading/developer 块原样保留) */
	const tools = Array.isArray(options && options.tools) ? options.tools : [];
	const msgs = Array.isArray(options && options.messages) ? options.messages : [];
	let developerMessages = 0, toolAdditionBlocks = 0, toolRemovalBlocks = 0;
	for (const m of msgs) {
		if (!m || m.role !== "developer" || !Array.isArray(m.content)) continue;
		developerMessages++;
		for (const b of m.content) { if (b && b.type === "tool-addition") toolAdditionBlocks++; else if (b && b.type === "tool-removal") toolRemovalBlocks++; }
	}
	const th = options && options.toolHistory;
	return { tools: tools.length, deferLoading: tools.filter((t) => t && t.deferLoading === true).length, developerMessages, toolAdditionBlocks, toolRemovalBlocks, toolHistory: !!th, toolHistoryUpdates: th && Array.isArray(th.updates) ? th.updates.length : 0 };
}
function toolUpdateObsRecord(cfg, options, branch, cap) {
	const inputs = toolUpdateInputsOf(options);
	const rec = { ts: Date.now(), sessionId: (options && options.sessionId) || null, pseudo: String((options && options.model) || ""), branch, route: cap.provider + "/" + cap.model, toolUpdate: cap.toolUpdate || null, systemPromptUpdate: cap.systemPromptUpdate || null, override: cap.override, inputs };
	try { toolUpdateObsRing.push(rec); if (toolUpdateObsRing.length > TOOL_UPDATE_OBS_MAX) toolUpdateObsRing.shift(); } catch { /* noop */ }
	if (cfg && cfg.debug) log(cfg, "info", "toolUpdate 透传[" + branch + "]: " + rec.pseudo + " → " + rec.route + " 声明=" + (rec.toolUpdate || "—") + " | tools=" + inputs.tools + " deferLoading=" + inputs.deferLoading + " developer=" + inputs.developerMessages + " tool-addition=" + inputs.toolAdditionBlocks + " tool-removal=" + inputs.toolRemovalBlocks + " toolHistory=" + (inputs.toolHistory ? "有(" + inputs.toolHistoryUpdates + ")" : "无"), rec.sessionId || undefined);
	return rec;
}
async function buildToolUpdateTable(ctx) {
	/* 静态表: 全部伪模型(default + recipes)→ 真实 serving 路由 → resolved toolUpdate/systemPromptUpdate;
	 * refs 各自 route 单列(仅观测, 不参与伪模型声明)。 */
	const cfg = loadConfig();
	const ids = ["default"].concat(Object.keys(cfg.recipes || {}).filter((k) => !PSEUDO_RESERVED.includes(k)));
	const rows = [];
	for (const id of ids) {
		const d = await pseudoCapabilityDecl(ctx, id);
		const src = pseudoCapabilitySources(cfg, id);
		const refs = [];
		for (const r of src.refs) {
			const e = (r && typeof r === "object") ? r.model : r;
			const c = checkedResolve(e, readSlots(), "ref");
			if (c.err) { refs.push({ role: "ref", entry: String(e), error: c.err }); continue; }
			refs.push({ role: "ref", ...(await servingToolCapability(ctx, c.ok.provider, c.ok.model)) });
		}
		rows.push({ pseudo: id, kind: d.kind, declared: { toolUpdate: d.decl.toolUpdate || null, systemPromptUpdate: d.decl.systemPromptUpdate || null }, serving: d.per, refs });
	}
	return { ok: true, ts: Date.now(), note: "declared=伪模型声明(元数据层); serving/refs=真实路由自身声明(内层投影依据)", override: cfg.toolUpdateOverride || {}, rows, recentRequests: toolUpdateObsRing.slice(-20) };
}
