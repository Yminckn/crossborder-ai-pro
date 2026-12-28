"use strict";

// Use Ego's managed task space. No visible browser fallback, CDP port, or system input.
const cp = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { randomUUID } = require("node:crypto");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");

const spaceName = "选品观察台 · 后台销量采集";
const offline = "Ego 未运行，采集已跳过。请手动打开 Ego，程序会在下次查询时重试。";
const unavailable = "无法连接 Ego 后台采集空间，请检查 Ego 是否可用。";

function executable() {
  // Calling the CLI without a running browser may open Ego's main window.
  // Never start the app from a timer. Look in the current Windows session only.
  const script = [
    "$session = [System.Diagnostics.Process]::GetCurrentProcess().SessionId",
    "if (Get-Process -Name ego -ErrorAction SilentlyContinue | Where-Object {",
    "  $_.SessionId -eq $session -and $_.Path -like '*\\ego lite\\Application\\ego.exe'",
    "}) { 'running' }"
  ].join("\n");
  let running;
  try {
    running = cp.execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      windowsHide: true, shell: false, encoding: "utf8", timeout: 6000, stdio: ["ignore","pipe","ignore"]
    }).trim();
  } catch { throw new Error(offline); }
  if (running !== "running") throw new Error(offline);
  const cli = process.env.CB_EGO_BIN || path.join(os.homedir(), ".local", "share", "ego", "active_version_dir", "ego-browser.exe");
  if (!fs.existsSync(cli)) throw new Error("未找到 ego-browser.exe，请检查 Ego 安装。");
  return cli;
}

// The Windows CLI flushes stdout/stderr at the end of the entire command.
// Stream committed JSON lines via a private per-call temp file instead. No store
// data is sent via command-line parameters. Only the parent removes this file.
function openResults(dir = os.tmpdir()) {
  const file = path.join(dir, "selection-" + randomUUID() + ".ndjson");
  const fd = fs.openSync(file, "wx+", 0o600);
  let offset = 0;
  return {
    file,
    read() {
      const size = fs.fstatSync(fd).size - offset;
      if (size <= 0) return [];
      const buf = Buffer.alloc(size);
      const n = fs.readSync(fd, buf, 0, size, offset);
      const end = buf.subarray(0,n).lastIndexOf(10);
      if (end < 0) return []; // Wait for the rest of an incomplete UTF-8 line.
      offset += end + 1;
      return buf.toString("utf8",0,end).split("\n").map(line => JSON.parse(line));
    },
    close() {
      fs.closeSync(fd);
      fs.unlinkSync(file);
    }
  };
}

async function runCli(command, signal, onRow, timeout) {
  signal?.throwIfAborted();
  const cli = executable();
  const results = openResults();
  let poll, deadline, cancel;
  try {
    const moduleUrl = pathToFileURL(__filename).href;
    const input = "const mod=await import(" + JSON.stringify(moduleUrl) + ");" +
      "await mod.default.inEgo(" + JSON.stringify(command) + "," + JSON.stringify(results.file) + ");\n";
    const child = cp.spawn(cli, ["nodejs"], { windowsHide: true, shell: false, stdio: ["pipe","ignore","ignore"] });
    let failed, answer, received = false;
    let rows = Promise.resolve();
    function fail(error) {
      failed ||= error;
      if (child.exitCode === null && !child.killed) child.kill();
    }
    function drain() {
      try {
        for (const msg of results.read()) {
          if (msg.error) failed ||= Object.assign(new Error(msg.error), { egoHold: msg.egoHold });
          if (msg.row) rows = rows.then(() => {
            if (!signal?.aborted) return onRow(msg.row);
          }).catch(fail);
          if (msg.done) { answer = msg.value; received = true; }
        }
      } catch { fail(new Error("Ego 返回的数据格式不正确")); }
    }
    cancel = () => fail(signal.reason || new Error("已停止采集"));
    deadline = setTimeout(() => fail(new Error("Ego 后台采集超时")), timeout);
    signal?.addEventListener("abort", cancel, { once: true });
    child.on("error", () => fail(new Error(unavailable)));
    child.stdin.on("error", () => fail(new Error(unavailable)));
    const closed = new Promise(resolve => child.once("close", resolve));
    poll = setInterval(drain, 400);
    child.stdin.end(input, "utf8");
    const code = await closed;
    clearInterval(poll);
    clearTimeout(deadline);
    drain();
    await rows;
    if (failed || code !== 0 || !received) throw failed || new Error(unavailable);
    return answer;
  } finally {
    clearInterval(poll);
    clearTimeout(deadline);
    if (cancel) signal?.removeEventListener("abort", cancel);
    results.close();
  }
}

