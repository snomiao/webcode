import type { WebgpuAddon } from "@partty/addon-webgpu";
import type { Terminal } from "@xterm/xterm";

export type GpuState = "loading" | "active" | "unavailable";

async function createAddon() {
  if (!navigator.gpu) throw new Error("WebGPU unavailable");
  const { WebgpuAddon } = await import("@partty/addon-webgpu");
  return WebgpuAddon.create();
}

/** Keep xterm's DOM renderer until the device is ready. Cancellation also
 * covers a renderer switch or unmount during import or adapter acquisition. */
export function attachWebgpu(
  term: Terminal,
  update: (state: GpuState) => void,
  create = createAddon,
): () => void {
  let disposed = false;
  let addon: WebgpuAddon | undefined;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    addon?.dispose();
  };
  const unavailable = () => {
    if (disposed) return;
    dispose();
    update("unavailable");
  };

  update("loading");
  void create().then(gpu => {
    if (disposed) return gpu.dispose();
    addon = gpu;
    if (!term.element?.isConnected) return unavailable();
    gpu.onContextLoss(unavailable);
    gpu.onError(unavailable);
    term.loadAddon(gpu);
    if (!disposed) update("active");
  }).catch(unavailable);
  return dispose;
}
