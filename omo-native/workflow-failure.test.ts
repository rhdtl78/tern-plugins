import { expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import * as net from "node:net";
import { PassThrough } from "node:stream";
import { launchWorkflowPane } from "./workflow-pane";

test.each(["split rejected", "deadline", "disconnect before ready", "abort", "close"] as const)("#38 launch lifetime: %s", async outcome => {
  const server = new net.Server();
  let socketPath = "";
  let captureDeadline = false;
  const create = spyOn(net, "createServer").mockImplementation(connect => {
    if (typeof connect !== "function") throw new Error("Expected the companion connection callback");
    captureDeadline = outcome === "deadline";
    return server.on("connection", connect);
  });
  const listen = spyOn(server, "listen").mockImplementation((path, listening) => {
    if (typeof path !== "string" || typeof listening !== "function") throw new Error("Expected a socket path and callback");
    captureDeadline = false;
    socketPath = path;
    listening();
    return server;
  });
  const close = spyOn(server, "close").mockImplementation(closed => {
    closed?.();
    return server;
  });
  const split = Promise.withResolvers<number>();
  const spawned = Promise.withResolvers<void>();
  const controller = new AbortController();
  const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
    spawned.resolve();
    return { exited: split.promise, kill: () => split.resolve(17) } as ReturnType<typeof Bun.spawn>;
  });
  const realTimer = globalThis.setTimeout;
  let expire: (() => void) | undefined;
  const timer = outcome === "deadline" ? spyOn(globalThis, "setTimeout").mockImplementation(new Proxy(realTimer, {
    apply(target, receiver: unknown, args: unknown[]): unknown {
      // The launcher arms its deadline between creating and listening on the server.
      const [callback, , ...callbackArgs] = args;
      if (captureDeadline && typeof callback === "function") {
        captureDeadline = false;
        expire = () => { Reflect.apply(callback, undefined, callbackArgs); };
      }
      return Reflect.apply(target, receiver, args);
    },
  })) : undefined;
  try {
    let commits = 0;
    const result = launchWorkflowPane("fake-tern", "1", "token", controller.signal, () => {}, () => { commits++; })
      .then(() => ({ error: null }), (error: unknown) => ({ error }));
    await spawned.promise;
    if (!socketPath) throw new Error("Fake boundary was not armed");
    const path = dirname(socketPath);
    if (outcome === "split rejected") split.resolve(17);
    if (outcome === "deadline") {
      if (!expire) throw new Error("Startup deadline was not armed");
      split.resolve(0);
      await split.promise;
      expire();
    }
    if (outcome === "abort") controller.abort();
    if (outcome === "close" || outcome === "disconnect before ready") {
      const socket = new PassThrough();
      // A real socket is full-duplex; don't loop its outgoing authentication reply back into input.
      socket.write = () => true;
      server.emit("connection", socket);
      socket.push(outcome === "close" ? "token\nready\n" : "token\n");
      split.resolve(0);
      await split.promise;
      socket.destroy();
    }
    const { error } = await result;
    expect(existsSync(path)).toBe(false);
    expect(commits).toBe(outcome === "close" ? 1 : 0);
    if (outcome === "split rejected") expect(String(error)).toMatch(/split.*17/i);
    else if (outcome === "deadline") expect(String(error)).toMatch(/timed out/i);
    else if (outcome === "disconnect before ready") expect(String(error)).toMatch(/disconnected before startup/i);
    else expect(error).toBeNull();
  } finally {
    controller.abort();
    timer?.mockRestore();
    spawn.mockRestore();
    close.mockRestore();
    listen.mockRestore();
    create.mockRestore();
  }
});
