import type { RpcRecord } from "./rpc";
import { add, node, type Op } from "./surface";

type Stage = "unobserved" | "idle" | "running" | "retry" | "ended" | "settled";
type Group = { readonly ids: Set<string>; collapsed: boolean };

/** A disclosure hides rows in place; neither messages nor tool bodies move. */
export class ToolActivity {
  #stage: Stage = "unobserved";
  #anchor: string | undefined;
  #tools = new Map<string, "pending" | "running" | "finished">();
  #groups = new Map<string, Group>();
  #membership = new Map<string, string>();

  constructor(private readonly frame: (...ops: Op[]) => void) {}

  reset(stage: "idle" | "unobserved" = "unobserved") {
    if (this.#anchor) this.frame(["del", this.#anchor]);
    this.#anchor = undefined;
    this.#tools.clear();
    this.#stage = stage;
  }

  observe(event: RpcRecord, live: boolean) {
    switch (event.type) {
      case "agent_start":
        if (!live) this.reset();
        else if (this.#stage === "idle" || this.#stage === "retry") this.#stage = "running";
        else this.reset();
        break;
      case "agent_end":
        if (!live || this.#stage !== "running" || event.aborted === true) this.reset();
        else if (event.willRetry === true) this.#stage = "retry";
        else if (event.willRetry === false && event.failure === undefined) this.#stage = "ended";
        else this.reset();
        break;
      // Normal settle precedes extension work; only the following uninterrupted idle can commit.
      case "agent_settled":
        if (live && this.#stage === "ended" && event.reason === undefined) this.#stage = "settled";
        else this.reset();
        break;
      case "agent_idle": {
        const anchor = this.#anchor;
        if (live && this.#stage === "settled" && anchor) {
          const ids = new Set([...this.#tools].filter(([, state]) => state === "finished").map(([id]) => id));
          if (ids.size) {
            const group = { ids, collapsed: true };
            this.#groups.set(anchor, group);
            for (const id of ids) this.#membership.set(id, anchor);
            this.#anchor = undefined;
            this.#show(anchor, group, true);
          }
        }
        this.reset(live ? "idle" : "unobserved");
        break;
      }
      case "session_replaced": case "session_closed":
        this.reset();
        break;
      case "message_start": case "message_end": case "message_update":
      case "tool_execution_start": case "tool_execution_update": case "tool_execution_end":
        if (!live || this.#stage === "ended" || this.#stage === "settled") this.reset();
        break;
    }
  }

  created(id: string, kind: "message_end" | "tool_execution_start") {
    if (this.#stage !== "running") return;
    this.#tools.set(id, kind === "tool_execution_start" ? "running" : "pending");
    if (!this.#anchor) {
      this.#anchor = `activity-${id}`;
      this.frame(add("main", node(this.#anchor, "button", {
        hidden: true, variant: "quiet", actions: { click: "toggle-tool-activity" },
      })));
    }
  }

  started(id: string) {
    const anchor = this.#membership.get(id);
    const group = anchor ? this.#groups.get(anchor) : undefined;
    // If a call ID is reused, its old card cannot remain hidden under a prior disclosure.
    if (anchor && group) {
      this.#membership.delete(id);
      group.ids.delete(id);
      this.frame(["set", id, { hidden: false }]);
      if (group.ids.size) this.frame(["set", anchor, this.#label(group)]);
      else { this.#groups.delete(anchor); this.frame(["del", anchor]); }
    }
    if (this.#stage === "running" && this.#tools.get(id) === "pending") this.#tools.set(id, "running");
    else this.#tools.delete(id);
  }

  finished(id: string) {
    if (this.#stage === "running" && this.#tools.get(id) === "running") this.#tools.set(id, "finished");
  }

  toggle(id: string) {
    const group = this.#groups.get(id);
    if (group) this.#show(id, group, !group.collapsed);
  }

  hidden(id: string) {
    const anchor = this.#membership.get(id);
    return anchor !== undefined && this.#groups.get(anchor)?.collapsed === true;
  }

  get expanded() { return [...this.#groups.values()].some(group => !group.collapsed); }

  flip(collapsed: boolean) {
    for (const [id, group] of this.#groups) {
      if (group.collapsed !== collapsed) this.#show(id, group, collapsed);
    }
  }

  #label(group: Group) {
    const label = `${group.collapsed ? "Show" : "Hide"} turn activity (${group.ids.size})`;
    return { text: `${group.collapsed ? "▸" : "▾"} ${label}`, aria: label };
  }

  #show(anchor: string, group: Group, collapsed: boolean) {
    group.collapsed = collapsed;
    this.frame(["set", anchor, { hidden: false, ...this.#label(group) }],
      ...[...group.ids].map(id => ["set", id, { hidden: collapsed }]));
  }
}
