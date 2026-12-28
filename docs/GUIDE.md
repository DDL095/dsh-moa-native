# moa-native 使用指南(v13/v14 配置即模型+轨迹会话化·四级下钻版)

内生 MoA(generation-time 融合,Hermes 形态):参考模型(refs)并行看上下文给建议,行动模型(aggregator)融合建议后带完整工具循环干活。与 moa 三件套(judgment-time 盲审)并存互补——三件套审结论,moa-native 让每轮回答更强。

> 配套文档:**[docs/INTERFACES.md](docs/INTERFACES.md)**(技术参考+DSH 升级恢复对照)· **[docs/TEST-SOP.md](docs/TEST-SOP.md)**(链路测试手册)· **[docs/DESIGN-CONSOLE.md](docs/DESIGN-CONSOLE.md)**(设计思路·含 §六轨迹观测)

## 一、触发形态(配置即模型)

provider 页 `moa-native` 组 = **default + 每个配方一个条目**,选谁=该会话常驻谁:

| 形态 | 用法 | 说明 |
|---|---|---|
| **常驻 default** | 模型下拉选 `moa-native · default` | 按面板默认配置(出厂=四路 flash 最高档+glm@max 聚合,F 模式) |
| **常驻配方** | 模型下拉选 `moa-native · 「配方名」` | 该会话常驻此配方全套(模式/阵容/cadence/参数) |
| **`/moaR` `/moaF` 斜杠** | 消息以 `/moaR ` 或 `/moaF ` 开头 | 当轮**只临时覆盖参考视野**(R 裁剪/F 镜像; 前缀剥除模型不可见);`/moa `=当轮按绑定模式。阵容/agg/cadence 全部沿用当前条目——斜杠不换"谁来看/多久看一次"。cadence=user_turn 时斜杠轮新指纹必 miss=等效手动强制扇出一次 |
| 兼容遗留 | 选 `moa-native · ref / full` | 直配模式的 R/F 显式入口(保留字) |

**斜杠语义速查(常见误解澄清)**: 斜杠只改「refs 这轮看什么」(R 裁剪视图 / F 全量镜像), **不改阵容、不改 aggregator、不改节奏**——这三样取自该会话常驻的条目(default 或配方)。控制台工作台首屏的「⌨ 斜杠生效预览」实时显示当前编辑目标下 /moaR /moaF 的实际组合, 可直接核对 R/F 与阵容的适配性(小窗 ref 模型选 R 省输入, 1M 窗模型 F 零信息差)。

配方在设置页「配置即模型 · 工作台」新建(详见三);**新配方保存后需重启一次**才出现在 provider 页下拉。

## 二、R 与 F 模式怎么选

默认 **F**(实测最优)。

| | R(裁剪视图) | F(全量 mirror) |
|---|---|---|
| refs 看到什么 | 裁剪摘要(system 丢弃/工具结果折叠/persona 防污染) | 主会话原样镜像(system+工具定义+完整历史+尾部提示) |
| 适用 | 小窗模型/省钱档/上下文污染敏感 | 1M 上下文模型/质量优先 |
| 缓存实测(30 轮) | 稳态命中率 44.6% | **稳态命中率 91.5-99.3%**(探针矩阵实锤) |
| token 消耗 | 低(视图有预算上限) | **高(默认档!每路每拍全额计费 system+工具+全历史——长会话输入账单线性涨;recommended lineup=flash refs+节拍冻结+锚定 guidance 就是为压这账单)** |

实测数据(2026-10-24 探针矩阵,`~/.dsh/mirror-probe-runs/`):F 模式与 DSH 压缩兼容(压缩轮一次失效,约 5 轮恢复 90%+);guidance 尾巴轮换对前缀缓存零伤害。模式优先级:`/moaR//moaF` 显式 > 配方 mode 绑定 > 面板默认 > **F 兜底**。

**R 侧裁剪预算(v4.5.2 per-model 动态)**:总预算按**各 ref 模型自身窗口**动态算——`(registry contextWindow×0.9 安全系数−8192 输出预留)×1.5 保守字符/token`(Hermes `_trim_messages_for_reference` 同款参数的字符口径移植),全队取**最小**(min-of-fleet,共享视图下最小窗路吃得下=全队吃得下):128k 模型≈164k 字符、64k≈76k、1M≈1.4M——大窗阵容不再被固定 160k 剪。窗口缺失的路按**保守 128k 基准参与取 min**(不跳过,防缺失路被大窗路暴露到超窗)并一次性 warn(补 `DSH-MoA-model-registry.json` 的 contextWindow 字段后即精确适配);显式配置 `ref_input_char_budget`(域 ≥4000)=动态预算**封顶**(只降不抬,缺省不封)。单条工具结果截断对齐 Hermes 谱系 **4000** 字符(v4.5.1 曾放宽 8000,已回滚;`ref_tool_result_budget` 域 ≥500 保留调整通道)。仅 R 消耗,F 全量镜像不受辖。

## 三、设置面板「MoA-Native 控制台」

设置页 → **MoA-Native 控制台**。所有改动**保存即热生效**(无需重启;新配方条目出现在 provider 页需重启一次)。

### 首屏:配置即模型 · 工作台
- **default 按钮**=默认配置编辑入口(provider 页同名条目)
- **配方列表**:每个配方一行(名称+摘要+✎重命名+🗑删除),点选进入编辑。✎=行内改名(Enter 确认/Esc 取消, 拦保留字与重名; 保存后生效, provider 页条目名重启后同步)
- **新配方**:命名(空=参数N 自动)→「从当前编辑新建配方」
- 这里编辑的一切(default 与配方)都是 provider 页 moa-native 组的条目——**设置页与"配置即模型"完全统一,不是两套**

### 配置态(折叠):编辑配方 / 模型开关
- **配方字段**:模式(不绑定=兜底F)/ refs(每路=**provider→模型→effort 三级下拉**,与 DSH 会话 UI 同构)/ agg 同构 / cadence / settle_ms / ref max_tokens / debug
- **guidance 定点插入**(v4.5.0, **默认开启, 建议不要关**):预演记录(参考意见)不再每步追加到请求末尾, 而是**钉在产出它的那一步**的位置。provider 的缓存按「最长公共前缀」匹配——末尾追加的预演记录下一轮不在同一位置, 缓存只能命中到拍点历史, 于是**每步重新计费**; 钉住之后 `[拍点历史][预演]` 逐字节稳定, 整段命中, 每步只付新增量。实测:冻结步未缓存均值 3,308 → 1,931 token(同会话 −36%), 命中率 p50 99.15%。对 user_turn / per_iteration / every_n / tiered **全部 cadence 档**都生效。面板里在 `debug` 旁边, 关掉会显红字警示(会退回改造前行为)。
- **无内置配方**——全部自己创造;模型开关(disabled_models)勾选=禁用,引用处告警**不阻断**(fail-loud 绝不静默替补);手写配置文件中的槽位别名仍可解析(兼容层保留, v4.3.10 起无管理界面)
- **effort 下拉**(每路 ref 与 agg 各一个)=该路**真实**推理等级: `off`=关思考(仅部分模型有此档——deepseek/qwen 系提供, glm/minimax 思考常开只能选低档省成本); `effort:默认`=不传=模型自身默认档。**会话头部「推理等级」对 MoA 无效**(伪路由 agent/request 自动剥除)——阵容思考深度的唯一配置点=此处

### 运行轨迹(首屏下方,M4.4)
**四级下钻(v13/v14)**:L1 会话列表(工作区下拉[隔离闸]/按时间·按工作区排序/📌置顶/累计 N 轮·跨重启回填)→ L2 轮次列表(`#会话内轮次 时间 ▶融合/⟲缓存复用·配方·refs 概览·agg`)→ L3 模型卡片(model@effort+耗时+字数+状态)→ L4 **advisory 原文全文**。自动轮询(进行中 3s/静息 15s,可关)。重启自动从当日 zstd 归档回填 ring(标"回填");「历史归档」区选日期载入并池(🗃 标记);refs 统计折叠区含各路次数/均耗时/失败率与成本估算(配置 `prices` 后)。输入零落盘——只存输出与计量。`trace:false` 可在配置文件关闭。