// The regular queue and the confirmed queue each get one reusable work page.
// At most two TikTok pages load, even when both queues are due together.
function createBridge(call = runCli, name = spaceName) {
  let active, finishing = Promise.resolve();
  return async function collect(kind, items, signal, onRow) {
    if (!items.length) return;
    signal?.throwIfAborted();
    if (!active) {
      const open = finishing.then(() => {
        signal?.throwIfAborted();
        // Finish opening before handling a pause, so we always have the space id to close.
        return call({ action: "open", name }, null, null, 20000);
      });
      active = { open, users: 0, anchorInUse: false };
    }
    const lease = active;
    if (lease.users >= 2) throw new Error("Ego 后台采集队列已满");
    lease.users++;
    const useAnchor = !lease.anchorInUse;
    if (useAnchor) lease.anchorInUse = true;
    let id;
    try {
      id = await lease.open;
      signal?.throwIfAborted();
      const timeout = kind === "confirmed" ? 550000
        : 30000 + items.length * (kind === "shops" ? 95000 : 39000);
      await call({ action: "collect", name, id, useAnchor, kind, items }, signal, onRow, timeout);
    } catch (error) {
      if (error.egoHold) lease.held = true;
      throw error;
    } finally {
      if (useAnchor) lease.anchorInUse = false;
      if (--lease.users === 0) {
        active = null;
        if (id != null && !lease.held) {
          const closing = call({ action: "finish", name, id }, null, null, 18000);
          finishing = closing.catch(() => {});
          await closing;
        }
      }
    }
  };
}

function controlChanged(error) {
  return /user.control|taken.over|ownership|delegated.to.user|user.takeover|EGO_TASK_SPACE_.*(?:USER|CONTROL)/i
    .test([error?.code,error?.message].join(" "));
}

// This action is only requested by the dashboard's explicit resume button.
// A later space with the same name must never be claimed via an old request.
async function returnControl(hold, call = runCli) {
  const id = await call({ action: "return", name: spaceName, id: hold.id }, null, null, 16000);
  if (id != null) await call({ action: "finish", name: spaceName, id }, null, null, 15000);
}

// Executed by Ego's embedded Node. No access to the user's dashboard space.
async function inEgo(command, output, sdk = globalThis) {
  const send = message => {
    if (!fs.existsSync(output)) throw new Error("已停止采集");
    fs.appendFileSync(output, JSON.stringify(message) + "\n", "utf8");
  };
  const { name, action, id } = command;
  const held = spaceId => send({
    error: "Ego 采集空间已由用户接管，未操作任何标签页。",
    egoHold: { id: spaceId, verify: false }
  });
  try {
    const entry = (await sdk.listTaskSpaces()).find(s => s.name === name);
    if (action === "return") {
      if (!entry) { send({ done: true }); return; }
      if (entry.id !== id || entry.createdBy !== "agent" ||
          !["agentDelegatedToUser", "agent"].includes(entry.ownership)) {
        send({ error: "专用空间的归属已变更。请在 Ego 关闭该采集空间后再恢复。" });
        return;
      }
      const delegated = entry.ownership === "agentDelegatedToUser";
      const task = delegated ? await sdk.takeOverTaskSpace(id) : await sdk.useTaskSpace(id);
      // Explicitly returning a legacy paused batch abandons the old page.
      // Do not read the challenge or require it to succeed before cleanup.
      send({ done: true, value: task.spaceId });
      return;
    }
    if (entry && (entry.createdBy !== "agent" || entry.ownership !== "agent")) {
      held(entry.id);
      return;
    }
    if (action === "open") {
      const task = entry ? await sdk.useTaskSpace(entry.id) : await sdk.createTaskSpace(name);
      send({ done: true, value: task.spaceId });
      return;
    }
    if (!entry || entry.id !== id) {
      if (action === "finish") send({ done: true });
      else send({ error: "Ego 采集空间已关闭。" });
      return;
    }
    const task = await sdk.useTaskSpace(id);
    if (action === "finish") {
      await task.finish({ keep: [] });
    } else {
      const { collectPages } = require("./scrape");
      await collectPages(task, command, row => send({ row }));
    }
    send({ done: true });
  } catch (error) {
    if (controlChanged(error)) held(id);
    else send({ error: unavailable });
  }
}

module.exports = { collect: createBridge(), createBridge, inEgo, openResults, returnControl, controlChanged };
