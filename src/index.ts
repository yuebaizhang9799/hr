import "dotenv/config";
import Fastify from "fastify";
import { z } from "zod";
import { makeActor } from "./domain.js";
import { InterviewAgent } from "./agent.js";
import { startFeishu } from "./adapters/feishu.js";
import { JsonStore } from "./store.js";
import { startReminder } from "./reminder.js";

const stateFile = process.env.STATE_FILE ?? "./data/state.json";
const store = new JsonStore(stateFile);
const agent = new InterviewAgent(store);
const app = Fastify({ logger: true });

app.get("/health", async () => ({ ok: true, service: "interview-agent" }));

const simulateBody = z.object({
  actorId: z.string().min(1),
  actorName: z.string().min(1),
  actorRole: z.enum(["hr", "interviewer", "admin"]),
  text: z.string().min(1)
});

app.post("/simulate", async (request, reply) => {
  const parsed = simulateBody.safeParse(request.body);
  if (!parsed.success) return reply.status(400).send({ ok: false, error: parsed.error.flatten() });
  return agent.handle(
    makeActor({
      id: parsed.data.actorId,
      name: parsed.data.actorName,
      role: parsed.data.actorRole
    }),
    parsed.data.text
  );
});

const port = Number(process.env.PORT ?? 3000);
await app.listen({ host: "127.0.0.1", port });

// 优雅关闭：tsx watch 热更新时 SIGTERM 信号会先到达，
// 关闭 Fastify 后端口立即释放，下一次重启不会 EADDRINUSE
const shutdown = async () => {
  await app.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

if (process.env.FEISHU_ENABLED === "true") {
  const appId = process.env.FEISHU_APP_ID;
  const appSecret = process.env.FEISHU_APP_SECRET;
  if (!appId || !appSecret) throw new Error("启用飞书时必须设置 FEISHU_APP_ID 和 FEISHU_APP_SECRET");
  startFeishu({ appId, appSecret }, agent);
  startReminder(store);
}
