export type PromptScenario = {
  readonly resume: boolean;
  readonly order: "ack first" | "same write" | "ack last" | "wrong ack" | "displaced" | "takeover" | "legacy" | "retry queue" |
    "mixed" | "replaced" | "tree gap" | "preflight compacted" | "preflight aborted" | "preflight superseded";
};
export const promptStaged = "Fixture prompt still visible";
export const promptDone = "Fixture prompt complete";
export const treeGap = "Tree history read pending";
export const treePrompt = "  Text supplied by the surface\nnot the local draft  ";
export const promptSavedId = "original-binding";

export function promptEngine(scenario: PromptScenario) {
  return `#!/usr/bin/env bun
import { existsSync, watchFile, unwatchFile } from "node:fs";
import { createInterface } from "node:readline";
const scenario = ${JSON.stringify(scenario)};
const sessionId = "fixture-route";
let durable = ${JSON.stringify(promptSavedId)};
let historyReply;
let navigating = false;
const send = (...frames) => process.stdout.write(frames.map(frame => JSON.stringify({ sessionId, ...frame }) + "\\n").join(""));
const notice = message => ({ type: "extension_ui_request", method: "notify", message });
const event = (type, fields = {}) => ({ type, ...fields });
const user = (id, content) => [event("message_start", { ...id, message: { role: "user", ...id, content } }),
  event("message_end", { ...id, message: { role: "user", ...id, content } })];
const call = target => ({ role: "assistant", content: [{ type: "toolCall", name: "bash", id: target, arguments: { command: target } }] });
const output = target => ({ role: "toolResult", toolName: "bash", toolCallId: target, content: target + " result" });
const tool = (target, fields = {}) => [event("message_end", { ...fields, message: call(target) }),
  event("tool_execution_start", { ...fields, toolCallId: target, toolName: "bash", args: { command: target } }),
  event("tool_execution_end", { ...fields, toolCallId: target, toolName: "bash", result: output(target) })];
const start = (id, first = id) => [event("agent_start"), event("turn_start", id), ...user(first, "initiating input")];
const settle = [event("agent_end", { willRetry: false }), event("agent_settled"), event("agent_idle")];
async function release() {
  const file = "acknowledged";
  const { promise, resolve, reject } = Promise.withResolvers();
  const check = () => { if (existsSync(file)) resolve(); };
  watchFile(file, { interval: 10 }, check);
  const timer = setTimeout(() => reject(new Error("Missing fixture checkpoint")), 2500);
  try { check(); await promise; }
  finally { clearTimeout(timer); unwatchFile(file, check); }
}
for await (const line of createInterface({ input: process.stdin })) {
  const q = JSON.parse(line);
  const response = data => ({ type: "response", id: q.id, command: q.type, success: true, data });
  const reply = data => send(response(data));
  const state = { sessionId: durable, isStreaming: false };
  switch (q.type) {
    case "open_session":
      if (!!q.sessionPath !== scenario.resume) process.exit(10);
      reply({ sessionId, state }); break;
    case "get_state": reply(state); break;
    case "get_messages":
      if (navigating) {
        historyReply = response({ messages: [call("selected branch tool"), output("selected branch tool")] });
        send(event("agent_start"), ...settle, notice(${JSON.stringify(treeGap)}));
        break;
      }
      reply({ messages: scenario.resume ? [call("saved tool"), output("saved tool")] : [] }); break;
    case "get_tree":
      reply({ leafId: "current-leaf", tree: [
        { entry: { id: "selected-leaf", type: "message", message: { role: "assistant", content: "Selected branch" } }, children: [] },
        { entry: { id: "current-leaf", type: "message", message: { role: "assistant", content: "Current branch" } }, children: [] },
      ] }); break;
    case "navigate_tree":
      if (q.entryId !== "selected-leaf" || q.expectedLeafId !== "current-leaf") process.exit(12);
      navigating = true;
      reply({ outcome: "navigated", leafId: "selected-leaf" }); break;
    case "new_session":
      durable = "new-binding";
      send(event("session_replaced", { durableSessionId: durable }), response({ cancelled: false })); break;
    case "prompt": {
      const order = scenario.order;
      if (typeof q.clientMessageId !== "string") process.exit(11);
      const id = { clientMessageId: q.clientMessageId };
      const foreign = { clientMessageId: "foreign" };
      const ack = response({ disposition: "started", ...id, admission: {
        ...(order === "wrong ack" ? foreign : id), disposition: "started", durableSessionId: durable, turnId: "unrelated-counter" } });
      const report = event("message_end", { message: { role: "assistant", content: "final answer" } });
      const proof = order === "legacy" || order === "retry queue" ? {} : id;
      const prefix = start(proof);
      const live = order === "mixed" ? [...user(foreign, "second input"),
        ...tool("live tool", { ...foreign, clientMessages: [id, foreign] })] : tool("live tool", proof);
      const tail = [report, ...settle];
      if (order === "tree gap") {
        if (!historyReply) process.exit(13);
        send(ack, ...start(id), ...tool("pre-install tool", id), ...settle);
        send(event("extension_ui_request", { method: "notify", message: JSON.stringify(q.message) }));
        await release();
        send(historyReply);
        break;
      }
      if (q.message !== "fixture prompt") process.exit(14);
      if (order.startsWith("preflight ")) {
        const compaction = { requestId: "preflight-request", reason: "pre_prompt" };
        const applied = { ...compaction, result: { summary: "Compacted history", firstKeptEntryId: "kept", tokensBefore: 9000 },
          accepted: true, aborted: false, willRetry: false };
        send(event("compaction_start", compaction),
          event("compaction_end", order === "preflight aborted" ? { ...compaction, aborted: true, willRetry: false }
            : order === "preflight superseded" ? { ...applied, requestId: "another-request" } : applied),
          ack, ...prefix, ...live, ...tail);
      } else if (order === "ack first") {
        send(ack, ...prefix, ...live, notice(${JSON.stringify(promptStaged)}));
        await release();
        send(...tail);
      } else if (order === "ack last" || order === "replaced") {
        send(...prefix, ...live, ...tail, ...(order === "replaced" ? [event("session_replaced", { durableSessionId: "other-binding" })] : []),
          notice(${JSON.stringify(promptStaged)}));
        await release();
        send(ack);
      } else if (order === "displaced") {
        send(ack, ...start(foreign),
          event("queue_update", { ordered: [{ ...id, queuedId: "queued", mode: "steer", text: q.message }] }),
          ...tool("foreign tool", foreign), event("turn_end"), event("turn_start", id), ...user(id, q.message), ...live, ...tail);
      } else if (order === "takeover" || order === "retry queue") {
        send(ack, ...prefix, ...live, event("agent_end", { willRetry: true }), event("auto_retry_start"),
          event("agent_start"), event("turn_start", proof), ...tool("retry tool", proof),
          event("turn_end"), event("turn_start"), ...user({}, "queued input"),
          ...tool("queued tool"), ...tail);
      } else send(ack, ...prefix, ...live, ...tail);
      send(notice(${JSON.stringify(promptDone)})); break;
    }
    default: reply({});
  }
}
`;
}
