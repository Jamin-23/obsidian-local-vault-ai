// On desktop Obsidian, Electron exposes Node's process in a Web Worker and
// Transformers.js would select onnxruntime-node instead of our bundled web build.
const g = self;

try {
  if (g.process?.release?.name === "node") {
    Object.defineProperty(g.process, "release", {
      value: { ...g.process.release, name: "obsidian-worker" },
      configurable: true,
      writable: true,
    });
  }
} catch (_) {
  // Mobile has no Node process; on desktop a frozen process means WebGPU would
  // fail cleanly below rather than load an unintended native backend.
}