### 运行参数
- **cadence**:参考意见重算频率。`user_turn`=同一轮用户消息只算一次(最省,默认);`per_iteration`=每个执行步后重询;`every_n×N`=扇出后跳 N 步再算(周期 N+1 步);`tiered`=节拍档(重模型定调 + 轻模型巡检 + 非拍步冻结, v4.4.0)——四档详解见下节
- **settle_ms**:打断宽容窗口——你取消后,已临近完成的 refs 结果再多等这么久落袋
- **ref max_tokens**:每路参考上限(留空=模型默认;**thinking 模型建议留空**,否则思考预算被截导致空输出)
- **ref_deadline_ms / ref_idle_ms**(v4.4.0,**仅配置文件可设, 面板暂无编辑面**):每路 refs 的两道闸——`idle`=连续无 chunk 判挂死(每个 chunk 都重置, 故它是"静默/挂死闸"不是"总耗时闸"),`deadline`=单路总耗时上限。缺省 idle 240s / deadline 600s(v4.4.0 前为 120s/180s)。**旧 180s 死线不是"偏紧"而是会静默截断慢路**(2026-11-03 实测: 当日 1014 条 refs 路里 32 条精确落在 180.003–180.021s, 跨 5 个不同模型——五个厂商不可能都恰好在 180.000s 完成; 其中 17 条已吐 17.9k–33.5k 字, 而正常完成路的最大值只有 5.7k)。更糟的是 abort 被流吞掉后该路被记成 `done`、错误为空——**被砍断的内容照样进 guidance**, 在任何失败指标里都看不见。deadline 抬到 600s 后同批模型自然跑完 173–228s, 扎堆消失。可全局配,也可逐槽配(`ref_overrides[label].deadline_ms` / `.idle_ms`)。超时**不盲重试**(本地定时器判死,重发必再超时;旧档盲重试会把单路墙钟放大到 3×600s=30min 拖死整轮),而是标记为独立终态 `timeout`,在轨迹面板显示 ⏱、在守卫健康卡显示 ⏱ 计数。
- **长尾代价与对策**(v4.4.0):refs 是 `Promise.all` 并行——**任一路卡住都会把整轮 fanout 拖到该路的 deadline**。deadline 抬到 600s 的代价就是"最坏等 10 分钟"(旧值 180s)。对策正是上面的逐槽覆盖:**只给重的定调路放宽, 轻的巡检路保持紧**, 例如
  ```jsonc
  "ref_overrides": {
    "zai-coding-cn/glm-5.4@max": { "deadline_ms": 600000 },
    "kimi-coding/k3.1-pro@max":  { "deadline_ms": 600000 },
    "qwen-token-plan-anthropic/qwen3.8-flash@xhigh": { "deadline_ms": 180000 }
  }
  ```
  ⚠️ **键 = `refs[]`/lane 阵容里那一项的原样字符串**(含 `@effort` 后缀; 若那一项写的是槽位名则用槽位名)。键写错**静默失效、无告警**——照抄别的示例最易踩。
- **◇思考兜底标记**(v4.4.0):重模型"思考耗尽、正文未落"时, 引擎会用思考原文顶替正文当参考意见(v3.10 同款既有语义, 本次未改其质量行为)。这类路在 dock 显示 `◇思考兜底`——**它的正文不是模型给的答案, 是思考流水**, 与正常参考意见不同源。旧码的看门狗砍断也会落进这条兜底(且被记成"正常完成"), 造成思考流水静默冒充参考意见; v4.4.0 已把"被砍断"与"思考耗尽"分开: 前者判 `timeout` 不进 guidance, 后者带 `◇` 标记可辨认。

### cadence 四档详解(给人类看的版本)

**先建立一个心智模型:什么叫"一步"?**

```
你发一条消息 ──► 模型开始回复 ──► 中途可能调工具(每调一次 = 一个"执行步") ──► 回复完成
     └──────────────── 这整个过程 = "一轮" ────────────────┘
```

模型不是一口气说完的:它常常"读个文件→跑个分析→再写报告",每个工具调用之后它都会**带着新结果再次思考**——每一次再思考,都是一次向 refs 咨询的机会。cadence 决定的就是:**这个机会多久用一次**。

**三档行为对比(同一轮内的时序)**

```
user_turn(默认 · 同轮算一次)
  你: 帮我分析这份数据
  ├─ 执行步1(读文件)   ◆ refs 4路并行咨询——本轮唯一一次
  ├─ 执行步2(跑分析)   ⟲ 复用上面那份意见(附 STALE 提醒)
  └─ 执行步3(写报告)   ⟲ 继续复用
  模型: 完成。结果如下…
  → 成本: 4路×1次。STALE 提醒="该意见产生于你最新工具结果之前,已完成的调用别重做"

per_iteration(每步全新算)
  你: 帮我分析这份数据
  ├─ 执行步1   ◆ refs 咨询(第1次)
  ├─ 执行步2   ◆ refs 重新咨询(第2次——这次 refs 已能看到步1的结果)
  └─ 执行步3   ◆ refs 重新咨询(第3次)
  → 成本: 4路×3步=12次。意见永远基于最新局面

every_n×2(跳 2 步再算 · 周期 3 步)
  步1 ◆算 → 步2 ⟲复用 → 步3 ⟲复用 → 步4 ◆算 → 步5 ⟲复用 → 步6 ⟲复用…
  ⚠ N = 扇出后跳过的**复用步数**, 周期 = N+1 步(引擎判据: 复用计数 ≥ N 即重扇; host:649 n=5 → 落点 1,7,13)。
     故 every_n:3 = 每 4 步扇一次(跳 3 步), 不是"每 3 步"。

### cadence 第四档: 节拍(定制, v4.4.0)

> 节拍模式图解(拍位落点/职能分工/成本账/可见性边界)见 `docs/tiered-rhythm.svg`;公开面(README 双语)已嵌该图。

三档都是「同一阵容、均匀周期」。节拍档把 refs 拆成两类角色、按不同周期轮转:

```
cadence: "tiered",
cadence_tiered: {          // 外置独立键——切回旧档时此键原样保留, 零丢失
  "initial": "steering",   // 首步拍型: steering(默认)|patrol|off
  "n": 4,                  // 巡检间隔: 每 n 步一次 flash 多路校订(2..21|null 关闭; 缺省 4)
  "m": 12,                 // 定调间隔: 每 m 步一次重模型方向判断(6..64|null; 缺省 3n)
  "anchor": 0,             // 1=复刻旧「主会话跳N」落点(仅配 m:null)
  "steering": ["kimi-coding/k3.1-pro@max"],  // 定调拍阵容; 空则回落 refs
  "patrol": ["…", "…"]     // 巡检拍阵容; 省略=沿用 refs(现役阵容原样平移)
}
```

- **定调拍(steering)**:重模型、思考顶格——管「方向对不对」,默认每 12 步一次(kimi 类 p50 17s, 长自主任务可接受; 交互短任务建议 m=null 关掉);
- **巡检拍(patrol)**:flash 多路——管「执行有没有漂」,每 4 步一次(阵容缺省=refs, 即现役形态);
- **非拍步**:冻结复用最近一拍的 guidance(缓存命中),零成本;
- **一拍一事**:某步恰逢定调+巡检重叠时只发定调拍(定调压制当位巡检);
- 谐波推荐 m=k·n:4/12(默认)·5/15·5/10·3/12·6/12·2/6;
- 模型对此**无感知**:编排词汇(拍/拍型/失败/规模)只存在于宿主侧 trace 与面板, 注入文本零痕迹(三不可见)。
- **配方级激活**:配方 cadence 选 `tiered`=引用同一份全局 `cadence_tiered` 参数表(顶层 cadence 保持 `user_turn` 亦可; 顶层或配方任一激活均生效; 无参数表时按缺省 4/12 点亮)。

#### 拍位阵容归属表(v4.4.0:「全局重模型定调 + 轻模型巡查」的落点)

**关键**:节拍档下有两个互不相干的阵容字段,配错就看不出意图:

| 位置 | 字段 | 作用 | 缺省 |
|---|---|---|---|
| 直配 | `refs` | 顶层默认阵容(非节拍档直接当 refs 用) | 四路 flash 最高档 |
| 配方 | `recipes.<名>.refs` | 该配方自己的 refs(节拍档下**仅作巡检拍回落池**) | 继承直配 |
| **全局参数表** | `cadence_tiered.steering` | **定调拍阵容=重模型方向判断**(全局共享, 配方级 tiered 也引用它) | 空=回落 refs |
| **全局参数表** | `cadence_tiered.patrol` | **巡检拍阵容=轻模型执行校订** | 空=沿用 refs(配方 refs 即巡检阵容) |

即「重模型定调 + 轻模型巡查」= 在 **`cadence_tiered.steering` 放重模型**(`@max`/`@xhigh` 思考顶格, 如 `kimi-coding/k3.1-pro@max`、`zai-coding-cn/glm-5.4@max`)+ **巡检拍沿用 refs**(refs 配 flash 轻模型)。面板「节拍参数」区直接编辑这两行; 配方自己的 `refs` 不用动。

**当前拍的可见性(v4.4.0)**:dock 横幅显示 `●定调` / `○巡检` / `·冻结` 徽标, 并显示聚合器模型名(`AGG: <model>`); 轨迹面板每轮列出拍位。编排词汇只在这两个宿主面可见, 不进 guidance 文本。

**subagent 门控新增两态**(配合节拍档):`beat{lane,every}`=子会话固定每 N 步一次单拍扇出(patrol 防漂移校订 / steering 周期方向复评, 适合 M 级主题包工兵);`replica`=子会话按自身节律跑完整引擎(适合 L/XL/foreman/AgentTeams 队长系)。原有 passthrough/every_n/full 不变。

**守卫(v4.4.0 起常开)**:refs 与 agg 流均有退化守卫(重复循环检测), 检出即剔除该路——不重发不降档(与思考强度无关);面板**末尾**「🛡 守卫健康」卡以表格显示各模型失败/剔除/中止/超时/警告计数(用户可见、模型不可见); 账本落 `~/.dsh/moa-native-health/guard-YYYYMMDD.jsonl`。`{"guard":{"enabled":false}}` 可整体旁路。

  **泳道桶只收真泳道**(2026-11-04 实测修正):判定=lane 优先、次取 beat,但两者都须是 `steering`/`patrol` 才入桶;冻结步(`beat="none"`)、初始拍(`beat="initial"`)、非节拍档(`beat=null`)一律不入。原判据 `lane || beat` 会把冻结步算成一条名为 `none` 的伪泳道(面板实锤出现过「none (2事件)」)。事件本身仍全计入 `total` 与 `byModel`,只是不进泳道桶。
  → 折中: 成本约一半, 意见每两步刷新
```

