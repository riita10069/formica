import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { bridge, type ExecLike } from "../src/exec-bridge-core.ts";

const io = () => ({ stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
const target = { namespace: "formica-sandbox", pod: "p", container: "sandbox", command: ["/usr/local/bin/sandboxd"] };

describe("exec bridge", () => {
  it("exits with the daemon's status", async () => {
    let report: ((s: { status: string }) => void) | undefined;
    const exec: ExecLike = { exec: (...args) => ((report = args[8] as never), Promise.resolve(new EventEmitter())) };
    const codes: number[] = [];
    await bridge(exec, target, io(), (c) => codes.push(c));
    report!({ status: "Success" });
    expect(codes).toEqual([0]);
  });

  it("ends the tool call with an error when the socket drops without a status, as when the pod vanishes, and says so", async () => {
    const socket = new EventEmitter();
    const exec: ExecLike = { exec: () => Promise.resolve(socket) };
    const codes: number[] = [];
    const streams = io();
    let said = "";
    streams.stderr.on("data", (chunk: Buffer) => (said += chunk.toString()));
    await bridge(exec, target, streams, (c) => codes.push(c));
    socket.emit("close");
    socket.emit("error", new Error("gone"));
    expect(codes).toEqual([1]);
    expect(said).toContain("closed before the daemon finished");
  });

  it("says why when the daemon's exec ends with a failure status", async () => {
    let report: ((s: { status: string; message?: string }) => void) | undefined;
    const exec: ExecLike = { exec: (...args) => ((report = args[8] as never), Promise.resolve(new EventEmitter())) };
    const codes: number[] = [];
    const streams = io();
    let said = "";
    streams.stderr.on("data", (chunk: Buffer) => (said += chunk.toString()));
    await bridge(exec, target, streams, (c) => codes.push(c));
    report!({ status: "Failure", message: "command terminated with non-zero exit code: error executing command [sandboxd]" });
    expect(codes).toEqual([1]);
    expect(said).toContain("command terminated with non-zero exit code");
  });

  it("ends with an error when exec itself fails, and says why on stderr so a refused exec shows in the logs", async () => {
    const codes: number[] = [];
    const streams = io();
    let said = "";
    streams.stderr.on("data", (chunk: Buffer) => (said += chunk.toString()));
    await bridge({ exec: () => Promise.reject(new Error("Unexpected server response: 403")) }, target, streams, (c) => codes.push(c));
    expect(codes).toEqual([1]);
    expect(said).toBe("exec into formica-sandbox/p failed: Unexpected server response: 403\n");
  });
});
