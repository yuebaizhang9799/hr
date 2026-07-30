# 统一 HR Agent 顶层架构方案

> 本文回答一个问题：在坚持 `docs/PRODUCT_SPEC.md` 既定产品边界的前提下，如何把"约面协调"之外、已经在 `agent-skills`（BOSS直聘 / 飞书招聘读写 / 招聘数据分析 / 日报播报）里验证过的能力，整合进一个统一的 HR Agent 架构，而不是散成一堆互不管辖的脚本。
>
> 范围裁决（已与业务方确认）：**本轮只做飞书侧统一**（约面协调 + 飞书招聘读写 + 数据洞察 + 播报），BOSS直聘获客暂不纳入，作为独立工具后续再议。**Python 脚本能力（recruitment-base / hc-pm / report 类分析）保留原实现，由本服务作为编排层以子进程方式调用**，不重写成 TypeScript。

## 1. 现状盘点（写在设计之前，必须诚实面对）

### 1.1 代码现状已经超出 `PRODUCT_SPEC.md` 写的"阶段 1"

`PRODUCT_SPEC.md` 第 8.3 节把"自动读取飞书招聘""自动写入飞书招聘正式面试""自动读取日历"都列为 MVP 暂不实现，第 14 节把它们规划在阶段 2/3。但实际代码已经有：

- `src/adapters/hire.ts`：完整的飞书招聘只读 + 写接口封装（`searchTalent`、`listInterviewApplications`、`transferStage` 等），用 `tenant_access_token` 调用 `/hire/v1/*`；
- `src/adapters/calendar.ts`：飞书日历/视频会议/会议室的读写封装（`getFreeBusy`、`createCalendarEvent`、`createMeeting`、`listAvailableRooms`）；
- `src/adapters/contact.ts`：按部门通讯录同步 HR/面试官身份到 `members.json`；
- `src/llm-agent.ts` + `src/tools.ts`：一个基于大模型 function-calling 的执行器，已经把上述适配器包装成工具直接暴露给模型调用。

这意味着**实际实现已经领先于产品文档**，而且领先的部分恰恰是 `hire-edit`/`hire-live` 这两个 skill 已经踩过坑、总结出安全经验的领域。本方案的首要任务不是"要不要接飞书招聘"，而是**给已经存在的飞书招聘/日历读写能力补上 agent-skills 验证过的安全护栏**，并把这次盘点结果同步回 `PRODUCT_SPEC.md`（见第 8 节）。

### 1.2 一个具体的风险点（需要优先修复）

```460:470:src/tools.ts
  private async transferStageForCandidate(...): Promise<ToolResult> {
    ...
    const { stageName: actualStage } = await transferStage(applicationId, targetStage);
```

`transferStage` 会直接调用 `/hire/v1/applications/{id}/transfer_stage` 写生产数据，当前由大模型 function-calling **直接触发执行，没有 dry-run、没有二次确认、没有权限分级**——这与 `hire-edit` skill 总结的经验（"所有写操作默认 dry-run，`--yes` 才落库，终止类高危操作再加 `--confirm-terminate`"）以及本项目自己在 `project-context.mdc` 里写的原则（"正式约面、已绑定场次改期、更换面试官必须由 HR 确认"）都不一致。这是本方案落地时的第一优先级修复项，详见第 4.2 节。

### 1.3 agent-skills 沉淀的可复用经验（结论，细节见前序探索）

| 经验 | 来源 skill | 采纳方式 |
|---|---|---|
| 写操作分三级：dry-run → `--yes` → 高危再加二次确认 | `hire-edit` | 做成本服务的 `writeGuard` 中间件，覆盖所有写适配器 |
| 高成本/限额操作（每日额度）执行前必须显式确认 | `boss`（暂不纳入，但原则通用） | 预留 `costGuard` 接口，未来接 BOSS 或其他限额型操作时复用 |
| 只读查询走"本地缓存 + 异步刷新 + 标注数据新鲜度"，不追求实时 | `hire-live` | 飞书招聘全量拉取慢，Insights 域采用同样模式 |
| 两套统计口径（投递维度 vs 编制维度）不能相减出结论 | `hire-live` | Insights 域输出必须标注口径，不做跨口径运算 |
| 解析外部表格必须按表头名定位，不用列位置索引 | `report`（踩过列顺序漂移的坑） | 所有 CSV/多维表格解析统一走 `HEADER_ALIASES` 模式 |
| 阶段 `stage_id` 不能硬编码，必须实时查询 | `hire-edit` | `hire.ts` 的 `resolveStageId` 已经这么做，保留并推广到其他阶段相关代码 |
| 主数据源不可越界（ATS 状态只能来自飞书招聘） | `boss`、本项目 `project-context.mdc` | 写进第 5 节的边界表，作为跨域强约束 |

