import { expect, test } from "bun:test";
import type { Terminal } from "@xterm/xterm";
import type { WebgpuAddon } from "@partty/addon-webgpu";
import { attachWebgpu, type GpuState } from "./webgpu";

function renderer() {
  let loads = 0;
  let disposals = 0;
  let loss: () => void;
  let error: () => void;
  const states: GpuState[] = [];
  const addon = {
    dispose() { disposals++; },
    onContextLoss(cb: () => void) { loss = cb; },
    onError(cb: () => void) { error = cb; },
  } as unknown as WebgpuAddon;
  const terminal = {
    element: { isConnected: true },
    loadAddon() { loads++; },
  } as unknown as Terminal;
  const attach = (create = async () => addon) => attachWebgpu(terminal, state => states.push(state), create);
  return { attach, terminal, states, loss: () => loss(), error: () => error(), counts: () => [loads, disposals] };
}

test("switching to DOM while acquiring WebGPU releases the late device without installing it", async () => {
  const r = renderer();
  const cancel = r.attach();
  cancel();
  await Promise.resolve();
  expect(r.counts()).toEqual([0, 1]);
  expect(r.states).toEqual(["loading"]);
});

test("a context loss or validation error releases WebGPU once and returns to DOM", async () => {
  for (const event of ["loss", "error"] as const) {
    const r = renderer();
    const cancel = r.attach();
    await Promise.resolve();
    expect(r.states).toEqual(["loading", "active"]);
    r[event]();
    cancel();
    expect(r.states).toEqual(["loading", "active", "unavailable"]);
    expect(r.counts()).toEqual([1, 1]);
  }
});

test("a disposed renderer cannot override the next selection", async () => {
  const r = renderer();
  const cancel = r.attach();
  await Promise.resolve();
  cancel();
  r.loss();
  expect(r.states).toEqual(["loading", "active"]);
  expect(r.counts()).toEqual([1, 1]);
});

test("adapter rejection and activation failure keep the terminal usable", async () => {
  const r = renderer();
  r.attach(async () => { throw new Error("No adapter"); });
  const broken = renderer();
  broken.terminal.loadAddon = () => { throw new Error("Activation failed"); };
  broken.attach();
  await Promise.resolve();
  await Promise.resolve();
  expect(r.states).toEqual(["loading", "unavailable"]);
  expect(broken.states).toEqual(r.states);
  expect(broken.counts()).toEqual([0, 1]);
});
