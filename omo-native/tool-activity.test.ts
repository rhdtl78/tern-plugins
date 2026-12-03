import { expect, test } from "bun:test";
import type { RpcRecord } from "./rpc";
import { record, type Op } from "./surface";
import { Transcript } from "./transcript";

const idle = { type: "agent_idle" };
const start = { type: "agent_start" };
const end = { type: "agent_end", willRetry: false };
const settled = { type: "agent_settled" };
const closed = { type: "agent_settled", reason: "session_closed" };
const message = (role: string, content: string, stopReason?: string) =>
  ({ type: "message_end", message: { role, content, stopReason } });
const invoke = (toolCallId: string) => [
  { type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", id: toolCallId, name: "mcp" }] } },
  { type: "tool_execution_start", toolCallId, toolName: "mcp", args: { query: toolCallId } },
  { type: "tool_execution_end", toolCallId, toolName: "mcp", result: { content: toolCallId } },
] as const;

function surface() {
  const rows = new Map<string, { readonly kind: unknown; readonly props: RpcRecord; readonly children: readonly unknown[] }>();
  const transcript = new Transcript((...ops: Op[]) => {
    for (const [verb, id, target, , payload] of ops) {
      if (typeof id !== "string") continue;
      if (verb === "add" && target === "main") {
        const { k, p, c } = record(payload);
        rows.set(id, { kind: k, props: record(p), children: Array.isArray(c) ? c : [] });
      } else if (verb === "set") {
        const row = rows.get(id);
        if (row) rows.set(id, { ...row, props: { ...row.props, ...record(target) } });
      } else if (verb === "del") rows.delete(id);
    }
  });
  const live = (...events: RpcRecord[]) => events.forEach(e => transcript.event(e));
  const shown = (kind: string) => [...rows].filter(([, row]) => row.kind === kind && row.props.hidden !== true);
  return { transcript, live, shown, rows };
}

test("quiet live settlement hides only tool cards, not user, length, or queued replies", () => {
  const { live, shown } = surface();
  live(idle, start, message("user", "first"), ...invoke("first-tool"), ...invoke("second-tool"),
    message("assistant", "length reply", "length"), message("user", "queued"),
    message("assistant", "queued reply", "stop"), end, settled);

  expect(shown("tool").map(([id]) => id)).toEqual(["t2", "t3"]);
  live(idle);

  expect(shown("tool").map(([id]) => id)).toEqual([]);
  expect(shown("button")).toHaveLength(1);
  expect(shown("message").map(([, row]) => row.children.map(child => record(record(child).p).text))).toEqual([
    ["first"], ["length reply"], ["queued"], ["queued reply"],
  ]);
});

test.each([
  ["unarmed idle", [end, idle], 1],
  ["synthetic close", [end, closed, idle], 1],
  ["synthetic close after settlement", [end, settled, closed, idle], 1],
  ["superseding start", [end, settled, start, ...invoke("recovery"), end, settled, idle], 2],
  ["unproven second start", [start, ...invoke("other"), end, settled, idle], 2],
  ["aborted attempt", [{ type: "agent_end", aborted: true }, settled, idle], 1],
  ["late execution", [end, settled, ...invoke("late"), idle], 2],
] as const)("%s leaves the observed activity inspectable without a disclosure", (_name, tail, count) => {
  const { live, shown, rows } = surface();
  live(idle, start, ...invoke("original"), ...tail);
  expect(shown("tool")).toHaveLength(count);
  expect([...rows.values()].filter(row => row.kind === "button")).toEqual([]);
});

test("a message starting after settlement keeps t1 visible and removes the disclosure", () => {
  const { live, shown, rows } = surface();
  const [, toolStart, toolEnd] = invoke("original");
  live(idle, start, toolStart, toolEnd, end, settled);

  live({ type: "message_start", message: { role: "assistant", content: [] } }, idle);

  expect(shown("tool").map(([id]) => id)).toEqual(["t1"]);
  expect([...rows.values()].filter(row => row.kind === "button")).toEqual([]);
});

test("a witnessed retry keeps tools visible until uninterrupted settlement and idle", () => {
  const { live, shown } = surface();
  live(idle, start, ...invoke("before"),
    { type: "agent_end", willRetry: true, failure: { category: "rate_limit" } }, start, ...invoke("after"));
  expect(shown("tool")).toHaveLength(2);

  live(end, settled, idle);
  expect(shown("tool")).toEqual([]);
  expect(shown("button")).toHaveLength(1);
});

test("buffered lifecycle does not establish a live boundary or enroll an existing card", () => {
  const { transcript, live, shown, rows } = surface();
  for (const event of [idle, start, ...invoke("buffered"), end, settled, idle]) transcript.event(event, false);
  live(start, ...invoke("unwitnessed"), end, settled, idle);
  live(start, ...invoke("buffered"), ...invoke("owned"), end, settled, idle);

  expect(shown("tool").map(([id]) => id)).toEqual(["t1", "t2"]);
  expect([...rows.values()].filter(row => row.kind === "button")).toHaveLength(1);
});

test("interrupting a rebuild removes the transient disclosure and leaves tools visible", () => {
  const { transcript, live, shown, rows } = surface();
  live(idle, start, ...invoke("old"), end, settled);
  transcript.interruptActivity();
  live(idle);
  expect(shown("tool").map(([id]) => id)).toEqual(["t1"]);
  expect([...rows.values()].filter(row => row.kind === "button")).toEqual([]);

  transcript.retire();
  live(idle, start, ...invoke("retired"), end, settled, idle);
  expect(shown("tool").map(([id]) => id)).toEqual(["t1"]);
});

test("later settlement preserves an earlier open disclosure and global fold stays reversible", () => {
  const { transcript, live, shown } = surface();
  transcript.message({ role: "toolResult", toolCallId: "adjacent", toolName: "mcp", content: "restored" });
  live(idle, start, ...invoke("earlier"), ...invoke("also earlier"), end, settled, idle);
  const first = shown("button")[0]?.[0] ?? "";
  transcript.toggleActivity(first);
  live(start, ...invoke("later"), end, settled, idle);

  expect(shown("tool").map(([id]) => id)).toEqual(["t1", "t2", "t3"]);
  expect(shown("button").map(([id]) => id)).toEqual([first, "activity-t4"]);
  transcript.flipTools();
  expect(shown("tool").map(([id, row]) => [id, row.props.collapsed])).toEqual([["t1", true]]);
  transcript.flipTools();
  expect(shown("tool").map(([id, row]) => [id, row.props.collapsed])).toEqual([
    ["t1", false], ["t2", false], ["t3", false], ["t4", false],
  ]);
});

test("reusing a previously folded call reveals its old card without enrolling it again", () => {
  const { live, shown, rows } = surface();
  live(idle, start, ...invoke("reuse"), end, settled, idle);
  expect(shown("tool")).toHaveLength(0);

  live(start, ...invoke("reuse"), ...invoke("new"), end, settled, idle);
  expect(shown("tool").map(([id]) => id)).toEqual(["t1"]);
  expect([...rows.values()].filter(row => row.kind === "button")).toHaveLength(1);
});

test("a reused history call and an execution result without a live start stay visible", () => {
  const { transcript, live, shown } = surface();
  transcript.message({ role: "toolResult", toolCallId: "history", toolName: "mcp", content: "restored" });
  live(idle, start, ...invoke("history"), ...invoke("new"), invoke("orphan")[2], end, settled, idle);

  expect(shown("tool").map(([id]) => id)).toEqual(["t1", "t3"]);
  expect(shown("button")).toHaveLength(1);
});
