import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { test } from "node:test";

const cli = resolve("dist/cli.js");
const running = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(check, timeoutMs = 8_000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function makeFakeCodex(dir, { stallOn = "", stubborn = false } = {}) {
  const script = join(dir, "fake-codex.mjs");
  const pidFile = join(dir, "pids.json");
  writeFileSync(script, `#!${process.execPath}
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const stubborn = ${JSON.stringify(stubborn)};
const stallOn = ${JSON.stringify(stallOn)};
if (stubborn) {
  process.on("SIGTERM", () => {});
}
const grandchild = spawn(process.execPath, ["-e", stubborn
  ? "process.on('SIGTERM', () => {}); setInterval(() => {}, 60000);"
  : "process.stdin.resume(); process.stdin.on('end', () => process.exit(0)); setInterval(() => {}, 60000);"
], { stdio: [stubborn ? "ignore" : "inherit", "ignore", "ignore"] });

writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ child: process.pid, grandchild: grandchild.pid }));

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (stallOn && msg.method === stallOn) return;
  if (msg.method === "initialize") send({ id: msg.id, result: {} });
  else if (msg.method === "config/read") send({ id: msg.id, result: { config: { mcp_servers: {} } } });
  else if (msg.method === "thread/start") send({ id: msg.id, result: { thread: { id: "thread-1" } } });
  else if (msg.method === "app/installed") send({ id: msg.id, result: { apps: [] } });
  else if (msg.method === "mcpServerStatus/list") send({ id: msg.id, result: { data: [], nextCursor: null } });
  else send({ id: msg.id, result: {} });
});
if (stubborn) {
  setInterval(() => {}, 60000);
} else {
  rl.on("close", () => {
    grandchild.kill("SIGTERM");
    process.exit(0);
  });
}
`);
  chmodSync(script, 0o755);
  return { script, pidFile };
}

function spawnCli(command, extraEnv = {}) {
  const child = spawn(process.execPath, [cli, "--mode", "compact"], {
    env: {
      ...process.env,
      CODEX_CONNECTORS_CODEX: command,
      CODEX_CONNECTORS_WEB_SEARCH: "disabled",
      CODEX_CONNECTORS_COMPUTER: "disabled",
      CODEX_CONNECTORS_WRITES: "deny",
      ...extraEnv,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stderr.resume();
  const responses = new Map();
  let buf = "";
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && responses.has(msg.id)) {
        responses.get(msg.id)(msg);
        responses.delete(msg.id);
      }
    }
  });
  let nextId = 0;
  const rpc = (method, params) => {
    const id = ++nextId;
    return new Promise((resolve) => {
      responses.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  };
  const notify = (method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  };
  return { child, rpc, notify };
}

function cleanupPids(pids) {
  for (const pid of pids) {
    if (pid && running(pid)) {
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
  }
}

test("stdio exits and terminates child app-server tree on stdin EOF without signals", { timeout: 15_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "codex-stdio-eof-"));
  const { script, pidFile } = makeFakeCodex(dir);
  const { child, rpc, notify } = spawnCli(script);
  let pids = {};
  t.after(() => {
    cleanupPids([child.pid, pids.child, pids.grandchild]);
    rmSync(dir, { recursive: true, force: true });
  });

  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  notify("notifications/initialized", {});
  const res = await rpc("tools/call", { name: "codex_connectors", arguments: {} });
  assert.ok(!res.result.isError);
  pids = JSON.parse(readFileSync(pidFile, "utf8"));
  assert.ok(running(child.pid) && running(pids.child) && running(pids.grandchild));

  const exited = once(child, "exit");
  child.stdin.end();
  const [code, signal] = await exited;
  assert.equal(code, 0);
  assert.equal(signal, null);
  await until(() => !running(pids.child) && !running(pids.grandchild), 5_000, "child tree exit");
});

test("stdio aborts in-flight discovery and cleans up child immediately on stdin EOF", { timeout: 15_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "codex-stdio-inflight-"));
  const { script, pidFile } = makeFakeCodex(dir, { stallOn: "thread/start" });
  const { child, rpc, notify } = spawnCli(script);
  let pids = {};
  t.after(() => {
    cleanupPids([child.pid, pids.child, pids.grandchild]);
    rmSync(dir, { recursive: true, force: true });
  });

  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  notify("notifications/initialized", {});
  void rpc("tools/call", { name: "codex_connectors", arguments: {} });
  await until(() => existsSync(pidFile), 5_000, "in-flight app-server start");
  pids = JSON.parse(readFileSync(pidFile, "utf8"));
  assert.ok(running(pids.child) && running(pids.grandchild));

  const startedAt = Date.now();
  const exited = once(child, "exit");
  child.stdin.end();
  const [code] = await exited;
  assert.equal(code, 0);
  assert.ok(Date.now() - startedAt < 5_000, "shutdown should not wait for 90s discovery timeout");
  await until(() => !running(pids.child) && !running(pids.grandchild), 5_000, "in-flight child tree exit");
});

