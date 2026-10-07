import { PersonalTraceStore } from "../../src/trace/trace-store.ts";

const [root, userId, taskId, kind, count] = process.argv.slice(2);
if (!root || !userId || !taskId || !kind || !count) throw new Error("fixture_arguments_missing");
const store = new PersonalTraceStore(root, { readonly: true });
console.log("ready");
await Bun.stdin.text();
for (let index = 0; index < Number(count); index += 1) {
  store.append(userId, taskId, [{ at: Date.now(), origin: "host", kind, level: "info", title: kind, detail: { index } }]);
  await Bun.sleep(1);
}