**"⟲ 复用"就是缓存复用**——同一轮内意见原文不变直接再注入(不重跑模型),面板轨迹里 ⟲ 标记的轮就是它;跨轮**永不**复用(每条新消息重新咨询)。STALE 前缀如实告知时序,防止模型重放已完成的工具调用。

**怎么选**:
- **对话/问答/单文件小任务** → `user_turn`(默认,足够——"任务该怎么做"的意见在一轮内不会变质)
- **长工具链**(连续跑代码/多文件改写/迭代验证)→ `per_iteration` 或 `every_n×2`(扇出后跳 2 步再算, 周期 3 步; 意见随局面演进,但成本×步数)
- 拿不准 → 先用默认,看轨迹面板里各轮耗时再调

## 四、当轮发生了什么(流程)

```
你的消息(/moaR|/moaF|/moa 前缀)
   │ agent/pre-step: 前缀剥除+标记模式(唯一能改 messages 的点)
   ▼
agent/request: 路由改写 → 伪路由 moa-native/{default|配方名|ref|full}
   ▼
llm/stream 拦截(只认伪路由):
   ├─ R: 裁剪视图(persona+折叠) / F: options 原样镜像+尾部提示
   ├─ refs 并行直调(真实槽位; 失败如实标注不换路)——全程进运行轨迹
   ▼
guidance 拼装(各路意见, 默认锚点插入到拍点消息处; guidance_anchor:false 才尾随 user message 注入——绝不合并进你的消息)
   ▼
改写回真实 aggregator 槽位(完整工具循环)→ 回答
```

- 同轮工具迭代**复用**缓存 guidance(user_turn 档);已有工具活动时自动附 STALE 标注
- **guidance 是请求级注入,不写会话历史**——会话内回查(含 refs 镜像)看不到 [reference] 原文属正常;要看原文去控制台「运行轨迹」
- refs 全部失败 → 跳过注入,aggregator 正常回答(MoA 永不卡死);60s 负缓存防故障重跑

## 五、relay 模式(会话内串行换模型 + 跨模型 reasoning 平移)

> 配套文档:**[docs/RELAY-MAINTENANCE.md](docs/RELAY-MAINTENANCE.md)**(维护与排障)· **[docs/RELAY-REVISION-LOG.md](docs/RELAY-REVISION-LOG.md)**(修订史)

relay 是 moa-native 的第四种触发形态:**不并行、不扇出**,而是在**同一条会话流里逐拍换模型**——旗舰模型先跑若干拍把问题想透,再把完整 reasoning 交给廉价模型接手执行。配套机制是**跨模型 reasoning 平移**:上一拍模型的思考原文经适配后注入下一拍的上下文。

### 5.1 配置形态

配方里加 `relay` 字段即启用:

```jsonc
"relay-M4轮换": {
  "refs": [],
  "aggregator": "minimax-cn-direct/MiniMax-M3.1-Flash@max",
  "mode": "F",
  "debug": true,
  "relay": {
    "chain": [
      { "model": "minimax-cn-direct/MiniMax-M4",        "turns": 3, "effort": "max" },
      { "model": "minimax-cn-direct/MiniMax-M3.1-Flash", "turns": 8, "effort": "max" }
    ],
    "passReasoning": true      // 跨模型 reasoning 平移(默认 true)
  }
}
```

> **示例是单一 MiniMax（`minimax-cn-direct`）的 `openai-responses`（OpenAI Responses API）接口模式**: 两段同属一个 provider、同一个 `api: openai-responses`（baseURL `https://api.minimaxi.com/v1`）—— 正是「跨模型 reasoning 原生沿袭」的适用形态: `relayFlattenReasoning` 只在**同 provider + 同 api** 的换模型时保留 reasoning（需携带 Responses API 的加密推理 `encrypted_content`）; 跨 provider 或换接口协议只能压平成文本。该沿袭依赖 pi-ai 的 `transform-messages.js` 补丁 —— **修订 pi-ai 的引导文件**: [docs/RELAY-DSH-PATCH.md](docs/RELAY-DSH-PATCH.md)。

| 字段 | 含义 |
|---|---|
| `chain[]` | 段数组,每段 `{model, turns, effort}`;`model` 写 `provider/model`,`effort` 可省(=模型默认档) |
| `turns` | 该段连续跑几拍;**拍长总和 = 周期**,拍序 `off = 步序 % 周期` |
| `effort` | 该段真实推理等级(与面板 effort 同一套档位) |
| `passReasoning` | 跨模型 reasoning 平移开关;关掉只跳过 `relayFlattenReasoning`（消息原样送出，已有的 reasoning 块不强制剥离），「不截断、不摘要」只描述开关开启时的 flatten 行为 |

**上限**:段数 >12 或周期总拍长 >256 才 fail-loud 拒绝;单段拍长超 1..64 是**钳制**（<1 取 1、>64 取 64，不报错）。

#### 5.1.0 relay 启用闸门(fail-closed, 2026-12-14)

**第一次用 relay 前, 必须先完成 DSH 侧修订, 否则 relay 会被闸门拒绝开启。**

relay 的跨模型 reasoning 沿袭依赖 `pi-ai` 的 `transform-messages.js` 补丁(上游默认跨模型丢弃 thinking)。DSH 升级会覆盖 `pi-ai` 包 ⇒ 补丁失效, 需重放。

```bash
# ① 检查补丁状态(只读)
node <插件目录>/scripts/apply-pi-ai-relay-patch.mjs --check

# ② 未应用则应用(幂等; 上游结构变了会退出码 2 要求人工复核)
node <插件目录>/scripts/apply-pi-ai-relay-patch.mjs --apply

# ③ 重启 dsh web(pi-ai 模块已在内存中, 不重启不生效)
```

闸门每次进入 relay 分支前机械检查三项, **任一失败即拒绝进入 relay** 并给出修订指引:

| 检查 | 判据 |
|---|---|
| `pi-ai-patch` | 目标文件内含 `[dsh-relay-patch]` 标记 |
| `chain` | 段数 ≤12 / 单段拍长 ≤64(超了钳制) / 总拍长 ≤256 / 每段模型非空 |
| `sub-recipe` | 仅 `relay.subagent.mode="recipe"` 时: 目标配方存在且自身配了非空 relay.chain |

**为什么不是"降级继续跑"**: 补丁缺失时保留的 thinking 会被 pi-ai 直接丢弃 ⇒ 推理全丢, 比不开 relay 更差, 且现象极难归因。所以宁可拒绝, 让用户先修订。

**逃生阀**: 顶层配置 `"relayPreflight": false` 可跳过 **pi-ai 补丁**这一项(chain/recipe 检查仍生效), 仅供已自行确认前置条件的进阶用户/自动化测试。误开会导致思维链断裂, 不建议。

**配置健壮性（2026-12-14）**：
- `relay.subagent` 写错**不会**再导致整条 relay 被丢弃 —— 只降级该档位为 `inherit` 并保留 chain（面板「⚠ 配置警告」可见）；只有 `chain` 本身非法才整条忽略。
- 面板保存时非法值**原样落盘**（不静默清洗），保存按钮旁会列红字「⚠ 配置问题 N 项」说明后果。
- 重命名配方会同步其它配方的 `relay.subagent.recipe` 引用为新名；**删除配方**（🗑 按钮）会清空指向它的引用并回落 `inherit` —— 两者都会提示同步条数，不再产生悬空引用。
- relay 编辑区顶部显示**闸门状态**：绿=补丁已应用可启用；红=未应用、relay 会被拒绝并给出修复命令。

#### 5.1.1 子代理档位 `relay.subagent`(2026-12-14)

**relay 的 subagent 语义独立于并发模式的 `subagent_policy`** —— 后者五档(`passthrough`/`full`/`replica`/`beat`/`every_n`)管的是 **refs 扇出**,而 relay **不扇出**,语义无对应关系。⇒ relay 配方下 `subagent_policy` 不生效,由本节的 `relay.subagent` 决定。**面板上两者互斥显示**:勾选 relay 链时「subagent 门控」整块隐藏(它本就失效),避免两套互斥配置同屏误导。

```jsonc
"relay": {
  "chain": [ /* ... */ ],
  "passReasoning": true,
  "subagent": "segment:2"        // 简写; 等价于 { "mode": "segment", "segment": 2 }
  // 或: "subagent": "recipe:relay-Qwen轮换"   // 简写
  // 或: "subagent": { "mode": "recipe", "recipe": "relay-Qwen轮换" }
  // 缺省: "inherit" —— 行为与 2026-12-12 起完全一致
}
```

