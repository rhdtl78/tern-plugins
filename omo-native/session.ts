import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { string } from "./surface";
import type { RpcRecord } from "./rpc";
import { boundHeader } from "./history";

export type NamedSession = {
  readonly fields: { readonly sessionPath: string; readonly cwd: string };
  readonly expectedId: string;
  readonly verify: () => Promise<unknown>;
};

export function sessionActivity(type: unknown): boolean | undefined {
  switch (type) {
    case "agent_start": return true;
    case "agent_settled": case "agent_idle": return false;
    // agent_end only finishes an attempt; the engine may already be retrying.
    default: return undefined;
  }
}

export async function namedSession(args: readonly string[], cwd: string): Promise<NamedSession | undefined> {
  if (!args.length) return;
  const path = args[1];
  if (args.length !== 2 || args[0] !== "--session" || !path || !isAbsolute(path))
    throw new Error("Expected --session /absolute/session.jsonl");
  const canonical = await realpath(path);
  const { header, fileId } = await boundHeader(canonical);
  const fields = await resumeHeaderFields(path, cwd, header);
  const expectedId = string(header.id);
  if (!expectedId.trim()) throw new Error("Saved session has no durable ID");
  const checkPath = async () => {
    if (await realpath(path) !== canonical) throw new Error("Saved session path changed. Reopen the intended file");
  };
  await checkPath();
  return { fields, expectedId, verify: async () => {
    const { header: current, fileId: currentId } = await boundHeader(canonical);
    if (currentId !== fileId || current.id !== expectedId) throw new Error("Saved session changed. Reopen the intended file");
    await resumeHeaderFields(path, cwd, current);
    await checkPath();
  } };
}

export async function resumeHeaderFields(path: string, cwd: string, header: RpcRecord) {
  const saved = string(header.cwd);
  if (header.type !== "session" || !isAbsolute(saved)) throw new Error("Saved session has no absolute working directory");
  if (await realpath(saved) !== await realpath(cwd))
    throw new Error(`Session belongs to ${saved}. Reopen it from that directory`);
  return { sessionPath: path, cwd: saved };
}
