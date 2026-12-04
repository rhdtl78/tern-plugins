import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, watch } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { record, surface } from "./surface";

const command = "/workflow";
const entry = join(import.meta.dir, "main.ts");

const fakeTern = `#!/bin/sh
[ "$1" = split ] && [ "$4" = -- ] || exit 2
printf 'split\\n' >> splits
shift 4
printf '%s\\n' "$@" > "companion.$$"
/bin/mv "companion.$$" companion
`;

const fakeEngine = `#!/usr/bin/env bun
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const sessionId = "workflow-open-fixture";
for await (const line of createInterface({ input: process.stdin })) {
  const { id, type, name } = JSON.parse(line);
  appendFileSync("calls", type + "\\n");
  const data = type === "open_session" ? { sessionId, state: { isStreaming: false, sessionId } }
    : type === "get_messages" ? { messages: [] }
    : type === "get_commands" ? { commands: [] }
    : type === "extension_request" && name === "omo.dag.list" ? { ok: true, value: { runs: [] } } : {};
  console.log(JSON.stringify({ id, type: "response", command: type, data, success: true, sessionId }));
}
writeFileSync("engine-eof", "");
`;

class FixtureTimeout extends Error {
  constructor(checkpoint: string) { super(`Timed out waiting for ${checkpoint}`); }
}

function checkpoint(events: EventEmitter, name: string, ready: () => boolean) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      events.off("change", check);
      reject(new FixtureTimeout(name));
    }, 2000);
    function check() {
      if (!ready()) return;
      clearTimeout(timer);
      events.off("change", check);
      resolve();
    }
    events.on("change", check);
    check();
  });
}

function pane(cwd: string, args: readonly string[], role: "owner" | "companion") {
  const frames = new EventEmitter();
  const nodes = new Map<string, ReturnType<typeof record>>();
  const decoder = new TextDecoder();
  let buffer = "", focused: unknown;
  let hello = false, closed = false;
  function add(value: unknown) {
    const n = record(value);
    if (typeof n.id === "string") nodes.set(n.id, record(n.p));
    if (Array.isArray(n.c)) n.c.forEach(add);
  }
  const child = Bun.spawn(args, {
    cwd, timeout: 6500,
    env: {
      HOME: cwd, TMPDIR: join(cwd, "s"), PATH: `${cwd}:${dirname(process.execPath)}`,
      // No real Tern daemon/config, nor a companion pane ID for native sizing.
      TERN_PANE: role === "owner" ? "41" : "", OMO_CODING_AGENT_DIR: cwd,
    },
    terminal: { data: (_terminal, bytes) => {
      buffer += decoder.decode(bytes, { stream: true });
      for (let end = buffer.indexOf("\x1b\\"); end >= 0; end = buffer.indexOf("\x1b\\")) {
        const packet = /\x1b_tsp;([qfx]);(\{.*\})$/s.exec(buffer.slice(0, end));
        buffer = buffer.slice(end + 2);
        if (!packet) continue;
        const body = record(JSON.parse(packet[2]));
        if (packet[1] === "q") hello = true;
        if (packet[1] === "x") closed = true;
        if (Array.isArray(body.ops)) for (const op of body.ops) {
          if (!Array.isArray(op)) continue;
          if (op[0] === "add") add(op[4]);
          if (op[0] === "set" && typeof op[1] === "string")
            nodes.set(op[1], { ...nodes.get(op[1]), ...record(op[2]) });
          if (op[0] === "focus") focused = op[1];
        }
        frames.emit("change");
      }
    } },
  });
  const key = (value: string) => child.terminal?.write(value);
  const packet = (verb: string, value: object) => key(`\x1b_tsp;${verb};${JSON.stringify(value)}\x1b\\`);
  const event = (value: object) => packet("e", { sf: surface, ...value });
  const stop = () => role === "owner" ? key("\x04") : event({ ev: "gone" });
  const wait = (name: string, ready: () => boolean) => checkpoint(frames, `${role}: ${name}`, ready);
  return {
    nodes, key, wait, event, stop, exited: child.exited,
    get focused() { return focused; },
    get closed() { return closed; },
    hello: () => wait("hello query", () => hello),
    negotiate: (kinds?: readonly string[]) => packet("r", { r: "hello", v: 1, credits: 200, kinds }),
    edit: (from: string, to: string) => event({
      ev: "edit", id: "draft", len: from.length, from: 0, to: from.length, text: to, cursor: to.length,
    }),
    async [Symbol.asyncDispose]() {
      if (child.exitCode === null) stop();
      try { await child.exited; }
      finally { child.terminal?.close(); }
    },
  };
}