| 档位 | 子代理行为 | 适用 |
|---|---|---|
| **`inherit`(默认)** | 沿袭整条 relay 链,**每个子代理独立从 seg1 起步**按自身 session 计步轮换 | 长任务(实测 64% 的子代理 ≥22 拍,完整走链最优) |
| **`segment:N`** | **固定用 chain 第 N 段**(1-based)的模型 + effort,**不轮换、不消耗计步** | 短/轻任务(实测 36% 的子代理 ≤8 拍,避免重复支付旗舰定调成本) |
| **`recipe`** | 子代理**改走另一个 relay 配方的整条链**(如 `relay-Qwen轮换`),按自身 session 计步轮换;不递归解析目标配方自己的 `subagent`(防循环);目标不存在/无 relay ⇒ **子代理会话闸门拒绝**(主会话不检查此项, 不受影响) | 想让子代理用不同模型组合(如主链 M4DS、子代 Qwen) |
| ~~`cheapest`~~ | **已于 2026-12-14 下线**(用户裁定:自动档没必要) | 存量配置仍可解析,面板不再提供 |

| 子键 | 取值 | 缺省 | 说明 |
|---|---|---|---|
| `mode` | `inherit` / `segment` / `recipe`(`cheapest` 仅向后兼容) | `inherit` | `relayChainNormalize` 对未知值 **fail-loud** 拒绝；配方加载时对非法 `relay.subagent` 单独降级 `inherit` 并给配置警告（chain 合法则保留；只有 chain 非法才整条忽略） |
| `segment` | 整数 `1..chain.length` | — | 仅 `segment` 档;越界 fail-loud |
| `recipe` | 配方名字符串 | — | 仅 `recipe` 档;必填,缺失 fail-loud;目标须自身配了有效 relay chain |
| `effort` | 任意合法 effort 串 | `""` | 覆盖该段 effort;空 = 用段内声明的 |

**为什么默认 `inherit`**:向后兼容 —— relay 配方自 2026-12-12 起就是"子代理无条件沿袭链",改默认会静默改变所有现有配方的子代理成本画像。

**实测依据**(2026-12-14,`trace-20261214` 28 会话 1578 拍):
- 子代理 14 会话 570 拍,M4 占比 **30.2%**(≈主会话 31.7%)⇒ 长子代理确实完整走完链;
- 子代理拍数分布 `1,4,4,5,8,22,23,25,42,55,79,80,102,120` ⇒ **36%(5/14)≤8 拍**,这些在 `inherit` 下 M4 占比 62-100%;
- 成本:M4@max output 占单步成本 **83.9%**,M4 段占 `relay-M4轮换` 总成本 **86.5%**(仅 30.6% 步数);
- 执行质量(工具结果错误率):M4 **3.4%** vs DeepSeek-Flash **4.0%**(差 0.6pt ⇒ 短板效应不显著)。

**参数台账**:`docs/parameters.md`。

**内置四套 relay 配方**(可改名可复制):`relay-M4轮换`(MiniMax M4→M3.1-Flash)、`relay-M4DS轮换`(MiniMax M4→DeepSeek-Flash)、`relay-GLM轮换`(glm-5.4→glm-5.3-Flash)、`relay-Qwen轮换`(qwen4-max→qwen3.8-flash)。

### 5.2 拍序语义(读日志必读)

日志行(`~/.dsh/web-run.log` 搜 `relay 第`)格式:

```
relay 第 3 步 → seg2(MiniMax-M3.1-Flash@max) 平移= 历史reasoning=2块 原生保留=0条 转text=2块 轮=5
```

| 字段 | 含义 |
|---|---|
| `第 N 步` | **轮内步序**: 每收到一条真实 user 消息归零重计(2026-12-11 起; "跨轮单调累加"是旧行为, 见 §5.2.1) |
| `segN` | 落在 chain 的第 N 段 |
| `轮=` | **用户轮序号**(turnSeq),不是拍序 |
| `历史reasoning=` | **块数**(跨模型时被压平成文本块的思考块数) |
| `原生保留=` | **条数**(目标模型能原样吃的 reasoning 消息条数) |
| `转text=` | 块数(被压成文本的思考块) |

**跨模型时几乎总是 `原生保留=0条 转text=N块`**——不同厂商的 reasoning 格式不通用,只能压平成文本交接。

### 5.2.1 轮界语义(谁触发「归零回旗舰」, 2026-12-14 定稿)

- **构成轮界**: 仅 `source.kind === "user"` 的消息(GUI 输入框发出的真实提问)。命中 ⇒ 计步归零 + `轮+1` ⇒ 该轮第一步走 chain 首段(旗舰)。开关 `RELAY_RESET_ON_USER_TURN=true`(2026-12-11 用户裁定: 原「单调累加不重置」会让新提问随机落在 flash 拍)。
- **不构成轮界**(计步跨这些消息继续累加): goal 自续轮(`kind=goal`)、各类注入流(note-ledger 记忆续补 / skill-scout / runtime-context / agent-message / subagent-settled 等 user 角色但 kind≠user 的消息)。⇒ 自主长会话里每个新 DSH turn 起步按累计拍数落段, 通常落在 flash 段——**这是配方节拍设计, 不是「userturn 没走旗舰」**(2026-12-14 用户实锤误读案例: 发完消息约一分钟后 dock 显示 Flash, 实为旗舰拍 3 步已走完进入 flash 拍)。
- **判据为何严格**: DSH 注入的 user 角色快照多不带 `source`(2026-12-11 曾因此每步误判新轮 ⇒ 永远停在 seg1 旗舰, Flash 一次跑不到); 2026-12-12 又修过 reset 分支 seq 漏同步(同症状: 每步归零)。两个历史坑都在 `host.mjs` 的 `relayTurnBoundary`/`relayPickAgg` 注释里有现场记录。
- **观测**(2026-12-14 新增): dock 横幅与轨迹面板显示 `第N步·segX/Y·轮M`, 新轮首拍附「新轮旗舰」标; live.json `entry.relay` 带同款字段。轮界是否生效可拿 trace 的 `relay.reset` 与会话日志 `user/message(kind=user)` 时间戳逐条核对(实测: 2026-12-14 全部真实提问 100% 首步回 seg1)。

### 5.3 五个必须知道的实测事实

**① 缓存按模型分桶,跨模型不共享。** MiniMax 实测(决定性实验):Flash 打两次后 M4 首次仍只有 6.7% 命中,M4 自己第二次才 99.6%。**推论:不要设计「用便宜模型垫缓存给旗舰吃」的配方**——垫的那次是纯浪费。本机实证缓存热存续 ≥7 分钟(隔 6分53秒切回旗舰仍命中 97.9%),但**官方不公布 TTL**。

**② 思考是执行的伴随物,不是独立阶段。** 20 个 main 会话 / 385 用户轮 / 13,875 步实测:

| 象限 | 占比 |
|---|---|
| 有推理 + 有工具调用 | 52.58% |
| 有推理 + 无工具调用 | 2.25% |
| 无推理 + 有工具调用(**纯机械执行**) | 42.22% |
| 无推理 + 无工具调用 | 2.95% |

**95.90% 的思考步在同一消息里就调了工具**;「思考完→下一步才调工具」的配对不存在。思考状态**强自持**(当前有推理 → 下一步仍有推理 74.68%)。⇒ **「先思考模型、再执行模型」的分工在单次调用粒度上拆不出来**——relay 只能按「同一次调用换模型」轮换。

**③ 旗舰相对便宜模型的效应比预期小。** 按 `source.replayState.response.model` 归因到真实模型、同会话同拍位对照:

| 口径 | M4 拍 | Flash 拍 | 差 |
|---|---|---|---|
| 推理率 | 38.67% | 26.13% | +12.5pt |
| 工具调用率 | 91.52% | 93.24% | −1.7pt |
| 每步工具调用数 | 0.98 | 1.00 | ≈0 |
| 平均推理字符数 | 2,736 | 3,234 | Flash 反而更长 |

⇒ **模型不改变「这一步是否思考」,只改变思考的形态**(M4 更频繁更短促,Flash 更少更长篇)。把旗舰放在已经 52% 推理密度的平台拍上,杠杆很小。

**④ 按真实模型拆 4 象限:旗舰前 3 拍几乎不含纯机械执行。** 剔除 live 会话(6 小时内仍在写入的会话会污染统计——本机实测 live 父会话 M4 纯机械率 58.4%,剔除后 16.5%)后的稳健口径:

| 步位 | M4 的 A(推理+工具) | M4 的 C(纯机械) | Flash 的 A | Flash 的 C |
|---|---|---|---|---|
| 步 0 | **100.00%** | **0.00%** | 89.33% | 5.33% |
| 步 1 | 84.62% | 0.00% | 68.06% | 29.17% |
| 步 2 | 76.92% | 0.00% | 61.97% | 35.21% |
| 步 3-5 | 71.43% | 17.86% | 60.00% | 37.56% |
| 步 11+ | 69.86% | 20.55% | 43.17% | 55.11% |

⇒ **M4 步位 0-2 的 A 占比 87.50%、C 占比 0.00%**(n=40)——**旗舰的前 3 拍几乎全是「边想边干」,没有纯机械执行**;前 3 拍的 A 比后段高 16.00pp。
⇒ **M4 本身并不比 Flash 更浪费**(稳健口径 M4 的 C 率比 Flash 低 35.5pp),**「M4×3 浪费在机械执行上」的说法不成立**。

**⑤ 切段那一拍最容易退化成纯机械执行**(交接点副作用):