## 2. 顶层架构

```text
飞书约面群 / 定时任务 / HTTP 模拟入口
        │
        ▼
┌───────────────────────────────────────────────────────────┐
│                      Agent 服务（本仓库）                    │
│                                                             │
│  适配层 src/adapters/                                       │
│   feishu.ts(IM)  hire.ts(招聘)  calendar.ts(日历)  contact.ts │
│                                                             │
│  能力域 src/domains/  ←── 新增，按业务域拆分现有 tools.ts      │
│   scheduling/   ats/   insights/   reporting/               │
│                                                             │
│  跨域基础设施 src/core/  ←── 新增                             │
│   permissions.ts   audit.ts   write-guard.ts   idempotency.ts│
│                                                             │
│  编排层 src/orchestration/  ←── 新增，调用外部 Python 脚本     │
│   pySkillRunner.ts（子进程调用 recruitment-base/hc-pm/report）│
└───────────────────────────────────────────────────────────┘
        │
        ▼
飞书群回复 / 播报卡片 / 审计日志
```

### 2.1 能力域划分

| 能力域 | 职责 | 主数据源 | 对应现有代码 | 对应 agent-skills 经验 |
|---|---|---|---|---|
| **scheduling**（约面协调） | 面试官产能征集、场次状态机、锁定绑定 | 自有 `data/state.json` | `domain.ts`/`state-machine.ts`/`store.ts` 原样保留 | 本项目原创，无对应 skill |
| **ats**（候选人状态） | 查候选人/投递、阶段流转、（后续）终止恢复 | 飞书招聘（唯一写入口） | `adapters/hire.ts` 收敛进来 | `hire-live`（读）+ `hire-edit`（写安全模型） |
| **insights**（数据洞察） | 转化率、HC 缺口反推、可视化报告 | 飞书招聘快照 / 本地库 | 目前无，新增 | `recruitment-base` + `hc-pm` + `recruitment-report`（子进程编排） |
| **reporting**（播报） | 定时日报/周报，取数于 insights 域格式化发群 | insights 域输出 | 目前无，新增 | `report` + `report-cron` |

**不纳入本轮范围**：sourcing（BOSS直聘获客）。仅在 `src/domains/` 预留同构目录占位，避免未来接入时打乱分层，但不实现具体逻辑。

## 3. 各能力域详细设计

### 3.1 scheduling（现状，改动最小）

维持现有状态机不变。唯一的接口调整：`finalize_schedule`（标记正式约面）在真正调用飞书招聘/日历写入前，必须经过 3.2 节的 `writeGuard`，因为它本质上是一次跨域写操作（scheduling 状态机的终态触发 ats/calendar 的写副作用）。

### 3.2 ats（候选人状态，重点整改域）

把 `adapters/hire.ts` 里"只做 HTTP 封装"的角色，升级为"域逻辑 + 安全护栏"：

- **读操作**（`searchTalent`、`getApplication`、`listInterviewApplications`、`listJobs`）：保持现状，无副作用，随意调用。
- **写操作**（`transferStage`，以及未来若要做的 `terminate`/`restore`/`tag`）：全部经过统一的写操作分级中间件：

```typescript
// src/core/write-guard.ts（新增，设计示意）
type RiskLevel = "normal" | "high";

interface WriteRequest<T> {
  operation: string;          // 如 "ats.transferStage"
  riskLevel: RiskLevel;
  payload: T;
  actor: Actor;               // 必须是 HR 或 admin 才能触发高危操作
  dryRunSummary: string;      // 人类可读的"将要发生什么"
}

async function executeWrite<T, R>(
  req: WriteRequest<T>,
  fn: (payload: T) => Promise<R>,
  confirmed: boolean,
): Promise<{ status: "dry_run" | "executed"; preview: string; result?: R }> {
  if (!confirmed) return { status: "dry_run", preview: req.dryRunSummary };
  if (req.riskLevel === "high") assertHr(req.actor); // 高危操作强制 HR 身份
  const result = await fn(req.payload);
  await audit.record(req);   // 统一审计，不论成功失败
  return { status: "executed", preview: req.dryRunSummary, result };
}
```

