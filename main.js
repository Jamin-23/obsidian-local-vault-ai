const { Plugin, Modal, Notice, Platform } = require("obsidian");

const VERSION = "0.0.1";

function errText(error) {
  return error && error.message ? error.message : String(error);
}

function fmtBytes(value) {
  if (typeof value !== "number" || !isFinite(value)) return "unbekannt";
  return (value / 1e9).toFixed(1) + " GB";
}

async function bounded(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timeout nach " + ms + " ms")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function workerProbe() {
  return new Promise((resolve) => {
    let finished = false;
    let worker;
    let blobUrl;
    let timer;
    const done = (value) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try { worker && worker.terminate(); } catch (_) {}
      try { blobUrl && URL.revokeObjectURL(blobUrl); } catch (_) {}
      resolve(value);
    };
    try {
      const code = [
        "(async () => {",
        "  const out = { hasGpu: typeof navigator.gpu !== 'undefined' };",
        "  try {",
        "    const a = navigator.gpu ? await navigator.gpu.requestAdapter() : null;",
        "    out.adapter = !!a;",
        "    out.f16 = !!a && a.features.has('shader-f16');",
        "  } catch (e) { out.error = String(e && e.message ? e.message : e); }",
        "  postMessage(out);",
        "})();",
      ].join("\n");
      blobUrl = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
      worker = new Worker(blobUrl);
      worker.onmessage = (event) => done(event.data);
      worker.onerror = (event) => done({ error: event.message || "Worker-Fehler" });
      timer = setTimeout(() => done({ error: "Timeout nach 8000 ms" }), 8000);
    } catch (error) {
      done({ error: errText(error) });
    }
  });
}

async function collectReport(app) {
  const r = {
    plugin: VERSION,
    perspective: Platform.isIosApp ? "iOS" : Platform.isAndroidApp ? "Android" : "Desktop",
    userAgent: navigator.userAgent,
    webCrypto: !!(globalThis.crypto && globalThis.crypto.subtle),
    worker: typeof Worker !== "undefined",
    caches: typeof caches !== "undefined",
    crossOriginIsolated: !!globalThis.crossOriginIsolated,
    hardwareConcurrency: navigator.hardwareConcurrency || null,
    deviceMemory: navigator.deviceMemory || null,
  };

  try {
    if (navigator.storage && navigator.storage.estimate) {
      const estimate = await navigator.storage.estimate();
      r.storage = {
        quotaGB: Number(fmtBytes(estimate.quota).split(" ")[0]),
        usageGB: Number(fmtBytes(estimate.usage).split(" ")[0]),
        quota: estimate.quota,
        usage: estimate.usage,
      };
      r.persisted = await navigator.storage.persisted();
    }
  } catch (error) {
    r.storageError = errText(error);
  }

  // A large persistent cache matters more than the browser quota printed by estimate().
  try {
    if (navigator.storage && navigator.storage.persist) r.persistGranted = await navigator.storage.persist();
  } catch (error) {
    r.persistError = errText(error);
  }

  r.hasGPU = typeof navigator.gpu !== "undefined";
  r.canvasWebGPU = false;
  try {
    r.canvasWebGPU = !!document.createElement("canvas").getContext("webgpu");
  } catch (error) {
    r.canvasError = errText(error);
  }

  if (r.hasGPU) {
    try {
      const adapter = await bounded(navigator.gpu.requestAdapter({ powerPreference: "high-performance" }), 8000);
      r.adapter = !!adapter;
      if (adapter) {
        const info = adapter.info || {};
        r.adapterInfo = {
          vendor: info.vendor || null,
          architecture: info.architecture || null,
          device: info.device || null,
          description: info.description || null,
        };
        r.f16 = adapter.features.has("shader-f16");
        r.features = Array.from(adapter.features);
        const names = [
          "maxBufferSize",
          "maxStorageBufferBindingSize",
          "maxComputeWorkgroupStorageSize",
          "maxComputeInvocationsPerWorkgroup",
          "maxComputeWorkgroupsPerDimension",
          "maxTextureDimension2D",
        ];
        r.limits = {};
        for (const name of names) r.limits[name] = String(adapter.limits[name]);
        try {
          const device = await bounded(adapter.requestDevice(), 8000);
          r.deviceRequested = true;
          try { device.destroy(); } catch (_) {}
        } catch (error) {
          r.deviceError = errText(error);
        }
      }
    } catch (error) {
      r.gpuError = errText(error);
    }
    r.workerGPU = await workerProbe();
  }

  // SharedArrayBuffer/threads are optional; float16 is the real requirement for q4f16.
  r.sharedArrayBuffer = typeof SharedArrayBuffer !== "undefined";
  return r;
}

