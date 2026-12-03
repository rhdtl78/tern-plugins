import { expect, test } from "bun:test";
import { exercise, visible, withText, type Views } from "./notice-pty";
import { promptDone, promptStaged, treeGap, treePrompt, type PromptScenario } from "./prompt-fold-fixture";
import { record } from "./surface";

function activity(views: Views) {
  return {
    tools: visible(views).filter(view => view.kind === "tool").map(view => view.props.target),
    groups: visible(views).filter(view => record(view.props.actions).click === "toggle-tool-activity").length,
  };
}

test.each([
  ["resume", "ack first", ["saved tool"], 1],
  ["new", "same write", [], 1],
  ["resume", "ack last", ["saved tool"], 1],
  ["resume", "mixed", ["saved tool"], 1],
  ["resume", "wrong ack", ["saved tool", "live tool"], 0],
  ["resume", "displaced", ["saved tool", "foreign tool", "live tool"], 0],
  ["resume", "takeover", ["saved tool", "live tool", "retry tool", "queued tool"], 0],
  ["resume", "legacy", ["saved tool", "live tool"], 0],
  ["resume", "replaced", ["saved tool", "live tool"], 0],
  ["fresh", "retry queue", [], 1],
  ["resume", "preflight compacted", ["saved tool"], 1],
  ["resume", "preflight aborted", ["saved tool", "live tool"], 0],
  ["resume", "preflight superseded", ["saved tool", "live tool"], 0],
] as const)("#15 prompt identity after %s (%s)", async (binding, order: PromptScenario["order"], tools, groups) => {
  let phase: "open" | "new" | "prompt" | "result" | "expanded" = "open";
  let staged: ReturnType<typeof activity> | undefined;
  let result: ReturnType<typeof activity> | undefined;
  let expanded: { target: unknown; collapsed: unknown; body: unknown } | undefined;
  let finalReplies = 0;
  const disclose = binding === "new";
  await exercise(false, (views, { event, release }) => {
    const send = (text: string) => event({ ev: "send", id: "draft", text });
    if ((phase === "open" || phase === "new") && views.get("draft")?.props.sendable === true) {
      if (phase === "open" && binding === "new") { phase = "new"; send("/new"); }
      else { phase = "prompt"; send("fixture prompt"); }
    } else if (phase === "prompt" && !staged && withText(views, promptStaged).length) {
      staged = activity(views);
      release("acknowledged");
    } else if (phase === "prompt" && withText(views, promptDone).length && views.get("draft")?.props.sendable === true) {
      phase = "result";
      result = activity(views);
      finalReplies = withText(views, "final answer").length;
      const button = [...views].find(([, view]) => view.props.hidden !== true &&
        record(view.props.actions).click === "toggle-tool-activity");
      if (!disclose || !button) return true;
      event({ ev: "action", id: button[0], act: record(button[1].props.actions).click });
    } else if (phase === "result") {
      const row = [...views].find(([, view]) => view.kind === "tool" && view.props.target === "live tool");
      if (row && row[1].props.hidden !== true && row[1].props.collapsed === false) {
        phase = "expanded";
        expanded = { target: row[1].props.target, collapsed: row[1].props.collapsed,
          body: [...views.values()].find(view => view.parent === row[0] && view.kind === "code")?.props.text };
        return true;
      }
    }
    return false;
  }, { resume: binding === "resume", order });
  if (order === "ack first" || order === "ack last" || order === "replaced")
    expect(staged).toEqual({ tools: ["saved tool", "live tool"], groups: 0 });
  expect(result).toEqual({ tools: [...tools], groups });
  expect(finalReplies).toBe(1);
  if (disclose) expect(expanded).toEqual({ target: "live tool", collapsed: false, body: "live tool result" });
});

test("#15 /tree readback forwards exact surface text without folding pre-install tools", async () => {
  let phase: "open" | "picker" | "gap" | "sent" | "installing" | "done" = "open";
  let draft: unknown;
  let received: unknown;
  let interim: ReturnType<typeof activity> | undefined;
  let installed: ReturnType<typeof activity> | undefined;
  await exercise(false, (views, { event, release }) => {
    const send = (text: string) => event({ ev: "send", id: "draft", text });
    const composer = views.get("draft")?.props;
    if (phase === "open" && composer?.sendable === true) {
      phase = "picker";
      send("/tree");
    } else if (phase === "picker") {
      const picker = [...views].find(([, row]) => row.kind === "picker" && row.props.role === "omo.tree" && row.props.state === "ready");
      const items = picker?.[1].props.items;
      const selected = Array.isArray(items) && items.map(record).find(row => row.label === "Selected branch");
      if (picker && selected) {
        phase = "gap";
        event({ ev: "activate", id: picker[0], item: selected.id });
      }
    } else if (phase === "gap" && withText(views, treeGap).length && composer?.sendable === true) {
      draft = composer.text;
      phase = "sent";
      send(treePrompt);
    } else if (phase === "sent") {
      received = [...views.values()].find(row => row.kind === "toast" && row.props.text !== treeGap)?.props.text;
      if (received !== undefined) {
        interim = activity(views);
        phase = "installing";
        release("acknowledged");
      }
    } else if (phase === "installing" && activity(views).tools.includes("selected branch tool")) {
      installed = activity(views);
      phase = "done";
      return true;
    }
    return false;
  }, { resume: true, order: "tree gap" });
  expect(draft).toBe("");
  expect(received).toBe(JSON.stringify(treePrompt));
  expect(interim).toEqual({ tools: ["saved tool", "pre-install tool"], groups: 0 });
  expect(installed).toEqual({ tools: ["selected branch tool"], groups: 0 });
});