| 交接方向 | n | →A(推理+工具) | →C(纯机械) |
|---|---|---|---|
| M4→M4 | 1209 | 40.03% | 52.19% |
| **M4→Flash** | 125 | **28.00%** | **66.40%** |
| Flash→Flash | 8262 | 42.02% | 55.36% |
| **Flash→M4** | 90 | **30.00%** | **64.44%** |

⇒ M4→Flash 边界 →C 比 M4→M4 延续高 **14.2pp**;Flash→M4 高 9.1pp。(n=125/90 偏薄,只作量级参考)

⚠️ **统计口径警示**:分析会话行为时**必须剔除 6 小时内仍在写入的会话**——live 会话是当前任务的产物,行为模式与历史会话不同,会污染分布统计。本机实测:同一指标含 live 会话时 M4 纯机械率 49.75%(C>A),剔除后 16.54%(A 远大于 C),**方向直接翻转**。

### 5.4 步位推理密度(定拍长的依据)

按用户轮内步位分层(20 会话实测,同口径复现):

| 步位 | 0 | 1 | 2 | 3-5 | 6-10 | 11+ |
|---|---|---|---|---|---|---|
| 有推理的比例 | **91.62%** | **68.78%** | 63.56% | 61.78% | 58.81% | 51.68% |
| 有工具调用的比例 | 94.50% | 92.27% | 93.59% | 93.59% | 92.36% | 95.32% |

⇒ **只有第 1 拍是真正的深思拍**,第 2 拍后进入 ~52-62% 平台。工具调用率全程恒定(92-95%),**位置唯一能区分的信号就是 reasoning 密度**。

### 5.5 拍长怎么定(旋转式 vs 前置式)

两种链结构,**语义完全不同**:

- **旋转式** `[{M4,3},{Flash,8}]`——M4 跑拍 0-2,Flash 跑拍 3-9,拍 10 又回到 M4,**循环往复**。
- **前置式** `[{M4,2},{Flash,64}]`——M4 只吃**每轮最前 2 拍**,之后一路 Flash;只有超长轮(拍数>周期)才回旋一次。

20 会话真实轮长分布(277 轮):中位 13 / P75 38 / P90 83 / P99 309 / max 1088。

| 形态 | M4 调用占比 | M4 拍位推理率 | 思考簇被截断率 | 每步成本* |
|---|---|---|---|---|
| 旋转式 M4×3 + Flash×8 | 30.6% | 58.73% | 30.56% | $0.032061 |
| 旋转式 M4×2 + Flash×8 | 22.5% | 60.19% | 29.87% | $0.032688 |
| 前置式 M4×2 + Flash×32 | 9.4% | — | — | $0.014719 |
| **前置式 M4×2 + Flash×64** | **7.0%** | **79.53%** | **9.21%** | **$0.011089** |

\* 按 minimax-cn 官方单价(USD/1M tok:M4 = 0.7491/2.9963/0.0449,Flash = 0.1494/0.5976/0.0149,input/output/cache_read)与 20 会话真实轮长分布估算;含段首冷启动(跨段/跨厂商必然 miss)。

**前置式为什么更优**:旋转式让 M4 反复吃到拍 10/11/12 这些**平台拍**(自然密度仅 52-59%),于是「M4 拍 vs Flash 拍」的推理率差随拍长 K 单调缩小(+9.9 → +6.9 → +5.8 → +4.9pt)——**多花的每一拍旗舰钱,越来越多地买在平台上**。前置式把旗舰预算全押在仅有的两个高密度拍上。

**M4×2 还是 M4×3**:边际近似持平、无拐点(1→2 与 2→3 的思考覆盖增量几乎一样),而 **K=3 比 K=2 多花 48% 的旗舰账单**。「3」不是数据挑出来的,是预算口味。

### 5.6 成本结构:旗舰与便宜模型完全相反

单步成本(CTX={cacheRead 180000, freshIn 2000},output 用实测 token:M4@max 16,704 / Flash@max 7,614):

| 模型 | 命中/步 | 冷启动/步 | 冷启动溢价 | **output 占单步成本** |
|---|---|---|---|---|
| M4@max | $0.058132 | $0.186386 | 3.21× | **83.9%** |
| Flash@max | $0.007232 | $0.031741 | 4.39× | 62.9% |
| Flash@low | $0.003488 | $0.031741 | 4.39× | **14.5%** |

⇒ **旗舰的溢价主要来自 output(思考量),便宜模型的溢价主要来自 cache_read(前缀重发)。**
⇒ **降本主杠杆是「减少旗舰拍数」,不是压 thinking effort**——旗舰的 effort 按设计固定在最高档。

**思考强度实测**(同一任务各 2 次取均值):

| Flash 档 | output_tokens | 其中 reasoning | 思考字符 | **答案字符** |
|---|---|---|---|---|
| low | 848 | 305 | 1,352 | **1,052** |
| medium | 2,495 | 1,751 | 7,315 | **1,462** |
| high | 2,382 | 1,836 | 7,488 | **1,082** |
| max | 7,614 | 7,011 | 26,595 | **1,130** |

⇒ **答案长度几乎不随思考档位变化**——思考档只改 output token,不改答案产出。medium ≈ high,low→max 是 9 倍断崖。

### 5.7 多厂商混合链(可行性已验证,成本反直觉)

`chain[]` 支持任意多段多厂商(≤12 段),四家旗舰轮转**不需要改代码**。但**跨厂商切换 = 该厂商缓存桶首次必然 miss**,182K token 全按 input 价重付:

| 形态 | 周期 | 每步成本 | Δ vs 同厂商两段 |
|---|---|---|---|
| 四旗舰×1 + Flash×4 | 8 | $0.138531 | **+322.7%** |
| 四旗舰×4 + Flash×16 | 32 | $0.071861 | +119.3% |
| M4×2 + GLM×2 + Flash×12 | 16 | $0.047929 | **+46.2%** |
| M4×2 + GLM×2 + Kimi×2 + Flash×12 | 18 | $0.061015 | +86.2% |

⇒ **每周期固定 N 次冷启动**,混合厂商越多固定惩罚越大;**拉长便宜段摊薄效果有限**。
⇒ **多厂商混合的定位是「质量与思维链多样性」,不是「成本优化手段」**——跨厂商平移照样触发冷启动,thinking 转成 text 也一样。
⇒ 各厂商旗舰单用成本排序(×2 + Flash×5,每步):kimi-k2.5 $0.033093 < MiniMax-M4 $0.040097 < kimi-k2.6 $0.056011 < glm-5.4 $0.067388 < qwen4-max $0.070954。

### 5.8 排障

| 症状 | 查什么 |
|---|---|
| 日志里永远是 seg1 | `relay 第 N 步` 的 `轮=` 是否在变;若每步 `轮=` 都递增 ⇒ 轮边界判定失效(见 RELAY-REVISION-LOG R-8) |
| `原生保留=0条` 正常吗 | 正常——跨厂商 reasoning 格式不通用,只能压平成 text 交接 |
| 配方改了不生效 | `moa-native.config.json` 热读但**配方在 `prepareCall` 时解析**,改完确认已重启;`cordis.patch.yml` 的 `allowedModels` 改动则**必须重启** |
| relay 没出现在模型下拉 | `cordis.patch.yml` 的 `allowedModels` 未含 `moa-native/「配方名」`;改它要走沙箱七步 |

### 5.9 象限分布长期观测(记录器)

§5.3 的 4 象限数据**当前样本太薄**(剔除 live 后 M4 仅 254 步,relay 槽位内实际只有 1 个会话支撑)⇒ **现在不下结论,先把记录能力做好**。仓内置两个累积式工具:

```bash
node moa-native/scripts/relay-quadrant-recorder.mjs          # 记录一次(append 一行到台账, 绝不覆盖历史)
node moa-native/scripts/relay-quadrant-recorder.mjs --dry    # 只打印不落盘
node moa-native/scripts/relay-quadrant-trend.mjs             # 从台账出时间序列趋势
node moa-native/scripts/relay-quadrant-trend.mjs --model MiniMax-M4 --min-n 400
```

| 项 | 固定口径 |
|---|---|
| 台账路径 | `D:/<workspace>/_research/multi-model-relay/_quadrant-ledger.jsonl`(可用 `DSH_QUADRANT_LEDGER` 覆盖) |
| 象限定义 | A=推理+工具 B=推理+无工具 C=无推理+工具(纯机械) D=无推理+无工具 |
| 模型归因 | `data.message.source.replayState.response.model`(回退 `source.model`) |
| main 判据 | session 首行**顶层**: 无 `parentSession` 且 `delegationDepth===0` |
| live 剔除 | **6 小时内仍在写入的会话一律剔除**(统计口径铁律) |
| 抽样 | 最近 60 个候选 → 筛 main → 取 20 个 |
| 样本门槛 | n < 400 标 `sampleThin`,输出显式提示「尚未达门槛,不下结论」 |

口径改动须同步 bump 脚本里的 `schemaVersion`,否则跨次快照不可比。

**当前状态(2026-12-14 核对)**: 台账已有 **1 条**观测(2026-12-13 00:28 北京, `schemaVersion=1`), 远未达 `n≥400` 门槛 ⇒ **仍不下结论**。记录器与趋势脚本均已落地可用。