test.each([
  ["clears the submitted revision", command, ""],
  ["keeps a newer edit", "new unsent draft", "new unsent draft"],
] as const)("#38 successful composer /workflow %s", async (_name, pendingText, expected) => {
  const cwd = await mkdtemp(join(tmpdir(), "wf-"));
  const sockets = join(cwd, "s");
  try {
    await mkdir(sockets);
    await writeFile(join(cwd, "tern"), fakeTern, { mode: 0o700 });
    await writeFile(join(cwd, "omo"), fakeEngine, { mode: 0o700 });
    const split = join(cwd, "companion");
    const changes = new EventEmitter();
    const watcher = watch(cwd, () => changes.emit("change"));
    try {
      await using owner = pane(cwd, [process.execPath, entry], "owner");
      const draft = () => owner.nodes.get("draft");
      const toggle = () => owner.nodes.get("workflow-toggle")?.text;
      await owner.hello();
      owner.negotiate(["col", "row", "text", "button", "checklist", "card", "editor", "select"]);
      await owner.wait("composer admission", () => draft()?.sendable === true && toggle() === "Workflow");
      const typed = owner.wait("typed command", () => draft()?.text === command && draft()?.cursor === command.length);
      owner.edit("", command);
      await typed;

      const launched = checkpoint(changes, "fake Tern split", () => existsSync(split));
      owner.key("\r");
      await launched;
      const [runtime, script, flag, socket, token, chat, window, tern] = (await readFile(split, "utf8")).trimEnd().split("\n");
      if (runtime !== process.execPath || script !== entry || flag !== "--workflow-pane" ||
          !socket || !token || !chat || !window || tern !== join(cwd, "tern"))
        throw new TypeError("Expected an owned Workflow companion command");
      expect(dirname(dirname(socket))).toBe(sockets);
      expect(existsSync(socket)).toBe(true);
      await using companion = pane(cwd, [runtime, script, flag, socket, token, chat, window, tern], "companion");
      await companion.hello();

      // Withhold the companion's hello reply (and therefore auth/ready) until
      // the owner echoes a cursor move that does not change the draft revision.
      const cursorMoved = owner.wait("cursor moved before readiness", () => draft()?.cursor === command.length - 1);
      owner.key("\x1b[D");
      await cursorMoved;
      expect(draft()?.text).toBe(command);
      expect(toggle()).toBe("Workflow");
      if (pendingText !== command) {
        const edited = owner.wait("newer draft rendered", () => draft()?.text === pendingText);
        owner.edit(command, pendingText);
        await edited;
      }

      const opened = owner.wait("split accepted and companion ready", () => toggle() === "Hide Workflow");
      const focused = companion.wait("owner focused Workflow", () => companion.focused === "workflow");
      companion.negotiate();
      await Promise.all([opened, focused]);
      const afterOpen = draft()?.text;

      // Drain the startup DAG reply through to the companion's renderer
      // before asking the fake host to close it.
      await companion.wait("initial DAG painted", () => companion.nodes.get("workflow-status")?.text === "No workflow runs.");
      const closed = owner.wait("owner reset after companion gone", () => toggle() === "Workflow");
      companion.stop();
      expect(await companion.exited).toBe(0);
      await closed;
      expect(companion.closed).toBe(true);
      expect(await readdir(sockets)).toEqual([]);

      const afterClose = draft()?.text;
      expect(typeof afterClose).toBe("string");
      if (typeof afterClose !== "string") throw new TypeError("Missing owner draft after companion closed");
      const next = `${afterClose}!`;
      const editable = owner.wait("same owner can edit after close", () => draft()?.text === next);
      owner.edit(afterClose, next);
      await editable;
      owner.stop();
      expect(await owner.exited).toBe(0);
      expect(existsSync(join(cwd, "engine-eof"))).toBe(true);
      expect(await readFile(join(cwd, "splits"), "utf8")).toBe("split\n");
      const calls = (await readFile(join(cwd, "calls"), "utf8")).trimEnd().split("\n");
      expect(calls.filter(type => type === "open_session")).toEqual(["open_session"]);
      expect(calls.filter(type => /^(prompt|steer|follow_up)$|queue/.test(type))).toEqual([]);
      expect(afterOpen).toBe(expected);
      expect(afterClose).toBe(expected);
    } finally {
      watcher.close();
    }
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
});
