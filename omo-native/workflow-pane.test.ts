import { expect, test } from "bun:test";
import { Editor } from "./editor";
import type { Op } from "./surface";
import { workflowStartup } from "./workflow-pane";

function setup() {
  const frames: Op[] = [];
  const send = (...ops: Op[]) => { frames.push(...ops); };
  const draft = new Editor();
  draft.reset("/workflow");
  const startup = workflowStartup(child => {
    child(["focus", "workflow"]);
    draft.reset("");
  }, () => { frames.push(["del", "workflow"]); });
  return { startup, draft, frames, send };
}

test.each(["ready", "exit"] as const)("#38 commits focus and consumes the draft once with %s first", first => {
  const { startup, draft, frames, send } = setup();
  if (first === "ready") startup.ready(send);
  else startup.splitExited(0);
  expect(frames).toEqual([]);
  expect(draft.text).toBe("/workflow");

  if (first === "ready") startup.splitExited(0);
  else startup.ready(send);
  expect(draft.text).toBe("");
  draft.reset("new draft");
  startup.ready(send);
  startup.splitExited(0);
  expect(frames).toEqual([["focus", "workflow"]]);
  expect(draft.text).toBe("new draft");
});

test.each(["failure", "cancel"] as const)("#38 %s after ready prevents focus and draft consumption", outcome => {
  const { startup, draft, frames, send } = setup();
  startup.ready(send);
  if (outcome === "failure") startup.splitExited(1);
  else startup.cancel();
  startup.splitExited(0);
  startup.ready(send);

  expect(frames).toEqual(outcome === "failure" ? [["del", "workflow"]] : []);
  expect(draft.text).toBe("/workflow");
});