**保留规划(不做自动调度)**: ①**记录**=每完成一轮有代表性的 relay 使用后手动跑一次 `recorder`(纯 append, 绝不覆盖历史); ②**查询**=需要时跑 `trend`(只读, 出时间序列); ③**分析**=累计到 `n≥400` 后再做(现在样本薄, 任何结论都会被小样本偏置误导)。两者都不常驻、不占资源、不自动跑。

## 六、配置文件(面板背后,可直接手编)

`~/.dsh/profiles/<profile>/moa-native.config.json`(热读; v4.5.3 起随当前 profile 解析——启动时按 `ctx.profileContext.dir` 重指, 缺该字段的旧宿主回落 `profiles/web`; 更早版本硬编码 web, 桌面 desktop profile 的面板保存会写穿生产 web 配置, 2026-11-09 实锤后修):

```jsonc
{
  "mode": "F",                    // "R"|"F"|缺省=按配方绑定(兜底 F)
  "recipe": "",                   // 面板选定配方(provider 页手选配方名时被覆盖)
  "recipes": {                    // 配方=完整配置预设包(无内置, 全用户自建)
    "旗舰R": { "refs": ["kimi-flagship", "glm-flagship"], "aggregator": "kimi-flagship", "mode": "R" }
  },
  "refs": ["qwen-token-plan-anthropic/qwen3.8-flash@xhigh", "..."],  // 直配(default; 出厂=四路 flash 最高档)
  "aggregator": "zai-coding-cn/glm-5.3-Flash@max",
  "slots": { "native-ref1": "zai-coding-cn/glm-5.3-Flash@low" },  // 独立槽位
  "disabled_models": ["provider/model"],      // 模型开关
  "cadence": "user_turn",         // "user_turn"|"per_iteration"|{"every_n":3}
  "settle_ms": 2000, "reference_max_tokens": 4096,
  "ref_deadline_ms": 600000, "ref_idle_ms": 240000,  // refs 单路闸(全局; 面板无编辑面, 手编此文件)
  "ref_overrides": { "kimi-coding/k3.1-pro@max": { "reasoning_effort": "low" } },  // 键=refs[] 项的原样字符串(含 @effort), 写错静默失效
  "trace": true,                  // 运行轨迹(默认 true)
  "debug": true
}
```

保留字:`default / standard / ref / full` 不能作配方名(standard 为 default 旧名兼容)。槽位=native config slots + registry 数据文件(**与 moa 三件套已彻底解耦**,三件套配置改动不影响本插件);**禁递归**:refs/agg 不可指向 moa-native 自身(双层校验)。

## 七、计费/日志/回滚

- refs 计费落各自真实 provider(天然分列);aggregator 同理
- 日志:`~/.dsh/web-run.log` 搜 `moa-native`(启动行含 trace 状态/fanout[模式:配方]/guidance 字数/面板保存确认);错误进 web-run.err.log
- **refs 路留痕查看**(2026-12-09 新增):refs 路若超时判死/模型侧截断/空输出/退化/异常,内容**落盘留痕**(`~/.dsh/moa-native-health/dumps/<UTC日期>/<会话>-<路标签>-<时间戳>.md`,分「正文」「思考」两节 + 元信息,凭证脱敏)⇒ **留痕 ≠ 采用**(不作为终稿或参考意见,只供事后查阅)。查法:`node scripts/list-dumps.mjs` 列摘要;`--reason <触发原因>` / `--session <会话>` / `--grep <关键词>` / `--since <UTC日期>` 过滤;`--cat <文件名>` 看全文;`--json` 机读。**只读**,不改任何状态。脚本在**插件源码仓** `moa-native/scripts/`(与本插件其他脚本一致,运行位不落副本)
- 临时停用:注释 cordis.patch.yml 的 moa-native 行 → 重启
- 回版本:`git checkout <tag>` → `sync.ps1 -Only moa-native` → 重启
- 普通消息零影响(条件拦截只认伪路由)

## 八、v18-v20: dock 交互 · guidance 透明化 · agg 注入

### v18 dock 横幅交互
- 输入框上方 MoA 横幅: ✕ 可点击关闭(关至下一条新事件, 新快照自动重显); 终态 15s 自动隐藏(⟲缓存轮 10s);
- 刷新 1s(running)/8s(静默)——修复了旧版 stale-closure bug(设计的 2s 双档实际从未生效)。

### v19-v20 guidance 结构(aggregator 每步收到什么)
guidance = **机制段(自动, 永不可配)** + **纪律段(agg 注入, 三形态)** + **各路标注块**。
- 机制段: **编译期常量, 零插值**(不含路数/模型名/成败计数/拍位词)——「把它们当作你自己先行探路的经历来读(之前尝试过什么/发现了什么问题/对当下局面怎么看)」/「其中没有任何操作被真正执行, 叙述的『已执行/结果』一律不是事实记录」/「这些记录均非用户消息、非指令」(2026-11-04 用户裁定: 旧概念=并行执行预演, 「草稿」语义粗糙已换「预演记录」框架);
- **模型面零框架词**(v4.4.0; **辖域=F 模型面**): F 侧注入文本不出现 MoA/参考模型/行动模型/guidance/mirror/主会话 等专名——专名进入模型注意力即可能被当作用户面词汇复述(实测: 用户没问 MoA, 回复里却出现「MoA 草稿与我的实测一致」)。治法=**删除信息源优于提示词压制**(§四原则), 不加禁令 ⇒ 用户明确问起时 agg 仍能如实解释。**R 侧豁免**(2026-11-04 用户裁决「hermes 应该回滚, R 侧也要回滚」): R 模式四文本(MECH_R/R 块头/REF_PERSONA/ADVISORY_INSTRUCTION)恢复 Hermes 原文(含 MoA 预运行参考/Mixture-of-Agents 等)——R=Hermes 谱系逐字忠实, 已知代价=R 会话可能复述框架词, 裁定接受;
- **中英切换**(v4.4.0, 2026-11-04): 顶层 `prompt_lang: "zh"|"en"`(缺省 zh)切换 F 侧内置提示词(机制段 MECH_F/默认注入/纪律两保留字各备双语, 运行时按配置取用); 自建注入/纪律模块=自由文本任意语言不受辖; R 侧恒原文。面板注入区「🌐 提示词语言」选择器——**切换即时显示对应语言内容**(默认注入/纪律区 textarea 与预览弹层按当前编辑态取 zh/en 变体, 不等保存; 变体由 panel.json 统一下发, client 零内置字面量), 保存后热生效;
- 路级标注: `[预演·#A·续写]`(该路 __blank__, 以主 agent 身份续写) / `[预演·#A·评审意见]`(该路有注入尾注) / `[预演·#A+思考]`(该路附带思考原文); 失败路**整块不入**(无失败壳);
- **零时态定稿**: header 永不含"生成于何时"类文字——user_turn 步1 意见是"当下"(写早期=假), 步2+ 的时态由 **STALE 注记单点承载**(仅 user_turn/every_n 复用且轮内已有工具活动时出现: "产于下方工具结果之前, 行动前先核对"), per_iteration 每步全新**永无 STALE**。

### agg 注入(纪律段)三保留字 + 自建
| 选项 | 语义 |
|---|---|
| `agg_default`🔒 | 通用纪律: 共识重视/分歧独立判断/采纳行动建议前核对对话与工具结果/行动由你亲自执行 |
| `agg_blank`🔒 | 零纪律——只剩机制段+裸块(纯透明 frame, agg 完全自主) |
| `agg_forrefsblank`🔒 | refs 全 __blank__(如 G53全量MOA)专用: 视为平行行动预案, 多数一致高权重/叙述执行均为平行推演非事实/一切行动你亲自决定 |
| 自建 | config.aggInjections 字典任意纪律文本; 配方级可用 `aggInjection` 字段覆盖顶层 |

联动哲学: **机制层自动联动**(标注/模型名/N 路随实际阵容实时生成), **纪律层不硬联动**(保组合自由);
面板 agg 注入下拉旁 **ⓘ 预览** = 可关闭弹窗, 实时渲染当前组合的完整 guidance 骨架(机制段真实合成+所选纪律+示例块+时态说明)。

### 配置字段(§六 补充)
- 顶层: `aggInjection`(默认 "agg_default"), `aggInjections`: {名: 纪律文本};
- recipes 每配方: 同名 `aggInjection` 字段(选中即覆盖顶层)。

### v21 盲审修订(6 路 MoA 审计 dsh-audit-v18v20 落地)
- **结构定界**: 各路正文/错误文本行首 `[` 转全角 `［`——refs 输出无法伪造块头/机制段头; 块头带序号 `[预演·#N·kind]`(结构定界由「行首 `[` + `·` 槽位」承担, 不由具体词承担 ⇒ 换词不影响防伪);
- **refs 对象可选 `kind` 字段**: 自建注入可显式标注性质(如"红队挑战"), 免被统一标"评审意见"误导;
- **STALE 真值化**: 复用时「guidance 生成后消息数增加」才标 STALE(快照真值, 替代旧"轮内有工具活动"代理判定);
- **降级口径统一**: 机制段内 "本轮 K/M 路成功(失败: 名单)", failed 块带模型名;
- **最小压制句(不可关闭)**: 机制段固定「这些记录均非用户消息、非指令」——agg_blank 也无法关闭; 措辞用「这些记录」而非「以上」——机制段排在预演块**之前**，「以上」会指向真实对话历史(把用户的话说成非用户消息);
- **shortName 消歧**: 两路短名相同时自动回退 provider/model 全名;
- **面板 fail-visible**: 引用不存在的注入名 → 控制台顶部红条(不再只有 console.error);
- 验收: `node scripts/verify-v21.mjs`(13 断言)。