function reportText(r) {
  const usable = r.hasGPU && r.adapter && r.f16;
  const lines = [
    "LVA " + VERSION + " GERAETECHECK",
    "RESULT: " + (usable ? "WEBGPU UND FLOAT16 VERFUEGBAR" : "NICHT VERFUEGBAR"),
    "",
    "Perspektive: " + r.perspective,
    "WebGPU im Hauptfenster: " + (r.hasGPU ? "JA" : "NEIN"),
    "Adapter: " + (r.adapter ? "JA" : "NEIN"),
    "shader-f16: " + (r.f16 ? "JA" : "NEIN"),
    "Canvas-WebGPU-Kontext: " + (r.canvasWebGPU ? "JA" : "NEIN"),
    "Worker: " + (r.worker ? "JA" : "NEIN"),
    "Worker WebGPU: " + (r.workerGPU && r.workerGPU.hasGpu ? "JA" : "NEIN"),
    "Worker Adapter: " + (r.workerGPU && r.workerGPU.adapter ? "JA" : "NEIN"),
    "Worker f16: " + (r.workerGPU && r.workerGPU.f16 ? "JA" : "NEIN"),
    "Caches: " + (r.caches ? "JA" : "NEIN"),
    "Cross-Origin-Isolated: " + (r.crossOriginIsolated ? "JA" : "NEIN"),
    "SharedArrayBuffer: " + (r.sharedArrayBuffer ? "JA" : "NEIN"),
    "Hardware-Threads: " + (r.hardwareConcurrency ?? "?"),
    "Navigator.deviceMemory: " + (r.deviceMemory ?? "unbekannt"),
    "Speicherquote: " + (r.storage ? fmtBytes(r.storage.quota) : "unbekannt"),
    "Speichernutzung: " + (r.storage ? fmtBytes(r.storage.usage) : "unbekannt"),
    "Persistenter Speicher: " + (r.persisted === true ? "JA" : r.persisted === false ? "NEIN" : "?"),
    "Persistenz erteilt: " + (r.persistGranted === true ? "JA" : r.persistGranted === false ? "NEIN" : "?"),
    "",
  ];
  if (r.adapterInfo) {
    lines.push("Adapter-Info: " + JSON.stringify(r.adapterInfo));
  }
  if (r.limits) lines.push("Limits: " + JSON.stringify(r.limits));
  if (r.features) lines.push("Features: " + r.features.join(", "));
  if (r.workerGPU) lines.push("Worker-Details: " + JSON.stringify(r.workerGPU));
  for (const key of ["gpuError", "deviceError", "storageError", "persistError", "canvasError"]) {
    if (r[key]) lines.push(key + ": " + r[key]);
  }
  lines.push("", "User-Agent: " + r.userAgent);
  lines.push("", "Rohdaten: " + JSON.stringify(r, null, 2));
  return lines.join("\n");
}

class ReportModal extends Modal {
  constructor(app, text) {
    super(app);
    this.reportText = text;
  }

  onOpen() {
    this.modalEl.classList.add("lva-probe-modal");
    this.contentEl.empty();
    this.contentEl.createEl("h2", { text: "Local Vault AI: Gerätecheck" });
    const pre = this.contentEl.createEl("pre", { text: this.reportText });
    pre.classList.add("lva-probe-pre");
    const copy = this.contentEl.createEl("button", { text: "Bericht kopieren" });
    copy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(this.reportText);
        new Notice("Bericht in die Zwischenablage kopiert.");
      } catch (_) {
        new Notice("Kopieren war nicht möglich.");
      }
    });
  }

  onClose() {
    this.contentEl.empty();
  }
}

module.exports = class LocalVaultAI extends Plugin {
  async onload() {
    this.addCommand({
      id: "diagnose",
      name: "WebGPU und Speicher diagnostizieren",
      callback: () => void this.diagnose(),
    });
    this.addRibbonIcon("cpu", "Local Vault AI: WebGPU diagnostizieren", () => void this.diagnose());
    if (!window.localStorage.getItem("lva-probe-shown-" + VERSION)) {
      window.localStorage.setItem("lva-probe-shown-" + VERSION, "1");
      setTimeout(() => void this.diagnose(), 1200);
    }
  }

  async diagnose() {
    new Notice("Local Vault AI: WebGPU wird geprüft…", 3000);
    const report = await collectReport(this.app);
    new ReportModal(this.app, reportText(report)).open();
  }
};