- `transferStage` 归为 `riskLevel: "normal"`（对齐 `hire-edit` 的 `move` 命令），仍需先展示 dry-run 预览再执行；候选人终止/淘汰等**尚未实现**的操作一旦要做，归为 `riskLevel: "high"`，需要显式二次确认参数（对齐 `hire-edit` 的 `--confirm-terminate`）。
- 面向大模型的 function-calling 工具定义要拆成两步：`preview_transfer_stage`（只读预览）和 `confirm_transfer_stage`（真正执行），禁止一步到位，从根子上避免模型"一句话就把生产数据改了"。

### 3.3 insights（数据洞察，新增域，编排优先于重写）

不重写 `hc-pm`/`recruitment-base` 的算法逻辑，而是新增一个编排层：

```text
src/domains/insights/
├── index.ts               # 领域入口：暴露"查漏斗转化率""查HC缺口"等意图
└── pySkillRunner.ts        # 子进程调用外部 Python 脚本，捕获 stdout JSON
```

- 复用 `agent-skills/hc-pm/scripts/*.py`、`agent-skills/recruitment-base/*.py` 的现有实现，本服务只负责：
  1. 准备输入（从飞书招聘/多维表格拉取快照 CSV，复用 `hire.ts` 已有的 token 获取逻辑，而不是让 Python 脚本自己重新登录）；
  2. 以子进程方式跑脚本，超时/失败要显式报错，不能静默吞掉（这是本项目一直坚持的原则，`agent-skills` 里的脚本目前没有这层保证）；
  3. 解析脚本输出的结构化 JSON，附加"数据口径"和"生成时间"两个必填字段后再往上传，防止 `hire-live` skill 强调的"投递口径 vs 编制口径"混用问题在这里重演。
- 只读、无副作用，天然不需要 `writeGuard`。

### 3.4 reporting（播报，新增域）

对齐 `report` skill 的三段式模型（现状/变化/目标），但把"取数"这一步换成调用 `insights` 域而不是重新解析飞书表格：

```text
insights.getSnapshot() → reporting.composeDailyReport() → feishu.sendMessage(群)
```

定时触发方式：本服务是常驻 Node 进程，用 `node-cron`（或等价库）在进程内定时，替代 `agent-skills/report` 依赖"系统 crond + 裸环境变量注入"的做法——好处是审计日志、权限校验、失败告警都能复用同一套基础设施，而不是像 `report-cron` skill 文档里坦承的"会话重启会丢定时任务"。

## 4. 跨域基础设施（第一优先级要建的东西）

这些是本次整合真正的"地基"，比具体接哪个 API 更重要：

1. **`src/core/permissions.ts`**：把散落在 `state-machine.ts`（`assertHr`/`assertCanConfirm`）里的权限判断收敛成统一的"角色 × 能力域 × 操作 × 风险级别"矩阵，新增域直接复用，不再各写各的。
2. **`src/core/write-guard.ts`**：见 3.2 节，所有写适配器（`hire.ts` 的 `transferStage`、`calendar.ts` 的 `createCalendarEvent`/`deleteCalendarEvent`）统一接入。当前 `deleteCalendarEvent` 同样没有任何确认机制，属于同一批需要补护栏的对象。
3. **`src/core/audit.ts`**：现在的审计日志（`OperationLog`）只覆盖 scheduling 域（`agent.ts` 第 48 行 `appendLog`），需要扩展成跨域通用格式，把 ats/insights/reporting 的操作也记进同一条时间线，否则以后排查"候选人阶段是谁在什么时候改的"会两边对不上。
4. **幂等键**：`CURSOR_BUILD_TASK.md` 已经把"重复消息不能重复执行"列为验收项，目前落在 scheduling 域内；ats 域的写操作（尤其是飞书事件回调触发的场景）同样需要幂等键，需要抽成公共工具而不是各域重复实现。

## 5. 主数据源边界表（强约束，写进代码注释和 PR checklist）