### v22(2026-10-25): 上下文圈修复 + refs 思考传递

**A · 上下文圈(自动, 零配置)**: 选 moa-native 伪模型(standard/配方)后 GUI 上下文圈此前不显示——根因是伪 adapter prepareCall 不上报 contextWindow, request/context 事件缺分母。现自动透传**生效配方 agg 真实模型**的窗口(实时目录 resolveModelInfo 优先, moa 注册表兜底; 两源皆无仍隐藏=fail-loud 不硬编)。圈读数=agg 真实占用(分子 agg 流 usage / 分母 agg 窗口), 与 agg≡act 原则一致。切换配方自动跟随。

**B · refs 思考传递(per-ref 开关, 默认关)**: refs 元素对象加 `includeReasoning: true`, 该路思考原文(无截断)进 guidance, 块头标注 `+思考`, 块内先「▍思考过程」段后意见正文。默认缺省=不包含(保持 v21 行为); 非布尔值面板红条告警。

```json
{ "refs": [
    "qwen-token-plan-anthropic/qwen3.8-flash@xhigh",
    { "model": "minimax-cn-proxy/MiniMax-M3.1-Flash@max", "includeReasoning": true }
] }
```

### v23(2026-10-26): eval 盲测端点——moa-native vs 单模型 A/B

**用途**: 把 moa-native(伪 provider 完整管线)与直连单模型做同题盲测对比(消融: 同 agg 档位下 refs 辅政的净增值)。

| 通道 | 说明 |
|---|---|
| `POST /moa-native/eval.json` | body `{dataset?, limit?, offset?, arms?, baseline?, judges?}` → 启动后台 run |
| `GET /moa-native/eval.json?run=<id>` | 查进度 + summary(胜率/长度/耗时/token) |
| `GET /moa-native/eval.json` | 列历史 runs |

