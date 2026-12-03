import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const pi = process.env.PI_BIN ?? join(homedir(), ".pi/agent/bin/pi");
const extension = fileURLToPath(new URL("./extension.ts", import.meta.url));

test("Pi RPC: background questions, stop/archive, exact transcript recovery, no replay", { timeout: 35_000 }, async () => {
  const tmp = await mkdtemp(join(tmpdir(), "pi-rpc-subagents-"));
  const agent = join(tmp, "agent");
  const cwd = join(tmp, "work");
  await mkdir(agent);
  await mkdir(cwd);
  const requests = [];
  let finishParent;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    requests.push(data);
    const last = data.messages.at(-1);
    const user = data.messages.findLast(m => m.role === "user");
    const text = JSON.stringify(user?.content);
    if (last.role === "user" && text?.includes("Hold the parent turn")) {
      await new Promise(resolve => { finishParent = resolve; });
    }
    const tool = (id, args, name = "ask_parent") => ({ tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(typeof args === "string" ? { question: args } : args) } }] });
    let delta;
    if (last.role === "tool" && last.tool_call_id === "call_launch") delta = { content: "Worker dispatched." };
    else if (last.role === "tool" && last.tool_call_id === "call_write") delta = tool("call_bash", { command: "test -f worker.txt && printf verified" }, "bash");
    else if (last.role === "tool" && last.tool_call_id === "call_bash") delta = { content: "Write and Bash done." };
    else if (text?.includes("Launch using the parent tool")) delta = tool("call_launch", { action: "start", model: "mock/worker", thinking: "xhigh", notifyOnCompletion: false, text: "Exercise built-in tools" }, "rpc_subagent");
    else if (text?.includes("Exercise built-in tools")) delta = tool("call_write", { path: "worker.txt", content: "worker output\n" }, "write");
    else if (last.role === "tool" && last.tool_call_id === "call_one") delta = tool("call_two", "Which label?");
    else if (last.role === "tool" && last.tool_call_id === "call_two") delta = { content: "Done with both replies." };
    else if (text?.includes("Explicit parent answer")) delta = { content: "Recovered from saved question." };
    else if (text?.includes("Inspect prior answers")) delta = { content: "Read old answers." };
    else if (text?.includes("Ask before crash")) delta = tool("call_crash", "What to recover?");
    else if (text?.includes("Ask two questions")) delta = tool("call_one", "Which version?");
    else delta = { content: "Parent is responsive." };
    const payload = (delta, finish_reason) => JSON.stringify({ id: `mock_${requests.length}`, object: "chat.completion.chunk", created: 1, model: "test", choices: [{ index: 0, delta, finish_reason }] });
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${payload({ role: "assistant", ...delta }, null)}\n\ndata: ${payload({}, delta.tool_calls ? "tool_calls" : "stop")}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const parents = [];
  try {
    await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { mock: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "mock", models: [
      { id: "test", name: "test", contextWindow: 32_000, maxTokens: 4096 },
      { id: "worker", name: "worker", reasoning: true, thinkingLevelMap: { xhigh: "xhigh" }, contextWindow: 32_000, maxTokens: 4096 },
    ] } } }));
    await writeFile(join(agent, "AGENTS.md"), "Global context fixture\n");
    await writeFile(join(cwd, "AGENTS.md"), "Workspace context fixture\n");
    const globalExtensions = join(agent, "extensions");
    const projectExtensions = join(cwd, ".pi", "extensions");
    await mkdir(globalExtensions);
    await mkdir(projectExtensions, { recursive: true });
    await writeFile(join(globalExtensions, "fleet.ts"), `export { default } from ${JSON.stringify(extension)};`);
    for (const [dir, name] of [[globalExtensions, "global_fixture"], [projectExtensions, "project_fixture"]]) {
      await writeFile(join(dir, "fixture.ts"), `export default pi => pi.registerTool({
        name: "${name}", label: "${name}", description: "Test discovery",
        parameters: { type: "object", properties: {} },
        async execute() { return { content: [{ type: "text", text: "loaded" }] }; },
      });`);
    }

    function parent(extra = [], env = {}) {
      const child = spawn(pi, ["--offline", "--no-approve", "--no-mcp", "--no-extensions", "--no-skills", "--no-context-files", "--mode", "rpc", "--model", "mock/test", "--thinking", "off", "-e", extension, ...extra],
        { cwd, env: { HOME: homedir(), PATH: process.env.PATH, PI_CODING_AGENT_DIR: agent, PI_TELEMETRY: "0", ...env } });
      const closed = once(child, "close");
      parents.push({ child, closed });
      const events = [];
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", data => { stderr += data; });
      createInterface({ input: child.stdout }).on("line", line => { try { events.push(JSON.parse(line)); } catch { stderr += line; } });
      async function find(pred, start = 0) {
        for (let i = 0; i < 240; i++) {
          const found = events.slice(start).find(pred);
          if (found) return found;
          if (child.exitCode !== null) break;
          await delay(25);
        }
        assert.fail(`Missing event after ${start}: ${JSON.stringify(events.slice(start).filter(e => ["response", "extension_ui_request"].includes(e.type)))} ${stderr}`);
      }
      let sequence = 0;
      async function rpc(type, fields = {}) {
        const id = String(++sequence);
        child.stdin.write(JSON.stringify({ type, id, ...fields }) + "\n");
        const e = await find(e => e.type === "response" && e.id === id);
        assert.ok(e.success, e.error);
        return e.data;
      }
      async function command(args) {
        const start = events.length;
        await rpc("prompt", { message: `/subagents ${args}` });
        const e = events.slice(start).filter(e => e.type === "extension_ui_request" && e.method === "notify" && !e.message.startsWith("Background subagent ")).at(-1);
        assert.ok(e, `No command result for ${args}`);
        return e.message;
      }
      return { child, closed, events, find, rpc, command };
    }
    let p = parent();
    await p.rpc("prompt", { message: "Initialize the parent history." });
    await p.find(e => e.type === "agent_settled");
    const state = await p.rpc("get_state");
    const created = await p.command("start --no-notify Ask two questions");
    assert.match(created, /^Subagent [a-f0-9-]+: prompt accepted/);
    const id = created.split(" ")[1].slice(0, -1);
    async function status(expected, questionText) {
      for (let i = 0; i < 50; i++) {
        const w = JSON.parse(await p.command(`status ${id}`));
        if (w.state === expected && (!questionText || w.question?.text === questionText)) return w;
        await delay(30);
      }
      assert.fail(`Subagent did not reach ${expected} ${questionText ?? ""}.`);
    }
    const widget = (id, state) => e => e.method === "setWidget" && e.widgetKey === "rpc-subagents" &&
      e.widgetLines?.some(line => line.includes(id.slice(0, 8)) && line.includes(state));
    const first = await status("needs_reply", "Which version?");
    await p.find(widget(id, "needs_reply"));
    const initialRequest = requests.at(-1);
    assert.deepEqual(initialRequest.tools.map(t => t.function.name).sort(), ["ask_parent", "bash", "edit", "find", "global_fixture", "grep", "ls", "read", "write"]);
    assert.match(JSON.stringify(initialRequest.messages), /Global context fixture/);
    assert.match(JSON.stringify(initialRequest.messages), /Workspace context fixture/);
    const eventIndex = p.events.length;
    await p.rpc("prompt", { message: "Parent can take another turn now." });
    await p.find(e => e.type === "agent_settled", eventIndex);
    assert.match(await p.command(`answer ${id} stale Wrong`), /No matching live question/);
    assert.equal(JSON.parse(await p.command(`wait ${id}`)).state, "needs_reply");
    assert.match(await p.command(`answer ${id} ${first.question.id} Alpha`), /Reply sent/);
    const second = await status("needs_reply", "Which label?");
    assert.notEqual(second.question.id, first.question.id);
    assert.match(await p.command(`answer ${id} ${first.question.id} Wrong`), /No matching live question/);
    assert.match(await p.command(`answer ${id} ${second.question.id} Beta`), /Reply sent/);
    const done = await status("idle");
    await p.find(widget(id, "idle"));
    assert.match(done.result, /both replies/);
    assert.equal(done.question, undefined);
    const duplicate = parent(["--session", state.sessionFile]);
    assert.match(await duplicate.command("list"), /already open/);
    duplicate.child.stdin.end();
    await duplicate.closed;
    assert.match(await p.command(`pause ${id}`), /: paused\./);
    await p.find(widget(id, "paused"));
    const beforeArchive = p.events.length;
    assert.match(await p.command(`archive ${id}`), /history kept/);
    await p.find(e => e.method === "setWidget" && e.widgetKey === "rpc-subagents" && !e.widgetLines, beforeArchive);
    assert.equal(await p.command("list"), "No subagents.");
    assert.match(await p.command("all"), /archived/);
    p.child.stdin.end();
    await p.closed;
    const beforeRestore = requests.length;
    p = parent(["--continue", "--approve"]);
    assert.match(await p.command("all"), /archived/);
    assert.match(await p.command(`unarchive ${id}`), /no process started/);
    assert.equal(requests.length, beforeRestore);
    assert.match(await p.command(`resume ${id} Inspect prior answers`), /prompt accepted/);
    const resumed = await status("idle");
    assert.deepEqual(resumed.session, first.session);
    const prior = JSON.stringify(requests.at(-1).messages);
    assert.match(prior, /Alpha/);
    assert.match(prior, /Beta/);
    assert.ok(requests.at(-1).tools.some(t => t.function.name === "project_fixture"));
    await p.command(`send ${id} Ask before crash`);
    const pending = await status("needs_reply", "What to recover?");
    p.child.kill("SIGKILL");
    await p.closed;
    const crashRequests = requests.length;
    p = parent(["--continue"]);
    for (let i = 0; i < 100; i++) {
      const list = await p.command("list");
      if (list.includes("paused") || list.includes("interrupted")) break;
      assert.match(list, /already open/);
      await delay(30);
    }
    const restored = JSON.parse(await p.command(`status ${id}`));
    assert.equal(restored.question.id, pending.question.id);
    assert.equal(restored.question.delivery, "uncertain");
    assert.equal(requests.length, crashRequests);
    assert.match(await p.command(`answer ${id} ${pending.question.id} stale`), /live child/);
    const recovery = await p.command(`resume ${id} q=${pending.question.id} Recover explicitly`);
    if (restored.state === "interrupted" && recovery.includes("stopped child")) {
      // Some container PID 1 implementations do not reap orphaned groups; fail closed.
      assert.equal(requests.length, crashRequests);
    } else {
      assert.match(recovery, /prompt accepted/);
      assert.match((await status("idle")).result, /saved question/);
    }

    const launchIndex = p.events.length;
    await p.rpc("prompt", { message: "Launch using the parent tool" });
    await p.find(e => e.type === "agent_settled", launchIndex);
    const dispatched = await p.command("list");
    const workerId = /^([a-f0-9-]+) \w+: Exercise built-in tools$/m.exec(dispatched)?.[1];
    assert.ok(workerId, dispatched);
    const worker = JSON.parse(await p.command(`wait ${workerId}`));
    assert.equal(worker.state, "idle");
    assert.equal(worker.model, "mock/worker");
    assert.equal(worker.thinking, "xhigh");
    assert.equal(worker.result, "Write and Bash done.");
    const shellResult = requests.find(r => r.model === "worker" && r.messages.at(-1).tool_call_id === "call_bash");
    assert.match(JSON.stringify(shellResult?.messages.at(-1).content) ?? "", /verified/);
    assert.equal((await p.rpc("get_state")).model.id, "test");
    assert.match(await p.command("start --model mock/missing No fallback"), /Unknown subagent model/);
    assert.match(await p.command("start --model mock/test --thinking xhigh No fallback"), /Unsupported thinking level/);
    const readonly = await p.command("start --model mock/worker --thinking xhigh --read-only --no-notify Read-only job");
    const readonlyId = /^Subagent ([a-f0-9-]+): prompt accepted/.exec(readonly)?.[1];
    assert.ok(readonlyId, readonly);
    assert.equal(JSON.parse(await p.command(`wait ${readonlyId}`)).state, "idle");
    const readonlyRequest = requests.findLast(r => r.model === "worker" && JSON.stringify(r.messages.at(-1)).includes("Read-only job"));
    assert.deepEqual(readonlyRequest?.tools.map(t => t.function.name).sort(), ["ask_parent", "find", "grep", "ls", "read"]);
    await p.command(`pause ${readonlyId}`);
    const isolated = await p.command("start --no-extensions --no-notify Isolated job");
    const isolatedId = /^Subagent ([a-f0-9-]+): prompt accepted/.exec(isolated)?.[1];
    assert.ok(isolatedId, isolated);
    assert.equal(JSON.parse(await p.command(`wait ${isolatedId}`)).state, "idle");
    const isolatedRequest = requests.findLast(r => JSON.stringify(r.messages.at(-1)).includes("Isolated job"));
    assert.deepEqual(isolatedRequest?.tools.map(t => t.function.name).sort(), ["ask_parent", "bash", "edit", "find", "grep", "ls", "read", "write"]);
    await p.command(`pause ${isolatedId}`);

    const notices = () => p.events.filter(e => e.type === "message_end" && e.message?.customType === "rpc-subagent-completion");
    assert.equal(notices().length, 0);
    const notified = await p.command("start --model mock/worker Report when idle");
    const notifiedId = /^Subagent ([a-f0-9-]+): prompt accepted/.exec(notified)?.[1];
    assert.ok(notifiedId, notified);
    const isNotice = e => e.type === "message_end" && e.message?.customType === "rpc-subagent-completion" && e.message.content.includes(notifiedId);
    const firstNotice = await p.find(isNotice);
    await p.find(e => e.type === "agent_settled", p.events.indexOf(firstNotice));
    assert.equal(notices().length, 1);
    assert.equal(JSON.parse(await p.command(`status ${notifiedId}`)).state, "idle");

    const busyIndex = p.events.length;
    await p.rpc("prompt", { message: "Hold the parent turn" });
    for (let i = 0; i < 100 && !finishParent; i++) await delay(20);
    assert.ok(finishParent, "Parent turn did not reach mock provider.");
    try {
      assert.match(await p.command(`send ${notifiedId} Report while busy`), /Prompt accepted/);
      await p.find(e => e.message?.includes?.(`Background subagent ${notifiedId}: idle`), busyIndex);
      assert.equal(notices().length, 1);
    } finally {
      finishParent();
    }
    const secondNotice = await p.find(isNotice, busyIndex);
    await p.find(e => e.type === "agent_settled", p.events.indexOf(secondNotice));
    assert.equal(notices().length, 2);
    p.child.stdin.end();
    await p.closed;
    const beforeNotifyRestore = requests.length;
    p = parent(["--continue"]);
    await p.find(widget(notifiedId, "paused"));
    assert.match(await p.command("list"), new RegExp(`${notifiedId} paused`));
    assert.equal(requests.length, beforeNotifyRestore);
    assert.equal(notices().length, 0);

    const mockWorker = join(tmp, "worker.mjs");
    await writeFile(mockWorker, `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { join } from "node:path";
const emit = frame => process.stdout.write(JSON.stringify(frame) + "\\n");
const dir = process.argv[process.argv.indexOf("--session-dir") + 1];
let first = true;
for await (const line of createInterface({ input: process.stdin })) {
  const { type, id } = JSON.parse(line);
  const reply = (success, data, error) => emit({ type: "response", id, success, data, error });
  if (type === "get_state") reply(true, { sessionFile: join(dir, "test.jsonl"), sessionId: "test", model: { provider: "mock", id: "test" } });
  else if (type === "prompt" && first) {
    first = false;
    reply(true);
    emit({ type: "extension_ui_request", method: "input", id: "dialog", title: "pi-rpc-subagents:" + process.env.PI_RPC_SUBAGENT_TOKEN + ":" + JSON.stringify({ id: "test-question", text: "Has this been persisted?" }) });
  } else if (type === "extension_ui_response") {
    emit({ type: "message_end", message: { role: "toolResult", details: { answered: true, questionId: "test-question" } } });
  } else if (type === "prompt") reply(false, undefined, "Rejected without agent_settled");
  else reply(true);
}
`, { mode: 0o700 });
    const failure = parent([], { PI_RPC_SUBAGENT_BIN: mockWorker });
    const failureCreated = await failure.command("start --no-extensions Verify rejection handling");
    const failureId = /^Subagent ([a-f0-9-]+): prompt accepted/.exec(failureCreated)?.[1];
    assert.ok(failureId, failureCreated);
    await failure.find(e => e.message?.includes?.("needs reply (test-question)"));
    assert.match(await failure.command(`answer ${failureId} test-question Yes`), /Reply sent/);
    assert.match(await failure.command(`send ${failureId} New instructions`), /Prompt not acknowledged/);
    const stopped = JSON.parse(await failure.command(`status ${failureId}`));
    assert.equal(stopped.state, "paused");
    assert.equal(stopped.group, undefined);
    assert.match(stopped.reason, /input will not be replayed/);
    assert.equal(stopped.question?.delivery, "uncertain");
  } finally {
    for (const { child, closed } of parents) {
      if (!child.stdin.destroyed) child.stdin.end();
      const forced = setTimeout(() => child.kill("SIGKILL"), 2500).unref();
      await closed;
      clearTimeout(forced);
    }
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(tmp, { recursive: true, force: true });
  }
});
