import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { exercise, withText } from "./notice-pty";
import { record, string } from "./surface";

const bare = "/workflow", extra = "/workflow-extra", path = "/workflow/file";
const unavailable = "Workflow is unavailable in this pane.";
const acknowledged = "Fixture received submission";
const log = "workflow-submit-wire.jsonl";

const peer = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const sessionId = "workflow-submit-fixture";
const send = value => console.log(JSON.stringify({ sessionId, ...value }));
for await (const line of createInterface({ input: process.stdin })) {
  const { id, type, message } = JSON.parse(line);
  const submission = ["prompt", "steer", "follow_up"].includes(type);
  if (submission) appendFileSync(${JSON.stringify(log)}, JSON.stringify({ type, message }) + "\\n");
  const data = type === "open_session" ? { sessionId, state: { isStreaming: false } }
    : type === "get_messages" ? { messages: [] }
    : type === "get_commands" ? { commands: [{ name: "workflow-extra", source: "extension", syntax: "slash" }] }
    : submission ? { disposition: "handled" } : {};
  send({ id, type: "response", command: type, success: true, data });
  if (submission) send({ type: "extension_ui_request", method: "notify", message: ${JSON.stringify(acknowledged)} });
}
`;

test.each([
  ["Enter", "default", "local"],
  ["editor Send", "default", "local"],
  ["Enter", "explicit", "selection"],
  ["editor Send", "explicit", "selection"],
  ["footer Send", "explicit", "local"],
  ["editor Send", "older than the supplied text", "prompt"],
  ["Enter", "older than the draft revision", "local"],
] as const)("#38 %s with %s highlight takes the %s route", async (route, highlight, expected) => {
  const upper = bare.toUpperCase();
  let phase: "ready" | "menu" | "arrow" | "edited" | "undo" | "submitted" | "done" = "ready";
  let row = "", hasExtra = false;
  let result: { route: string; text: unknown; cursor: unknown; menu: boolean } | undefined;
  const wire = await exercise(false, (views, { event, key }, ops) => {
    for (const op of ops) {
      if (!Array.isArray(op)) continue;
      if (op[0] === "del" && op[1] === "slash-menu") { row = ""; hasExtra = false; }
      // The fixture map doesn't recursively drop children, so read only the current menu frame.
      const menu = record(op[4]);
      if (op[0] !== "add" || menu.id !== "slash-menu" || !Array.isArray(menu.c)) continue;
      const rows = menu.c.map(child => record(record(child).p));
      row = string(rows.find(props => props.variant === "primary")?.text);
      hasExtra = rows.some(props => props.text === extra);
    }
    const draft = views.get("draft")?.props;
    const edit = (from: string, to: string) =>
      event({ ev: "edit", id: "draft", len: from.length, from: 0, to: from.length, text: to, cursor: to.length });
    const submit = () => {
      phase = "submitted";
      if (route === "Enter") key("\r");
      else if (route === "editor Send")
        event({ ev: "send", id: "draft", text: highlight === "older than the supplied text" ? path : bare });
      else event({ ev: "action", id: "send", act: "submit" });
    };

    if (phase === "ready" && draft?.sendable === true) {
      phase = "menu"; edit("", bare);
    } else if (phase === "menu" && draft?.text === bare && row === bare && hasExtra) {
      if (highlight === "default") submit();
      else { phase = "arrow"; key("\x1b[B"); }
    } else if (phase === "arrow" && row === extra) {
      if (highlight === "older than the draft revision") { phase = "edited"; edit(bare, upper); }
      else submit();
    } else if (phase === "edited" && draft?.text === upper) {
      phase = "undo"; event({ ev: "undo", id: "draft" });
    } else if (phase === "undo" && draft?.text === bare) {
      submit();
    } else if (phase === "submitted" && draft?.sendable === true) {
      const observed = withText(views, unavailable).length ? "local"
        : withText(views, acknowledged).length ? "prompt"
        : draft.text === `${extra} ` ? "selection" : undefined;
      if (observed) {
        result = { route: observed, text: draft.text, cursor: draft.cursor, menu: views.has("slash-menu") };
        phase = "done"; return true;
      }
    }
    return false;
  }, "notice", async cwd => {
    await writeFile(join(cwd, log), "");
    return { args: [], engine: peer, log };
  });

  const text = expected === "selection" ? `${extra} ` : bare;
  expect(result).toEqual({ route: expected, text, cursor: text.length, menu: expected === "local" });
  expect(wire).toBe(expected === "prompt" ? JSON.stringify({ type: "prompt", message: path }) + "\n" : "");
});