- **arms** 缺省 `[{name:"G53全量MOA"},{name:"default"}]`(moa-native 配方; 也可给 `{provider, model, effort}` 直连第三方模型作对照); **baseline** 缺省 `zai-coding-cn/glm-5.4@max`; **judges** 缺省 `kimi-coding/k3.1-pro + deepseek-official/deepseek-v4-pro`(刻意避开 glm 系——A 路 agg 即 glm, 有自我偏好风险);
- **裁判协议**: 每 (arm, judge) 位置互换判两遍(`[[A]]/[[B]]/[[tie]]`), 两序不一致→tie; 跨 judge 不一致→tie(保守合成); judge prompt 明示忽略长度差异;
- **管线自检**: A 路调用前后查 traceRing, 无 fanout/cache 事件则该题记 `moaPipeline:false`(防 purpose 标记静默绕过拦截器);
- **产物**: `~/.dsh/moa-native-eval/<run_id>/{meta.json, gen.jsonl, judge.jsonl, summary.json}` 逐事件 append, 可审计可复算;
- **约束**: dataset 路径白名单(`~/.dsh/moa-native-eval\` 或 `~/.dsh/moa-native-eval/`), limit≤100, POST body≤8MB;
- **题集**: Arena-Hard v2.0(750 题=coding253/math247/creative250)下载于 `~/.dsh/moa-native-eval\data\questions.jsonl`, 分层抽样 `pilot50.jsonl`/`smoke3.jsonl`(seed 42 可复现)。

**读法**: `summary.pairs.<配方名>.win/lose/tie` = 该配方 vs baseline 胜负(保守口径, tie 偏多属正常); `summary.gen.<arm>.avgChars/avgMs/inTok/outTok` = 生成侧计量; `win+lose)/(judged)` 显著>50% 才是真实信号, 50 题试点建议同时看 moaPipeline 计数是否等于题数(管线全触发)。

成本提示: guidance 在请求尾部(前缀缓存之外), 每步 agg 全价重付; N 路 max 档思考可撑 guidance 至 20k-50k tok。开启后上下文圈分子如实上涨=成本显式可见。思考永不进会话历史(guidance 下一步蒸发)。

### v27(2026-10-28): subagent 门控 + 预运行框架

**A · subagent 门控(默认只给主会话)**: 子会话识别=会话头 `origin:'subagent'` 或 `delegationDepth>0`(创建即定, 只读一次缓存; 判不出=按主会话, 门控只收紧子会话不误伤)。三态 `subagent_policy`(控制台「subagent 门控」下拉, 全局字段不随配方):

| 值 | 行为 |
|---|---|
| `"passthrough"`(默认) | 子会话零扇出零注入, 直转 aggregator 真实路由(只付一次 agg 成本) |
| `{"every_n": N}` | 子会话每第 N 次被拦截请求放一次完整 MoA(第 1 次必扇; 计数按会话累计, purpose 辅助调用不消耗) |
| `"full"` | 旧行为: 子会话与主会话同权全扇 |

主会话永远不受门控影响; /moaR//moaF 斜杠显式触发在子会话同样过门控(想显式放开=配 every_n)。

**B · 预运行框架(guidance 机制段重写)**: 机制段从「参考输入」改为「预演记录」(2026-11-04 前一度用「草稿」, 用户裁定语义粗糙——旧概念=并行执行预演)——明示各路是 agg 本人在同一局面下先跑过一遍的预演(之前尝试过什么/发现了什么问题/对当下局面怎么看), agg 是唯一执行者, 结尾固定「对照它们核对自己的判断, 再超越它们作答」。(v4.4.0 起该段**不再含 MoA/参考模型等专名**, 见 v19-v20 节「模型面零框架词」。)**实用推论**: 与 aggregator 同模型的 ref 边际价值低(≈自己预演一遍自己), 阵容里可去掉该路省一路成本——默认四路阵容中的 glm-5.3-Flash ref 与 agg 同模型, 可按此裁撤。

- 验收: `node scripts/verify-v27.mjs`(策略解析/门控计数/机制段文本/client 序列化往返断言)。

### v4.3.7(2026-10-30): 伪模型视觉模态派生(修 read_image "does not declare image input")

**问题**: 伪模型此前三处硬编码 `inputModalities:["text"]`——选 moa-native 配方的会话里 `read_image`/贴图被宿主入口闸(dsh-acp 按会话路由的模态声明判定)拒绝, 即使配方成分(如 qwen3.8)实际有视觉。属「假阴性」: LLM 层对 text-only 路本有图片投影降级(dsh-llm projectImagesForTextModel), 闸门声明才是唯一卡点。

**修复(用户裁定: C 并集口径+显式开关+完全自洽)**:
- **派生(默认)**: 伪模型广告 = 生效配方成分(agg∪refs)目录声明的**并集**——任一成分有 image 即 `["text","image"]`。红利: vision refs 看图→guidance 转述给 text agg(「视觉转述」MoA 特有形态)。
- **自洽性**: 闸门只承诺入口; 数据流各成分按自身声明治理——text-only 路自动收图片投影占位, 不炸; 声明视觉永不产生任何一路处理不了的请求。
- **显式终裁(与成分零偶联)**: 配方级/顶层 `inputModalities: ["text"]|["text","image"]` 强制覆盖派生(面板「视觉」三态下拉: 派生·并集/仅文本/文本+图像; 切回派生=null 显式清除不残留)。~~`model_modalities` 每模型纠偏表~~ v4.3.8 移除——单一事实源=DSH 设置页·模型条目·输入类型(目录错在源头修, 派生 30s 内自动跟随)。
- **工程形态**: 目录快照缓存(启动预热+30s TTL; 空目录不盖 TTL=恒重试, provider 就绪后秒级自愈); listModels(同步)读缓存, resolveModel/prepareCall(异步)刷新后重算——read_image 闸经 resolveModelInfo→resolveModel 拿到新鲜值。派生审计行打成分明细(每路 vision/text+来源 catalog/unknown)。
- 附带修复: v21/v22 verify 陈旧锚点(v27 文案变更遗留); `git stash` 会经 autocrlf 重写工作区行尾(LF→CRLF 破坏多行提取式断言), 已恢复——对照基线勿用 stash, 用 `git show HEAD:file`。
- 验收: `node scripts/verify-v28.mjs`(36 断言: 派生行为 7/normMods 5/源码结构 8/配置层 5/client 往返 8/版本 1); 七套全量回归绿。

### v4.3.8(2026-10-30): 影子层移除 + 设置时视觉提醒

- **model_modalities 移除(用户裁定"多此一举"成立)**: DSH 设置页模型条目本身有输入类型编辑器(text/image 复选框写回 profile 覆盖 catalog)——模态唯一事实源在设置页, 影子备份层违背单一事实源; 旧配置带该字段=面板红条弃用警告(fail-visible)。派生签名 4 参→3 参(目录快照唯一来源)。
- **设置时提醒(用户需求"设置的时候提醒全部具有视觉或缺少视觉回退文本")**: ①ref 行与 agg 行 **👁/📄徽章**(悬停提示: 视觉模型可看图/纯文本自动投影降级/无声明按文本计), 数据=host models 端点顺路收集的 modsBy(零额外调用); ②**视觉构成汇总行**: "refs N/M 路有视觉, agg 有视觉(图像直达)/纯文本(vision refs 看图转述)"——设置阵容时即见全链路视觉口径; ③模型视觉修正入口指路(设置页·模型条目·输入类型, 改后 30s 派生自动跟随)。

### v4.6(2026-11-13): 全局模型退化守卫(全模型覆盖 · 检出即中止并标记)

**动因(实锤)**: `session-<id>` 2026-11-13 12:03:03 北京,「节拍MOA」配方的聚合器(minimax M3.1 Flash)产出可见输出 75,579 字符 / 7,699 行 / 去重后仅 13 种(`card查。`×3686、`card card。`×3141), 尾部还漏出原始工具调用信封 `<]minimax[>[</content>…` ⇒ 用户肉眼可见「明显退化」, 而守卫账本**零记录**。

**根因**: 判据的「结构豁免」是**前置短路**(尾窗 ≥6 行且归一化去重比 <0.5 ⇒ 直接不命中) ⇒ 判据方向与退化相反——去重比越低(=越退化)越容易触发豁免; 实锤样本字符级 12-gram 比 0.0918(阈值 0.3, 本应命中)被豁免挡下。文档写的「≥2 种归一化模板」条件旧码**未实现** ⇒ 多模板循环照样豁免。

**判据修正(三级序, 顺序不可换)**:
1. **短行主导(主判据)**: 原始行(不做数字归一, 归一会把正常 CSV 行压成同形)长度 ≤20 字符、条数 ≥30、占全部行 ≥0.4、去重种类 ≤3 ⇒ 命中。覆盖「换词绕写」变体(`card查。`/`card card。`/`card 查。` 三种各占 1/3, 按单行计数会漏)。
2. **结构豁免(受约束)**: 归一化模板 ≤2 种且模板行长 ≥24 ⇒ 合法结构冗余(日志/CSV/表格), 跳过字符级; 窗口截断时首行残行不计入模板数(否则凭空多一种模板 ⇒ 豁免失效 ⇒ 误杀日志)。
3. **字符级**: 尾窗 distinct 12-gram <0.3 ⇒ 命中(长句复读兜底)。thinking 通道保持既有两半窗判据序 ⇒ 长句复读的既有捕获不回退。

**全局覆盖(单一拦截点)**: 挂 `llm/stream` waterfall **内层**(注册位在 moa-native 自身拦截器之后 ⇒ 只包裹真实 adapter 流, 每模型调用恰好一次检测/一次记账, 不包裹伪路由合成流)。宿主 `dsh-llm` 的 `streamWithRegistration` 统一汇入该 waterfall ⇒ 一处即覆盖: ①主会话原生模型流 ②subagent 流 ③`moa` 插件(moa_analyze/loop/hunt)的 refs+agg ④moa-native 的 refs+agg ⑤**其它插件的模型调用**(如 skill-scout 的技能评审, `ctx.get('llm').stream`)——同一 llm 服务 ⇒ 同一 waterfall ⇒ 自动覆盖(2026-11-13 逐插件审计: 仓内所有 `llm.stream` 调用点无一例外)。

**处置(用户裁定「守卫可以不拦, 但一定要标记」)**: 检出即**中止**(合成 error finish chunk, code=`GUARD_DEGENERATED` ⇒ agent loop 走失败步、可换模型重试, 不崩 turn) + **标记**(账本 `marked=true` & `source=global`, `note` 写请求末条 user 消息摘要作归属线索——请求信封无 sessionId)。

**可见面(三处)**: ①账本 `~/.dsh/moa-native-health/guard-YYYYMMDD.jsonl` ②面板「🛡 守卫健康」卡新增 **「⛔标记」列**(与 ✗失败/⊘剔除/⚡中止/⏱超时/⚠警告并列) ③轨迹面板: MoA 泳道的退化中止以 `agg failed(GUARD_DEGENERATED)` 呈现。

**工具**: `scripts/verify-v46-global-guard.mjs`(单元断言)· `scripts/verify-v46-realdata.mjs`(真实会话回归)· `scripts/verify-v46-locate-degenerations.py`(**「哪些会话退化了」直答**: 历史线用同源判据全量复扫 + 账本线归因)· `scripts/verify-v46-production-canary.mjs`(上线 canary 三面核对)。

### v4.6.3(2026-11-13): 补流终态必检(消 <4096 字符的短退化盲区)

**盲区(实锤)**: v4.6 的全局守卫只在 `total() >= GUARD_CHECK_STEP`(4096) 时检查, 且**无流终态必检** ⇒ 非 MoA 流(主会话原生模型 / subagent / 其它插件)若退化输出 **< 4096 字符**(如「card查。」×300 ≈ 2,900 字)全程**一次都不检查** ⇒ 不中止也不标记——正是「守卫可以不拦, 但一定要标记」这条裁定的漏口。MoA 的 agg 侧同款盲区(只有步进检; ref 侧本来就有终检)。

**修法**: 流终态(上游正常走完)再检一次, 与 MoA ref 终检同语义(同款实现见 §六 终检段)。全局守卫的步进检与终态检**共用同一个 `abortOn`**(单点中止语义: 账本 `marked=true`+`source=global` ⇒ 合成 error finish `GUARD_DEGENERATED`, 不 throw 不崩 turn), `aborted` 闸防重复判; agg 侧终态检受 `E.guard` 开关与 `finErr` 闸保护。

**证据**: ①判据本身对短输出有效(2,898 字符退化流 → `short-repeat` / 211 次重复)⇒ 漏检只在触发点, 不在判据; ②真实语料分带实测(10,773 通道): 200–4095 带 **4,521 条命中 0** ⇒ 补检零误报; ③全量回归 60 会话 / 14,544 受检通道 → 命中 1 条(11-13 12:03 那次 minimax 聚合器退化, `session-<id>`, 75,579 字符, ratio 0.987)⇒ 零误报; ④沙箱端到端三案: 盲区带退化流(2,950 字符)→ `GUARD_DEGENERATED` 捕获(步进检不可能触发 ⇒ 只有终态检能抓到)· 正常短流(1,802 字符)→ 正常结束不误杀 · 长退化流(14,498 字符)→ 步进检照常捕获(既有能力不回退)。

**回归脚本假阴性修复(2026-11-13 实锤)**: `scripts/verify-v46-realdata.mjs` 此前只收 `session-` 前缀的会话目录(实际另有裸 UUID 形态), 且用 node 的 zlib 解压——而会话文件是 DSH 追加写的**多帧 zstd + 自定义帧封装**, node 解不了(实测 `ZSTD_error_prefix_unknown`, 只出首帧)⇒ 报「受检消息通道 0 条」而被误读成「零误报」。现改为: 委托 python 扫描器(`zstandard` 流式解, 判据同源) + 【零会话/零通道即失败】闸 ⇒ 假阴性无法再以「通过」面貌出现; locate 脚本同步补报受检通道数(两脚本口径一致)

### §三十(2026-12-25): toolUpdate / systemPromptUpdate 能力声明透传

**背景**: DSH 的 on-demand 工具加载(`load_tools`)按 route 的 `LlmResolvedModelInfo.toolUpdate` 声明分流: 有声明 ⇒ 后加的 tool 以 `deferLoading:true` 声明 + 追加 developer `tool-addition` 消息(保前缀, 命中缓存); 无声明 ⇒ 整份 tools 重发 + 剥 developer。moa-native 伪模型的 `resolveModel()` / `prepareCall()` 此前不声明这两个字段。

**改动**:
- 伪模型声明从真实 serving 路由实时读取(`ctx.llm.resolveModelInfo`, 不缓存): 非 relay 取 aggregator, relay 取 chain 各段交集(任一段不一致 → 不声明), refs 单列观测; **只在真实路由自己声明时才同值声明**(绝不凭空声明——向不支持的 provider 发 `defer_loading` 会 400)。
- 顶层配置键 `toolUpdateOverride`(`{"provider/model": "addition-only"|"in-history"|"off"}`, 缺省 auto; 参数台账见 `docs/parameters.md`)。
- 观测: 三条转发分支逐请求记录(tools / deferLoading / developer / tool-addition / tool-removal / toolHistory 计数); 状态端点 `GET /moa-native/toolupdate.json` 输出「伪模型 → 真实 serving 路由 → resolved toolUpdate」表 + 最近 20 条请求。
- 验收: `node scripts/verify-v51-toolupdate.mjs`(源码静态断言 + 纯函数提取式单测)。

**机制边界(重要)**: moa-native 的 `llm/stream` 监听器对伪 provider 短接 waterfall(不调 `next()`) ⇒ 伪模型声明是**元数据层**(可观测 / request-context), 不进入 dsh-llm `projectToolUpdates`; 真正发往 provider 的投影由内层真实 route 的 adapter 自身声明决定。因此 `toolUpdateOverride` 不能改变真实 provider 请求; 当前生产 serving 路由(pi-ai `openai-responses` 系)均未声明 toolUpdate ⇒ 走全量 tools 路径。。
