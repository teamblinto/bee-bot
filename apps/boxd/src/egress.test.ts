import { PassThrough } from "node:stream";

import { describe, expect, it } from "vite-plus/test";

import { createPodmanEgress } from "./egress.ts";
import type { Podman } from "./podman.ts";

describe("createPodmanEgress", () => {
  it("relabels its mounts and logs podman's error when the proxy won't start", async () => {
    const spawned: string[][] = [];
    const podman: Podman = {
      run: async () => ({ code: 0, stdout: "", stderr: "" }),
      host: async () => ({ code: 1, stdout: "", stderr: "" }),
      spawn: (args) => {
        spawned.push(args);
        const stderr = new PassThrough();
        stderr.end("ERROR (catatonit:2): failed to exec pid1: Permission denied\n");
        return {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr,
          kill: () => {},
          // Like a real process, it exits once its output is read.
          exited: new Promise<number>((resolve) => stderr.on("end", () => resolve(1))),
        };
      },
    };
    const logged: string[] = [];
    let exits = 0;
    const egress = createPodmanEgress({
      podman,
      prefix: "beebot",
      owner: "owner",
      labels: {},
      image: "box:test",
      nodeDir: "/home/core/beebot/boxd/node",
      userns: null,
      script: "/home/core/beebot/boxd/egress.mjs",
      relayDir: "/home/core/beebot/boxd/relay/proxy",
      log: (line) => logged.push(line),
      onExit: () => exits++,
    });

    await expect(egress.start()).rejects.toThrow("egress proxy exited (1)");
    const args = spawned[0] ?? [];
    const mounts = args.filter((_, index) => args[index - 1] === "-v");
    expect(mounts).toHaveLength(3);
    expect(mounts.every((mount) => mount.endsWith(":ro,z"))).toBe(true);
    expect(logged).toContain("egress: ERROR (catatonit:2): failed to exec pid1: Permission denied");
    expect(exits).toBe(1);
  });
});
