import { expect, test } from "bun:test";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { exercise, withText, visible } from "./notice-pty";

const savedId = "named-durable";
const history = "Restored fixture history";
const notice = "Buffered startup notice";
const log = "named-wire.jsonl";
const exited = "named-peer-exited";

function peer(cwd: string, expectedPath: string, durableId: string | undefined) {
  return `#!/usr/bin/env bun
import assert from "node:assert/strict";
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const sessionId = "named-route";
const log = value => appendFileSync(${JSON.stringify(log)}, JSON.stringify(value) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const { id, type, ...fields } = JSON.parse(line);
  log(type);
  if (type === "open_session") {
    assert.deepEqual(fields, ${JSON.stringify({ cwd, sessionPath: expectedPath, auto_title: false })});
  } else if (type !== "set_client_info") assert.equal(fields.sessionId, sessionId);
  const data = type === "open_session" ? { sessionId, state: ${JSON.stringify({ sessionId: durableId })} }
    : type === "get_messages" ? { messages: [{ role: "assistant", content: ${JSON.stringify(history)} }] }
    : type === "get_commands" ? { commands: [] } : {};
  const reply = { id, type: "response", command: type, success: true, sessionId, data };
  const early = { type: "extension_ui_request", method: "notify", message: ${JSON.stringify(notice)}, sessionId };
  process.stdout.write((type === "open_session" ? [reply, early] : [reply]).map(JSON.stringify).join("\\n") + "\\n");
}
log("stdin EOF");
process.on("exit", code => { if (code === 0) writeFileSync(${JSON.stringify(exited)}, ""); });
`;
}

test.each([
  ["direct", "matching", savedId],
  ["direct", "missing", undefined],
  ["direct", "different", "other-durable"],
  ["picker", "matching", savedId],
  ["picker", "different", "other-durable"],
  ["direct", "matching EOF header", savedId],
  ["direct", "matching EOF at 64 KiB", savedId],
  ["direct", "truncated EOF header", savedId],
  ["direct", "oversized header", savedId],
] as const)("#41 fresh %s open: %s", async (route, shape, durableId) => {
  const invalidFile = shape === "truncated EOF header" || shape === "oversized header";
  const matches = durableId === savedId && !invalidFile;
  let selected = false, installed = false, notified = false, enabled = false, refused = false;
  const calls = await exercise(false, (views, { event }) => {
    if (route === "picker" && !selected) {
      const picker = [...views].find(([, view]) => view.props.role === "omo.sessions" && view.props.state === "ready");
      if (picker) {
        selected = true;
        event({ ev: "activate", id: picker[0], item: picker[1].props.selected });
      }
    }
    installed ||= withText(views, history).length > 0;
    notified ||= withText(views, notice).length > 0;
    enabled ||= views.get("draft")?.props.sendable === true;
    refused ||= visible(views).some(view => view.props.tone === "error" && view.kind === "card");
    return refused || (installed && notified && enabled);
  }, "notice", async cwd => {
    const bucket = join(cwd, "sessions", "--named--");
    await mkdir(bucket, { recursive: true });
    const target = join(bucket, "named.jsonl");
    const header = JSON.stringify({ type: "session", version: 3, id: savedId, cwd, timestamp: "2026-12-03T00:00:00.000Z" });
    const bounded = header.padEnd(64 * 1024);
    const contents = shape === "matching EOF header" ? header
      : shape === "matching EOF at 64 KiB" ? bounded
      : shape === "truncated EOF header" ? header.slice(0, -1)
      : shape === "oversized header" ? bounded + "x\n"
      : header + '\n{"type":"session_info","name":"Saved fixture"}\n';
    await writeFile(target, contents);
    await writeFile(join(cwd, log), "");
    const expectedPath = route === "picker" ? await realpath(target) : target;
    return { engine: peer(cwd, expectedPath, durableId), log,
      args: route === "picker" ? ["--resume"] : ["--session", target],
      ...(!matches && !invalidFile ? { peerExitMarker: exited } : {}) };
  });

  expect({ installed, notified, enabled, refused }).toEqual({
    installed: matches, notified: matches, enabled: matches, refused: !matches,
  });
  if (invalidFile) expect(calls).toBe("");
  else if (!matches) {
    expect(calls?.trim().split("\n").map(line => JSON.parse(line))).toEqual([
      "set_client_info", "open_session", "close_session", "stdin EOF",
    ]);
  }
});
