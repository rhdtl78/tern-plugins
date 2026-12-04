import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { exercise, hasDetail } from "./notice-pty";

const requests = ["typed-first", "typed-second"] as const;
const log = "typed-answer-wire.jsonl";

function peer() {
  return `#!/usr/bin/env bun
import { appendFileSync, existsSync, watch } from "node:fs";
import { createInterface } from "node:readline";
const sessionId = "typed-fixture";
const requests = ${JSON.stringify(requests)};
const send = value => console.log(JSON.stringify({ sessionId, ...value }));
const opened = new Set();
function openQuestions() {
  for (const id of requests) {
    if (!opened.has(id) && existsSync(id)) {
      opened.add(id);
      send({ id, type: "extension_ui_request", method: "question",
        questions: [{ id: "reply", question: id }] });
    }
  }
}
const watcher = watch(".", openQuestions);
try {
  openQuestions();
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, type, uiRequestId, answers, ...fields } = JSON.parse(line);
    if (type === "extension_ui_response" || ["prompt", "steer", "follow_up"].includes(type))
      appendFileSync(${JSON.stringify(log)}, JSON.stringify({ type, uiRequestId, answers, message: fields.message }) + "\\n");
    const data = type === "open_session" ? { sessionId, state: { isStreaming: false } }
      : type === "get_messages" ? { messages: [] }
      : type === "get_commands" ? { commands: [] } : {};
    send({ id, type: "response", command: type, success: true, data });
  }
} finally { watcher.close(); }
`;
}

test("#38 typed answers own Enter and the current answer button without submitting the composer", async () => {
  const composer = "keep this unsent", caret = 4, literal = "/workflow", early = "must not answer yet";
  let stage = 0, firstButton = "", secondButton = "", cwd = "";
  const restored: { text: unknown; cursor: unknown }[] = [];
  let workflowDispatch = false;
  const wire = await exercise(false, (views, { event, key }, ops) => {
    workflowDispatch ||= hasDetail(views, "Workflow is unavailable in this pane.") ||
      ops.some(op => Array.isArray(op) && op[0] === "set" && op[1] === "workflow-open-intent" && !!op[2]?.text);
    const draft = views.get("draft")?.props;
    const button = [...views].find(([, view]) =>
      view.parent === "footer" && view.kind === "button" && view.props.aria === "Send answer")?.[0];
    const edit = (from: string, to: string, cursor = to.length) =>
      event({ ev: "edit", id: "draft", len: from.length, from: 0, to: from.length, text: to, cursor });
    const answer = (id: string) => event({ ev: "action", id, act: "answer-typed" });
    const open = (id: string) => writeFileSync(join(cwd, id), "", { flag: "wx" });
    switch (stage) {
      case 0:
        if (draft?.sendable === true) { stage++; edit("", composer, caret); }
        break;
      case 1:
        if (draft?.text === composer && draft.cursor === caret) { stage++; open(requests[0]); }
        break;
      case 2:
        if (button && draft?.text === "" && draft.sendable === false) {
          firstButton = button; stage++; edit("", literal);
        }
        break;
      case 3:
        if (draft?.text === literal) { stage++; key("\r"); }
        break;
      case 4:
        if (!button && draft?.sendable === true) {
          restored.push({ text: draft.text, cursor: draft.cursor });
          stage++; open(requests[1]);
        }
        break;
      case 5:
        if (button && draft?.text === "" && draft.sendable === false) {
          expect(button).not.toBe(firstButton);
          secondButton = button; stage++; edit("", early);
        }
        break;
      case 6:
        if (draft?.text === early) {
          stage++;
          answer(firstButton);
          event({ ev: "send", id: "draft", text: literal });
          event({ ev: "action", id: "send", act: "submit" });
          // An applied edit is the PTY barrier after all three negative inputs.
          edit(early, literal);
        }
        break;
      case 7:
        if (!button && draft?.sendable === true) return true;
        if (button === secondButton && draft?.text === literal && draft.sendable === false) {
          stage++; answer(secondButton);
        }
        break;
      case 8:
        if (!button && draft?.sendable === true) {
          restored.push({ text: draft.text, cursor: draft.cursor });
          stage++; return true;
        }
        break;
    }
    return false;
  }, "notice", async fixtureDir => {
    cwd = fixtureDir;
    writeFileSync(join(cwd, log), "");
    return { args: [], engine: peer(), log };
  });

  expect(wire?.trim().split("\n").map(line => JSON.parse(line))).toEqual(requests.map(uiRequestId => ({
    type: "extension_ui_response", uiRequestId, answers: { reply: { selected: [], text: literal } },
  })));
  expect(stage).toBe(9);
  expect(restored).toEqual([{ text: composer, cursor: caret }, { text: composer, cursor: caret }]);
  expect(workflowDispatch).toBe(false);
});