test("stdio escalates to process-group SIGKILL for stubborn child and grandchild on stdin EOF", { skip: process.platform === "win32", timeout: 15_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "codex-stdio-stubborn-"));
  const { script, pidFile } = makeFakeCodex(dir, { stubborn: true });
  const { child, rpc, notify } = spawnCli(script);
  let pids = {};
  t.after(() => {
    cleanupPids([child.pid, pids.child, pids.grandchild]);
    rmSync(dir, { recursive: true, force: true });
  });

  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  notify("notifications/initialized", {});
  const res = await rpc("tools/call", { name: "codex_connectors", arguments: {} });
  assert.ok(!res.result.isError);
  pids = JSON.parse(readFileSync(pidFile, "utf8"));
  assert.ok(running(pids.child) && running(pids.grandchild));

  const exited = once(child, "exit");
  child.stdin.end();
  const [code] = await exited;
  assert.equal(code, 0);
  await until(() => !running(pids.child) && !running(pids.grandchild), 5_000, "stubborn child tree SIGKILL");
});

test("stdio shuts down cleanly on SIGHUP", { skip: process.platform === "win32", timeout: 15_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "codex-stdio-sighup-"));
  const { script, pidFile } = makeFakeCodex(dir);
  const { child, rpc, notify } = spawnCli(script);
  let pids = {};
  t.after(() => {
    cleanupPids([child.pid, pids.child, pids.grandchild]);
    rmSync(dir, { recursive: true, force: true });
  });

  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  notify("notifications/initialized", {});
  await rpc("tools/call", { name: "codex_connectors", arguments: {} });
  pids = JSON.parse(readFileSync(pidFile, "utf8"));
  assert.ok(running(pids.child) && running(pids.grandchild));

  const exited = once(child, "exit");
  child.kill("SIGHUP");
  const [code, signal] = await exited;
  assert.equal(code, 0);
  assert.equal(signal, null);
  await until(() => !running(pids.child) && !running(pids.grandchild), 5_000, "SIGHUP child tree exit");
});

test("HTTP transport stays up when stdin is ignored (/dev/null)", { timeout: 15_000 }, async (t) => {
  const token = randomBytes(32).toString("hex");
  const child = spawn(process.execPath, [cli, "--transport", "http", "--port", "0", "--mode", "compact"], {
    env: {
      ...process.env,
      CODEX_CONNECTORS_HTTP_TOKEN: token,
      CODEX_CONNECTORS_WEB_SEARCH: "disabled",
      CODEX_CONNECTORS_COMPUTER: "disabled",
      CODEX_CONNECTORS_WRITES: "deny",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await once(child, "exit");
    }
  });
  const url = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("HTTP startup timed out")), 10_000);
    child.once("exit", () => { clearTimeout(timeout); reject(new Error("HTTP exited unexpectedly")); });
    child.stderr.on("data", (data) => {
      const match = /http:\/\/127\.0\.0\.1:\d+\/mcp/.exec(String(data));
      if (match) { clearTimeout(timeout); resolve(new URL(match[0])); }
    });
  });
  assert.equal((await fetch(url)).status, 401);
  assert.equal(child.exitCode, null);
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const [code] = await exited;
  assert.equal(code, 0);
});
