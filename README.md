# 约面 Agent MVP

一个运行在飞书约面群里的最小 Agent。它维护面试预留场次，支持确认、调整、释放、锁定和绑定候选人。第一版不直接接触候选人，也不自动创建飞书招聘正式面试。

完整的项目目标、需求说明、业务流程、MVP 范围和验收标准见 [`docs/PRODUCT_SPEC.md`](docs/PRODUCT_SPEC.md)。Cursor 会通过 `.cursor/rules/project-context.mdc` 自动获得关键项目约束。

使用 Cursor 继续开发时，可直接执行 [`docs/CURSOR_BUILD_TASK.md`](docs/CURSOR_BUILD_TASK.md) 中的首轮任务。

若要把约面协调之外的招聘能力（飞书招聘读写、数据洞察、日报播报）整合进同一个 Agent，先读 [`docs/UNIFIED_AGENT_ARCHITECTURE.md`](docs/UNIFIED_AGENT_ARCHITECTURE.md)，其中盘点了现有代码与产品文档的落差，并给出了跨领域的能力域划分和安全护栏设计。

## 产品边界

- HR 始终负责候选人微信沟通和正式约面授权。
- 面试官在飞书群里确认或调整时间。
- Agent 负责理解群指令、校验状态、维护场次和记录操作。
- 模型只负责理解；状态、权限、冲突和执行由程序负责。

## 本地启动

需要 Node.js 20+。

```bash
npm install
cp .env.example .env
npm run dev
```

打开健康检查：`GET http://localhost:3000/health`

### 最快：终端里直接对话

```bash
npm run chat
```

若本机没有全局 Node，可用：

```bash
./scripts/chat.sh
```

默认身份是面试官「周敏」。输入 `/as hr` 可切到 HR「李华」，`/help` 看指令，`/quit` 退出。

### 不接飞书时模拟群消息

```bash
curl -X POST http://localhost:3000/simulate \
  -H "content-type: application/json" \
  -d '{"actorId":"interviewer-1","actorName":"周敏","actorRole":"interviewer","text":"确认 S01、S02"}'
```

也可以依次模拟：

```text
确认 S01、S02
锁定 S01 给林可 10 分钟
林可确认 S01
正式约面 S01
释放 S02
```

## 飞书接入

1. 在飞书开放平台创建企业自建应用并开启机器人能力。
2. 申请接收群消息、机器人发送消息等必要权限。
3. 订阅 `im.message.receive_v1` 事件，使用长连接接收事件。
4. 将机器人加入测试群。
5. 在 `.env` 填入应用凭证，并设置 `FEISHU_ENABLED=true`。

当前 `src/adapters/feishu.ts` 已提供长连接入口。正式测试前需要在开发者后台完成权限与事件订阅，并根据租户消息载荷校准 @机器人 文本清洗。

## 核心状态

```text
proposed   建议中
reserved   已预留
locked     暂时锁定
pending    待正式约面
scheduled  已正式约面
released   已释放
reschedule_requested  申请改期
```

第一版场次数据保存在 `data/state.json`。生产化时可将 `JsonStore` 换成多维表格或数据库，领域层和指令层无需变化。

## 下一步

1. 用一个真实HR、一个面试官和一个测试群跑六个场景。
2. 接飞书忙闲查询，替换种子时间。
3. 面试官确认后创建日历预占。
4. 最后评估飞书招聘正式约面的写入接口。