| 数据 | 唯一权威来源 | 谁能写 | 备注 |
|---|---|---|---|
| 候选人当前 ATS 阶段 | 飞书招聘 | 仅 `ats` 域，且必须经 `writeGuard` | scheduling 域只能读，不能直接改 |
| 面试官忙闲与正式日程 | 飞书日历 | 仅 `ats`/`scheduling` 联合触发的日历适配器 | 预留时间(`proposed`/`reserved`)不写入正式日历，只有 `scheduled` 才落日历事件 |
| 场次预留状态 | 本服务 `data/state.json` | 仅 `scheduling` 域 | 飞书招聘/日历不感知"预留"这个中间态 |
| 招聘漏斗转化率/HC 缺口 | `insights` 域基于飞书招聘快照计算 | 只读派生数据，不回写任何系统 | 输出必须标注口径和生成时间 |

## 6. 目录结构改造提案

```text
src/
├── adapters/          # 外部系统 HTTP 封装（现状保留：feishu/hire/calendar/contact）
├── core/              # 新增：permissions.ts / write-guard.ts / audit.ts / idempotency.ts
├── domains/           # 新增：按业务域重组，逐步把 tools.ts 拆分进来
│   ├── scheduling/    # 现有场次状态机逻辑迁入
│   ├── ats/           # hire.ts 的域逻辑 + write-guard 接入
│   ├── insights/       # 新增，编排 Python 脚本
│   └── reporting/      # 新增
├── orchestration/     # 新增：pySkillRunner.ts 等子进程编排工具
├── domain.ts          # 保留：跨域共享类型
├── agent.ts / llm-agent.ts / tools.ts   # 逐步瘦身，改为按域路由到 domains/*
└── ...
```

这是一次渐进式重构，不要求一次性把 `tools.ts`（目前 447+ 行、所有工具平铺在一个文件里）拆完，但新增能力必须放进新目录，不再往 `tools.ts` 里堆。

## 7. 分阶段路线图

| 阶段 | 内容 | 前置条件 |
|---|---|---|
| **A（地基）** | 建 `core/write-guard.ts`、`core/audit.ts`，先接入现有 `transferStage`、`deleteCalendarEvent` 两个已存在但缺护栏的写操作 | 无，可立即开始 |
| **B（ats 域整理）** | 把 `hire.ts` 相关工具从 `tools.ts` 拆到 `domains/ats/`，读写分离，写操作走 dry-run 两步式 function-calling | 依赖 A |
| **C（insights 域）** | 接入 `pySkillRunner`，先跑通"读取本月飞书招聘快照 → 调用 hc-pm 转化率脚本 → 群内查询"的最小闭环 | 依赖 A（审计）；可与 B 并行 |
| **D（reporting 域）** | 复用 C 的输出，实现进程内定时日报，替代人工触发 | 依赖 C |

## 8. 需要同步回 `PRODUCT_SPEC.md` 的内容

本次盘点发现文档与代码脱节（见 1.1 节），建议在下一次修订 `PRODUCT_SPEC.md` 时：

- 把"自动读取飞书招聘""日历读写"从"阶段 2/3 暂不实现"更新为"已有初步实现，待补安全护栏"；
- 在"不可违反的产品边界"里补一条：**任何飞书招聘写操作必须经过 dry-run + 显式确认，不允许大模型一步直接执行**（目前 `transferStage` 违反了这一条，需要先修复代码再回写文档，避免文档和代码互相打脸）。

## 9. 待验证问题

- 子进程调用 Python 脚本（`pySkillRunner`）的运行环境如何管理：是否需要在本仓库里 vendor 一份 `agent-skills` 的脚本副本，还是通过路径引用外部目录（当前 `agent-skills` 在 `~/Downloads`，不适合作为生产依赖路径，需要先确定脚本的正式落脚点）；
- `insights` 域计算转化率所需的多月飞书招聘快照，是持续用飞书多维表格导出 CSV 的人工流程，还是改为直接调用 `/hire/v1/*` API 自动生成快照——如果选后者，需要重新设计快照存储（当前 `recruitment-base` 是本地 SQLite，是否要挪进本服务的 `data/` 目录，用什么形式存储）；
- 现有 LLM function-calling（`llm-agent.ts`）在改成"两步式"（先 preview 后 confirm）后，如何保证模型不会在同一轮对话里自作主张地连续调用 preview 和 confirm——需要补充针对性的 prompt 约束和测试用例。
