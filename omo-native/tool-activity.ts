import type { RpcRecord } from "./rpc";
import { add, node, record, type Op } from "./surface";

type Stage = "unobserved" | "idle" | "running" | "retry" | "ended" | "settled";
type Group = { readonly ids: Set<string>; collapsed: boolean };
type PromptStart = "agent" | "turn" | "user" | "witnessed" | "sealed" | { readonly compactionRequest: string };
type PromptProof = {
  readonly id: string;
  start: PromptStart;
  accepted: boolean;
};

/** A disclosure hides rows in place; neither messages nor tool bodies move. */
export class ToolActivity {
  #stage: Stage = "unobserved";
  #anchor: string | undefined;
  #tools = new Map<string, "pending" | "running" | "finished">();
  #groups = new Map<string, Group>();
  #membership = new Map<string, string>();
  #prompt: PromptProof | undefined;

  constructor(private readonly frame: (...ops: Op[]) => void) {}

  reset(stage: "idle" | "unobserved" = "unobserved") {
    if (this.#anchor) this.frame(["del", this.#anchor]);
    this.#anchor = undefined;
    this.#tools.clear();
    this.#prompt = undefined;
    this.#stage = stage;
  }

  provePrompt(id: string, binding: string) {
    if (this.#stage !== "unobserved" || !binding) return;
    const proof: PromptProof = this.#prompt = { id, start: "agent", accepted: false };
    return (reply?: RpcRecord) => {
      if (this.#prompt !== proof) return;
      const ack = record(reply?.data);
      const admission = record(ack.admission);
      if (ack.disposition !== "started" || ack.clientMessageId !== id || admission.disposition !== "started" ||
          admission.clientMessageId !== id || admission.durableSessionId !== binding) {
        this.reset(proof.start === "sealed" ? "idle" : "unobserved");
      } else if (proof.start === "sealed") {
        this.#foldFinished();
        this.reset("idle");
      } else proof.accepted = true;
    };
  }

  #observePrompt(event: RpcRecord): boolean {
    const proof = this.#prompt;
    if (!proof) return false;
    switch (event.type) {
      case "queue_update":
        if (Array.isArray(event.ordered) && event.ordered.some(row => record(row).clientMessageId === proof.id))
          this.reset(proof.start === "sealed" ? "idle" : "unobserved");
        return false;
      case "agent_start": case "turn_start": case "message_start": case "message_update": case "message_end":
      case "turn_end": case "agent_end": case "tool_execution_start": case "tool_execution_update": case "tool_execution_end":
      case "auto_retry_start": case "auto_retry_end": case "compaction_start": case "compaction_end": {
        if (proof.start === "sealed") { this.reset("idle"); return false; }
        if (proof.start === "agent" && event.type === "compaction_start" && event.reason === "pre_prompt" &&
            typeof event.requestId === "string" && event.requestId) {
          proof.start = { compactionRequest: event.requestId };
          return true;
        }
        if (typeof proof.start === "object" && event.type === "compaction_end" && event.reason === "pre_prompt" &&
            event.requestId === proof.start.compactionRequest && event.accepted === true && event.aborted === false &&
            event.willRetry === false) {
          proof.start = "agent";
          return true;
        }
        if (proof.start === "agent" && event.type === "agent_start") { proof.start = "turn"; return true; }
        if (proof.start === "turn" && event.type === "turn_start" && event.clientMessageId === proof.id) {
          proof.start = "user";
          return true;
        }
        const message = record(event.message);
        if (proof.start === "user" && event.type === "message_start" && message.role === "user" &&
            event.clientMessageId === proof.id && message.clientMessageId === proof.id) {
          proof.start = "witnessed";
          this.#stage = "running";
          return true;
        }
        if (proof.start !== "witnessed" || event.type === "agent_start" ||
            event.type === "auto_retry_start" || event.type === "auto_retry_end" ||
            event.type === "compaction_start" || event.type === "compaction_end" ||
            (event.type === "agent_end" && event.willRetry !== false) ||
            (this.#stage !== "running" && (event.type === "turn_start" || event.type === "turn_end"))) this.reset();
        return false;
      }
      default: return false;
    }
  }

  observe(event: RpcRecord, live: boolean) {
    if (!live && this.#prompt) this.reset();
    if (live && this.#observePrompt(event)) return;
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
        if (live && this.#stage === "settled" && this.#prompt?.start !== "sealed") {
          if (this.#prompt && !this.#prompt.accepted) {
            // This chunk may have contained both the ACK and the entire run.
            this.#prompt.start = "sealed";
            this.#stage = "idle";
            break;
          }
          this.#foldFinished();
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

  #foldFinished() {
    const anchor = this.#anchor;
    if (!anchor) return;
    const ids = new Set([...this.#tools].filter(([, state]) => state === "finished").map(([id]) => id));
    if (!ids.size) return;
    const group = { ids, collapsed: true };
    this.#groups.set(anchor, group);
    for (const id of ids) this.#membership.set(id, anchor);
    this.#anchor = undefined;
    this.#show(anchor, group, true);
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
    if (!group) return;
    this.#show(id, group, !group.collapsed);
    if (!group.collapsed) return group.ids;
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
