import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { exercise, withText } from "./notice-pty";
import { record } from "./surface";

const bare = "/workflow", caret = 4, queued = "keep queued", ordinary = "/workflow/file";
const unavailable = "Workflow is unavailable in this pane.";
const started = "Fixture turn started";
const acknowledged = "Fixture ordinary prompt received";
const log = "workflow-guards-wire.jsonl";
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=";
const b64 = (text: string) => Buffer.from(text).toString("base64");
const osc = (body: string) => `\x1b]5522;type=read:${body}\x1b\\`;
const offer = (mime: string) => osc("status=OK:pw=fixture") +
  osc(`status=DATA:pw=fixture:mime=${b64(".")};${b64(mime)}`) + osc("status=DONE:pw=fixture");

const peer = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const sessionId = "workflow-guards";
const send = value => console.log(JSON.stringify({ sessionId, ...value }));
let streaming = false;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, type, message, expectedTurnId, intent, awaitIdle, clearQueue, images } = JSON.parse(line);
  if (["prompt", "steer", "follow_up", "get_state", "abort"].includes(type))
    appendFileSync(${JSON.stringify(log)}, JSON.stringify({ type, message, expectedTurnId, intent, awaitIdle, clearQueue, images }) + "\\n");
  const data = type === "open_session" ? { sessionId, state: { isStreaming: false } }
    : type === "get_messages" ? { messages: [] }
    : type === "get_commands" ? { commands: [] }
    : type === "get_state" ? { isStreaming: streaming, currentTurnId: "fixture-turn" }
    : type === "abort" ? { idle: true }
    : type === "prompt" ? { disposition: message === "Start fixture turn" ? "started" : "handled" } : {};
  send({ id, type: "response", command: type, success: true, data });
  if (type === "prompt" && message === "Start fixture turn") {
    streaming = true;
    send({ type: "agent_start" });
    send({ type: "extension_ui_request", method: "notify", message: ${JSON.stringify(started)} });
  } else if (type === "follow_up") {
    send({ type: "queue_update", ordered: [{ queuedId: "fixture-row", mode: "followUp", text: message }] });
  } else if (type === "abort") {
    streaming = false;
    send({ type: "agent_idle" });
  } else if (type === "prompt") {
    send({ type: "extension_ui_request", method: "notify", message: ${JSON.stringify(acknowledged)} });
  }
}
`;

test.each([
  ["busy", "Wait until the composer is idle and use Enter or Send for /workflow."],
  ["pending paste", "Wait for the paste to finish."],
  ["attachment", "Remove attachments before using /workflow."],
] as const)("#38 %s blocks Workflow without consuming composer state", async (state, blocked) => {
  type Phase = "ready" | "running" | "queue" | "draft" | "clipboard" | "card" | "blocked" | "released" | "retried" | "prompt" | "done";
  let phase: Phase = "ready";
  const observedPhase = (): Phase => phase;
  let readId = "", attachment = "";
  const wire = await exercise(false, (views, { event, key, clipboardReadId }) => {
    const draft = views.get("draft")?.props;
    const rows = [...views].filter(([, view]) => view.parent === "pending-messages")
      .map(([id, view]) => [id, view.props.text]);
    const activity = views.get("session-activity")?.props.hidden;
    const stop = views.get("stop")?.props.hidden;
    const attachments = views.get("attachments")?.props.hidden;
    const send = (text: string) => event({ ev: "send", id: "draft", text });
    const stage = () => {
      phase = "draft";
      event({ ev: "edit", id: "draft", len: 0, from: 0, to: 0, text: bare, cursor: caret });
    };
    const enter = () => { phase = "blocked"; key("\r"); };
    const preserved = (busy: boolean) => {
      expect(draft).toMatchObject({ text: bare, cursor: caret, sendable: !busy });
      expect([activity, stop]).toEqual([!busy, !busy]);
      expect(rows).toEqual(state === "busy" ? [["pending.fixture-row", `Queue: ${queued}`]] : []);
      expect(views.get("pending-messages")?.props.hidden).toBe(state !== "busy");
    };

    if (phase === "ready" && draft?.sendable === true) {
      if (state === "busy") { phase = "running"; send("Start fixture turn"); }
      else stage();
    } else if (phase === "running" && withText(views, started).length && activity === false && stop === false) {
      phase = "queue"; key(queued + "\x1b[13;5u");
    } else if (phase === "queue" && rows.length && draft?.text === "") {
      stage();
    } else if (phase === "draft" && draft?.text === bare && draft.cursor === caret) {
      if (state === "busy") enter();
      else { phase = "clipboard"; key(offer(state === "attachment" ? "image/png" : "text/plain")); }
    } else if (phase === "clipboard" && clipboardReadId) {
      readId = clipboardReadId;
      if (state === "pending paste") enter();
      else {
        phase = "card";
        key(osc(`status=DATA:id=${readId}:mime=${b64("image/png")};${png}`) + osc(`status=DONE:id=${readId}`));
      }
    } else if (phase === "card" && attachments === false) {
      const card = [...views].find(([, view]) => view.parent === "attachments" && view.props.role === "omp.attachment");
      if (card) {
        attachment = card[0];
        expect(views.get(`${attachment}.preview`)?.kind).toBe("image");
        expect(views.get("attachment-error")?.props.hidden).toBe(true);
        enter();
      }
    } else if (phase === "blocked" && (withText(views, blocked).length || withText(views, unavailable).length)) {
      expect(withText(views, blocked).map(view => view.kind)).toEqual(["toast"]);
      preserved(state === "busy");
      expect(attachments).toBe(state !== "attachment");
      phase = "released";
      if (state === "busy") event({ ev: "action", id: "stop", act: "stop" });
      else if (state === "attachment") {
        expect(record(views.get(`${attachment}.remove`)?.props.actions).click).toBe("remove-attachment");
        event({ ev: "action", id: `${attachment}.remove`, act: "remove-attachment" });
      } else {
        // Finish the negotiated read with no new text; input order puts this before Enter.
        phase = "retried"; key(osc(`status=DONE:id=${readId}`) + "\r");
      }
    } else if (phase === "released" && draft?.sendable === true && attachments === true) {
      phase = "retried"; key("\r");
    } else if (phase === "retried" && withText(views, unavailable).length) {
      preserved(false);
      expect(attachments).toBe(true);
      phase = "prompt"; send(ordinary);
    } else if (phase === "prompt" && withText(views, acknowledged).length && draft?.sendable === true) {
      preserved(false);
      phase = "done"; return true;
    }
    return false;
  }, state === "attachment" ? "images" : "notice", async cwd => {
    await writeFile(join(cwd, log), "");
    return { args: [], engine: peer, log };
  });

  expect(wire?.trim().split("\n").map(line => JSON.parse(line))).toEqual([
    ...(state === "busy" ? [
      { type: "prompt", message: "Start fixture turn" },
      { type: "get_state" },
      { type: "follow_up", message: queued, expectedTurnId: "fixture-turn" },
      { type: "abort", intent: "stop", awaitIdle: true },
    ] : []),
    { type: "prompt", message: ordinary },
  ]);
  expect(observedPhase()).toBe("done");
});
