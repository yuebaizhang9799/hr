import readline from "node:readline";
import { stdin as input, stdout as output } from "node:process";
import { makeActor, type Actor } from "./domain.js";
import { InterviewAgent } from "./agent.js";
import { JsonStore } from "./store.js";

const presets: Record<string, Actor> = {
  interviewer: makeActor({ id: "interviewer-1", name: "周敏", role: "interviewer" }),
  hr: makeActor({ id: "hr-1", name: "李华", role: "hr" }),
  hr2: makeActor({ id: "hr-2", name: "王芳", role: "hr" }),
  both: makeActor({ id: "both-1", name: "张爽", roles: ["hr", "interviewer"] }),
  admin: makeActor({ id: "admin-1", name: "管理员", role: "admin" })
};

let actor = presets.interviewer;
const stateFile = process.env.STATE_FILE ?? "./data/state.json";
const agent = new InterviewAgent(new JsonStore(stateFile));
const interactive = Boolean(input.isTTY);

const rl = readline.createInterface({
  input,
  output: interactive ? output : undefined,
  terminal: interactive
});

function printHelp(): void {
  console.log(`
约面 Agent 本地对话
当前身份：${actor.name}（${actor.roles.join("+")}）

切换身份：/as interviewer | /as hr | /as hr2 | /as both | /as admin
查看帮助：/help
退出：/quit 或 Ctrl+C

可试指令：
  查看本周场次
  确认 S01、S02
  锁定 S01 给林可 10 分钟
  林可确认 S01
  正式约面 S01
  释放 S02
  S03 需要改期
`);
}

printHelp();
if (interactive) process.stdout.write(`${actor.name}> `);

for await (const raw of rl) {
  const line = raw.trim();
  if (!line) {
    if (interactive) process.stdout.write(`${actor.name}> `);
    continue;
  }

  if (line === "/quit" || line === "/exit") break;

  if (line === "/help") {
    printHelp();
    if (interactive) process.stdout.write(`${actor.name}> `);
    continue;
  }

  const as = line.match(/^\/as\s+(\w+)$/i);
  if (as) {
    const key = as[1].toLowerCase();
    if (!(key in presets)) {
      console.log(`未知身份：${key}。可用：${Object.keys(presets).join(", ")}`);
    } else {
      actor = presets[key];
      console.log(`已切换为 ${actor.name}（${actor.roles.join("+")}）`);
    }
    if (interactive) process.stdout.write(`${actor.name}> `);
    continue;
  }

  const reply = await agent.handle(actor, line);
  console.log(`\nAgent [${reply.ok ? "ok" : "fail"}]：${reply.text}\n`);
  if (interactive) process.stdout.write(`${actor.name}> `);
}

rl.close();
console.log("已退出。");
