import "./forceWebEnv.mjs";
import {
  AutoModelForCausalLM,
  PreTrainedTokenizer,
  TextStreamer,
  env,
} from "@huggingface/transformers";
import { env as onnxEnv } from "onnxruntime-web/webgpu";
import { gunzipSync } from "fflate";
import wasmGzip from "../.build/ort-wasm-simd-threaded.jsep.wasm.gz";
import factorySource from "../.build/ort-wasm-simd-threaded.jsep.mjs.txt";
import wasmJspiGzip from "../.build/ort-wasm-simd-threaded.jspi.wasm.gz";
import factoryJspiSource from "../.build/ort-wasm-simd-threaded.jspi.mjs.txt";
import { MODEL, MODEL_EXTERNAL_DATA, MODEL_URL_PREFIX, modelFileUrl } from "./model.mjs";

const scope = self;
let tokenizer = null;
let model = null;
let loading = null;
let externalDataHandle = null;
let allowModelDownload = false;
let progressAt = 0;
let progressTotal = 0;
let webgpuLimitsSummary = "";
let webgpuRuntimeSummary = "";
let wasmMemorySummary = "";
let externalDataSummary = "";
let answerSummary = "";
let gpuTrace = [];
let gpuTraceActive = false;
let gpuTraceInstalled = "";
let gpuSmallBindings = [];
let gpuDestroyCount = 0;
let gpuDestroyTail = [];
const gpuDestroySizeCounts = Object.create(null);
const GPU_PROTECTED_BUFFER_SIZES = new Set([303872]);
let gpuProtectedBuffers = [];
let gpuDestroyProtected = 0;
const gpuBufferSizeCounts = Object.create(null);
const gpuBindGroupTrace = new WeakMap();
let debugStage = "Start";

function errorMessage(error) {
  return error && error.message ? error.message : String(error);
}

function post(message) {
  scope.postMessage(message);
}

function pushGpuTrace(line) {
  if (!gpuTraceActive) return;
  gpuTrace.push(String(line).slice(0, 700));
  if (gpuTrace.length > 120) gpuTrace.splice(0, gpuTrace.length - 120);
}

function installGpuTracing() {
  if (gpuTraceInstalled) return;
  if (typeof globalThis.GPUDevice === "undefined") {
    gpuTraceInstalled = "GPUDevice global fehlt";
    return;
  }
  try {
    const wrap = (ctorName, methodName, after) => {
      const proto = globalThis[ctorName] && globalThis[ctorName].prototype;
      if (!proto || typeof proto[methodName] !== "function") return false;
      const original = proto[methodName];
      proto[methodName] = function (...args) {
        let result;
        try {
          result = original.apply(this, args);
        } catch (error) {
          pushGpuTrace(`${ctorName}.${methodName} THROW ${errorMessage(error)}`);
          throw error;
        }
        try {
          after(this, args, result);
        } catch (_) {}
        return result;
      };
      return true;
    };

    wrap("GPUDevice", "createBuffer", (_self, args, result) => {
      const descriptor = args[0] || {};
      const size = Number(descriptor.size);
      if (result && GPU_PROTECTED_BUFFER_SIZES.has(size)) gpuProtectedBuffers.push(result);
      gpuBufferSizeCounts[size] = (gpuBufferSizeCounts[size] || 0) + 1;
      pushGpuTrace(
        `createBuffer size=${descriptor.size} usage=${descriptor.usage} ` +
          `gpuBufferSize=${result && result.size}`,
      );
    });
    wrap("GPUDevice", "createBindGroup", (_self, args, result) => {
      const descriptor = args[0] || {};
      const label = String(descriptor.label || "?");
      let hasSmallBinding = false;
      const entries = (descriptor.entries || []).map((entry) => {
        const resource = entry.resource || entry;
        const buffer = resource.buffer || entry.buffer;
        const bufferSize = buffer && typeof buffer.size === "number" ? buffer.size : "?";
        const boundSize = resource.size;
        const offset = resource.offset === undefined ? 0 : resource.offset;
        if (Number(boundSize) < 8 || Number(bufferSize) < 8) hasSmallBinding = true;
        return `${entry.binding}:len=${bufferSize},size=${boundSize},off=${offset}`;
      });
      const info = `BG "${label}" [${entries.join(" | ")}]`;
      if (result) gpuBindGroupTrace.set(result, label);
      if (hasSmallBinding) {
        gpuSmallBindings.push(info);
        if (gpuSmallBindings.length > 30) gpuSmallBindings.shift();
      }
      pushGpuTrace(
        (hasSmallBinding ? "ACHTUNG-kleine-Bindung " : "") + info,
      );
    });
    wrap("GPUComputePassEncoder", "setBindGroup", (_self, args) => {
      const bindGroup = args[1];
      const label = gpuBindGroupTrace.get(bindGroup) || "unbekannte BG";
      pushGpuTrace(`setBindGroup index=${args[0]} BG="${label}"`);
    });
    wrap("GPUQueue", "writeBuffer", (_self, args) => {
      const data = args[2];
      const bytes = data && typeof data.byteLength === "number" ? data.byteLength : "?";
      if (Number(bytes) < 16) {
        pushGpuTrace(`writeBuffer bytes=${bytes} at=${args[1]}`);
      }
    });
    const originalBufferDestroy =
      globalThis.GPUBuffer && globalThis.GPUBuffer.prototype && globalThis.GPUBuffer.prototype.destroy;
    if (typeof originalBufferDestroy === "function") {
      globalThis.GPUBuffer.prototype.destroy = function (...args) {
        if (gpuTraceActive) {
          if (GPU_PROTECTED_BUFFER_SIZES.has(this && this.size)) {
            gpuDestroyProtected += 1;
            if (gpuDestroyProtected <= 3) pushGpuTrace(`GPUBuffer.destroy geschützt size=${this && this.size}`);
            return;
          }
          gpuDestroyCount += 1;
          const destroySize = this && this.size;
          gpuDestroySizeCounts[destroySize] = (gpuDestroySizeCounts[destroySize] || 0) + 1;
          gpuDestroyTail.push(destroySize);
          if (gpuDestroyTail.length > 12) gpuDestroyTail.shift();
          if (gpuDestroyCount <= 3) pushGpuTrace(`GPUBuffer.destroy size=${destroySize}`);
        }
        return originalBufferDestroy.apply(this, args);
      };
    }
    gpuTraceInstalled = "installiert";
  } catch (error) {
    gpuTraceInstalled = "FEHLER: " + errorMessage(error);
  }
}

function installSharedMemoryFallback() {
  if (typeof WebAssembly === "undefined" || !WebAssembly.Memory) return;
  const NativeMemory = WebAssembly.Memory;
  try {
    WebAssembly.Memory = new Proxy(NativeMemory, {
      construct(target, args) {
        const descriptor = args[0] || {};
        if (!descriptor.shared || !descriptor.maximum) {
          return Reflect.construct(target, args);
        }
        const requestedMaximum = Number(descriptor.maximum);
        const candidates = [65536, 32768, 16384, 8192].filter(
          (maximum) => maximum <= requestedMaximum,
        );
        let lastError = null;
        for (const maximum of candidates) {
          try {
            const memory = Reflect.construct(target, [
              { ...descriptor, maximum },
            ]);
            wasmMemorySummary =
              `Shared WebAssembly.Memory: maximum=${maximum} Seiten ` +
              `(${maximum * 64 / 1024} MiB) akzeptiert`;
            debugStage = "WASM Shared Memory " + maximum + " Seiten akzeptiert";
            return memory;
          } catch (error) {
            lastError = error;
            wasmMemorySummary =
              `Shared WebAssembly.Memory: maximum=${maximum} Seiten abgelehnt: ` +
              errorMessage(error);
          }
        }
        throw lastError;
      },
    });
  } catch (error) {
    wasmMemorySummary = "Shared-Memory-Wrapper fehlgeschlagen: " + errorMessage(error);
  }
}

function installBundledRuntime() {
  installSharedMemoryFallback();
  installGpuTracing();
  env.allowLocalModels = false;
  env.remoteHost = "https://huggingface.co/";
  env.remotePathTemplate = "{model}/resolve/{revision}/";
  env.useBrowserCache = true;
  env.useWasmCache = false;
  env.cacheKey = MODEL.cacheName;
  env.logLevel = 40;

  const onnxWasm = env.backends.onnx.wasm;
  onnxWasm.numThreads = 1;
  onnxWasm.proxy = false;

  // Everything except the weights is in this plugin: the 28 MB WebGPU wasm is
  // gzip-compressed and embedded in the worker source. Give ORT local blob URLs
  // so its WebGPU factory never falls back to a CDN.
  const hasJspi =
    typeof WebAssembly !== "undefined" &&
    "Suspending" in WebAssembly &&
    "promising" in WebAssembly;
  webgpuRuntimeSummary = hasJspi ? "WebGPU-WASM: JSPI" : "WebGPU-WASM: Asyncify";
  const wasmBytes = gunzipSync(hasJspi ? wasmJspiGzip : wasmGzip);
  const factoryUrl = URL.createObjectURL(
    new Blob([hasJspi ? factoryJspiSource : factorySource], { type: "text/javascript" }),
  );
  const wasmUrl = URL.createObjectURL(
    new Blob([wasmBytes], { type: "application/wasm" }),
  );
  onnxWasm.wasmPaths = { mjs: factoryUrl, wasm: wasmUrl };
}

function isModelURL(raw) {
  try {
    const url = new URL(raw, scope.location ? scope.location.href : undefined);
    return (
      url.protocol === "https:" &&
      url.hostname === "huggingface.co" &&
      url.href.startsWith(MODEL_URL_PREFIX)
    );
  } catch (_) {
    return false;
  }
}

function installFetchGuard() {
  const nativeFetch = scope.fetch.bind(scope);
  const guardedFetch = async (input, init) => {
    const raw =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input && input.url
            ? input.url
            : String(input);

    if (raw.startsWith("blob:") || raw.startsWith("data:")) {
      return nativeFetch(input, init);
    }
    if (allowModelDownload && isModelURL(raw)) {
      return nativeFetch(input, init);
    }
    if (typeof caches !== "undefined") {
      try {
        const cache = await caches.open(MODEL.cacheName);
        const cached = await cache.match(raw);
        if (cached) return cached;
      } catch (_) {
        // Fall through to the explicit cache-miss error below.
      }
    }
    throw new Error(
      "Netzwerkzugriff blockiert, Modell nicht vollständig im Cache: " +
        raw.slice(0, 300),
    );
  };
  // Transformers.js uses env.fetch for hub files. Assigning both also catches
  // its metadata probes and anything that calls the worker's global fetch.
  scope.fetch = guardedFetch;
  if ("fetch" in env) env.fetch = guardedFetch;
}

function progress(message, phase) {
  const now = Date.now();
  if (message.status === "progress") {
    // Limit the number of tiny structured-clone messages during a 2.8 GB download.
    if (now - progressAt < 250 && message.progress !== 100) return;
    progressAt = now;
    progressTotal = message.total || progressTotal;
    post({
      type: "progress",
      phase,
      file: message.file || "",
      progress: message.progress,
      loaded: message.loaded || 0,
      total: message.total || progressTotal,
    });
  } else if (message.status === "initiate" || message.status === "download") {
    post({
      type: "progress",
      phase,
      file: message.file || "",
      status: message.status,
    });
  }
}

// Transformers.js 4.3.2 calls get_tokenizer_files(modelId) without forwarding
// its options, so AutoTokenizer.from_pretrained asks for main even when a
// revision is supplied. Load the two tokenizer JSON files directly instead.
// Both the fetch and the cache key use the pinned commit URL. This also keeps
// the cache-only path working: the guard answers these requests from Cache
// Storage after the modal is reopened, without network access.
async function fetchPinnedTokenizerJSON(file) {
  const url = modelFileUrl(file);
  post({
    type: "progress",
    phase: "tokenizer",
    status: "download",
    file,
  });
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Tokenizer-Download fehlgeschlagen (${response.status}): ${file}`);
  }
  if (allowModelDownload && typeof caches !== "undefined") {
    const cache = await caches.open(MODEL.cacheName);
    const text = await response.text();
    await cache.put(
      url,
      new Response(text, {
        headers: { "content-type": "application/json" },
      }),
    );
    return JSON.parse(text);
  }
  return response.json();
}

async function loadPinnedTokenizer() {
  const [tokenizerJSON, tokenizerConfig] = await Promise.all([
    fetchPinnedTokenizerJSON("tokenizer.json"),
    fetchPinnedTokenizerJSON("tokenizer_config.json"),
  ]);
  // At the pinned revision tokenizer_class is "TokenizersBackend". That is
  // not an AutoTokenizer export, so AutoTokenizer itself falls back to
  // PreTrainedTokenizer for this model.
  return new PreTrainedTokenizer(tokenizerJSON, tokenizerConfig);
}

// The HF CDN can omit Content-Length for small JSON files. When it does,
// Transformers.js falls into a Range metadata probe before reading the file,
// which stalled at generation_config.json on iOS. Cache this tiny file first
// with an explicit Content-Length so getModelFile takes its normal fast path.
async function prefetchGenerationConfig() {
  const file = "generation_config.json";
  const url = modelFileUrl(file);
  post({ type: "progress", phase: "model", status: "download", file });
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Konfigurations-Download fehlgeschlagen (${response.status}): ${file}`);
  }
  const text = await response.text();
  JSON.parse(text);
  const cache = await caches.open(MODEL.cacheName);
  await cache.put(
    url,
    new Response(text, {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-length": String(new TextEncoder().encode(text).byteLength),
      },
    }),
  );
}

// ORT WebGPU asks requestDevice for the adapter's maximum maxBufferSize and
// maxStorageBufferBindingSize. On iOS that request is rejected with
// "RangeError: Out of memory". The largest 0.6B initializer is 77,791,232
// bytes (74 MiB), so a 256 MiB cap still fits every weight buffer.
const WEBGPU_LIMIT_CAP = 256 * 1024 * 1024;
const WEBGPU_SESSION_OPTIONS = Object.freeze({
  executionProviders: [
    {
      name: "webgpu",
      storageBufferCacheMode: "lazyRelease",
      uniformBufferCacheMode: "lazyRelease",
      queryResolveBufferCacheMode: "lazyRelease",
      defaultBufferCacheMode: "lazyRelease",
    },
  ],
  enableMemPattern: false,
  enableCpuMemArena: false,
  enableGraphCapture: false,
  executionMode: "sequential",
  graphOptimizationLevel: "basic",
  // Qwen3 0.6B ties its embedding and output weights. ORT's WebGPU
  // ConstantFolding materializes a second copy in wasm memory and on the GPU,
  // which exhausts an iOS WebContent process (onnxruntime issue #33793).
  extra: { "optimization.disable_specified_optimizers": "ConstantFolding" },
});

async function installLowMemoryWebGPUAdapter() {
  const webgpu = env.backends.onnx?.webgpu;
  if (!webgpu || webgpu.adapter) return;
  const adapter = await navigator.gpu.requestAdapter({
    powerPreference: "high-performance",
  });
  if (!adapter) throw new Error("Kein WebGPU-Adapter verfügbar.");
  const before = adapter.limits;
  webgpuLimitsSummary =
    `Adapter-Limits vor Cap: maxBufferSize=${before.maxBufferSize}, ` +
    `maxStorageBufferBindingSize=${before.maxStorageBufferBindingSize}; ` +
    `angefordert: maxBufferSize=${Math.min(Number(before.maxBufferSize), WEBGPU_LIMIT_CAP)}, ` +
    `maxStorageBufferBindingSize=${Math.min(Number(before.maxStorageBufferBindingSize), WEBGPU_LIMIT_CAP)}`;
  const cappedLimits = new Proxy(before, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property === "maxBufferSize" || property === "maxStorageBufferBindingSize") {
        return Math.min(Number(value), WEBGPU_LIMIT_CAP);
      }
      return value;
    },
  });
  const originalRequestDevice = adapter.requestDevice.bind(adapter);
  const proxyAdapter = new Proxy(adapter, {
    get(target, property) {
      if (property === "limits") return cappedLimits;
      if (property === "requestDevice") {
        return async (descriptor) => {
          debugStage =
            "requestDevice angefordert: " +
            JSON.stringify(descriptor && descriptor.requiredLimits);
          try {
            const device = await originalRequestDevice(descriptor);
            debugStage = "requestDevice erfolgreich";
            try {
              device.addEventListener("uncapturederror", (event) => {
                pushGpuTrace("uncapturederror " + errorMessage(event.error));
              });
            } catch (_) {}
            try {
              if (device.lost && typeof device.lost.then === "function") {
                device.lost.then((info) => {
                  post({
                    type: "error",
                    stage: "ask",
                    message:
                      `GPU-Gerät verloren: reason=${info.reason}; message=${info.message}; ` +
                      `Stufe=${debugStage}`,
                  });
                });
              }
            } catch (_) {}
            const originalCreateBuffer = device.createBuffer.bind(device);
            device.createBuffer = (bufferDescriptor) => {
              const size = bufferDescriptor && bufferDescriptor.size;
              debugStage = "createBuffer Größe " + size;
              try {
                const buffer = originalCreateBuffer(bufferDescriptor);
                debugStage = "createBuffer OK Größe " + size;
                return buffer;
              } catch (error) {
                debugStage = "createBuffer FEHLER Größe " + size + ": " + errorMessage(error);
                throw error;
              }
            };
            return device;
          } catch (error) {
            debugStage = "requestDevice FEHLER: " + errorMessage(error);
            throw error;
          }
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  webgpu.adapter = proxyAdapter;
  let envSame = false;
  let requestAdapterPatched = false;
  try {
    envSame = !!(onnxEnv && onnxEnv.webgpu === webgpu);
    if (onnxEnv && onnxEnv.webgpu && !envSame) onnxEnv.webgpu.adapter = proxyAdapter;
    navigator.gpu.requestAdapter = () => {
      debugStage = "requestAdapter-Patch wurde benutzt";
      return Promise.resolve(proxyAdapter);
    };
    requestAdapterPatched = true;
  } catch (error) {
    debugStage = "requestAdapter-Patch fehlgeschlagen: " + errorMessage(error);
  }
  webgpuRuntimeSummary +=
    `; envRefs=${envSame ? "gleich" : "verschieden"}; ` +
    `requestAdapterPatch=${requestAdapterPatched ? "aktiv" : "nein"}`;
}

async function ensureOpfsExternalData(canDownload) {
  if (externalDataHandle) return;
  const expected = MODEL_EXTERNAL_DATA.bytes;
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle(
    "local-vault-ai-" + MODEL.cacheName,
    { create: true },
  );
  const fileHandle = await dir.getFileHandle(MODEL_EXTERNAL_DATA.name, { create: true });
  let existingSize = -1;
  try {
    existingSize = (await fileHandle.getFile()).size;
  } catch (_) {}
  if (existingSize === expected) {
    externalDataHandle = await fileHandle.createSyncAccessHandle();
    externalDataSummary = `OPFS: ${expected} Bytes vorhanden`;
    return;
  }
  debugStage = "OPFS: externe Daten werden geschrieben";
  const handle = await fileHandle.createSyncAccessHandle();
  try {
    await handle.truncate(0);
    let response = await (await caches.open(MODEL.cacheName)).match(
      modelFileUrl(MODEL_EXTERNAL_DATA.file),
    );
    if (!response || !response.body) {
      if (!canDownload) {
        throw new Error("Externe Modelldaten weder im Cache noch in OPFS vorhanden.");
      }
      response = await fetch(modelFileUrl(MODEL_EXTERNAL_DATA.file));
      if (!response.ok || !response.body) {
        throw new Error(`Download der Modelldaten fehlgeschlagen (${response.status}).`);
      }
    }
    const reader = response.body.getReader();
    let offset = 0;
    let lastPost = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength) {
        await handle.write(value, { at: offset });
        offset += value.byteLength;
        if (offset - lastPost >= 1024 * 1024 || offset === expected) {
          lastPost = offset;
          post({
            type: "progress",
            phase: "model",
            file: MODEL_EXTERNAL_DATA.file,
            progress: Math.min(100, Math.round((offset / expected) * 100)),
            loaded: offset,
            total: expected,
          });
        }
      }
    }
    await handle.flush();
    const actual = await handle.getSize();
    if (offset !== expected || actual !== expected) {
      throw new Error(
        `Externe Modelldaten unvollständig: ${offset}/${expected} (OPFS ${actual}).`,
      );
    }
    externalDataHandle = handle;
    externalDataSummary = `OPFS: externe Daten ${actual} Bytes`;
  } catch (error) {
    try {
      await handle.close();
    } catch (_) {}
    throw error;
  }
}

function lazyOpfsExternalData() {
  const size = MODEL_EXTERNAL_DATA.bytes;
  const data = new Uint8Array(0);
  Object.defineProperties(data, {
    byteLength: { get: () => size },
    length: { get: () => size },
    subarray: {
      value(begin = 0, end = size) {
        let start = Number(begin) || 0;
        let stop = end === undefined ? size : Number(end);
        if (start < 0) start = Math.max(size + start, 0);
        if (stop < 0) stop = Math.max(size + stop, 0);
        start = Math.max(0, Math.min(start, size));
        stop = Math.max(start, Math.min(stop, size));
        const out = new Uint8Array(stop - start);
        if (out.byteLength) {
          const read = externalDataHandle.read(out, { at: start });
          if (read !== out.byteLength) {
            throw new Error(
              `OPFS-Lesefehler: ${read}/${out.byteLength} Bytes bei ${start}.`,
            );
          }
        }
        return out;
      },
    },
  });
  return data;
}

async function ensureLoaded(canDownload) {
  if (model && tokenizer) return;
  if (loading) return loading;
  loading = (async () => {
    allowModelDownload = canDownload;
    try {
      if (!tokenizer) {
        debugStage = "Tokenizer laden";
        tokenizer = await loadPinnedTokenizer();
        post({ type: "progress", phase: "tokenizer", status: "ready" });
      }
      if (canDownload) await prefetchGenerationConfig();
      if (!model) {
        debugStage = "WebGPU-Adapter installieren";
        await installLowMemoryWebGPUAdapter();
        await ensureOpfsExternalData(canDownload);
        const externalData = lazyOpfsExternalData();
        debugStage = "from_pretrained startet";
        model = await AutoModelForCausalLM.from_pretrained(MODEL.repo, {
          revision: MODEL.revision,
          dtype: "q4f16",
          device: "webgpu",
          use_external_data_format: 0,
          session_options: {
            ...WEBGPU_SESSION_OPTIONS,
            externalData: [{ path: MODEL_EXTERNAL_DATA.name, data: externalData }],
          },
          progress_callback: (message) => progress(message, "model"),
        });
        debugStage = "from_pretrained erfolgreich";
      }
      post({ type: "ready", model: MODEL.name });
    } finally {
      allowModelDownload = false;
      loading = null;
    }
  })();
  return loading;
}

async function answer(message) {
  if (!model || !tokenizer) throw new Error("Modell ist nicht geladen.");
  gpuTrace = [];
  gpuSmallBindings = [];
  gpuDestroyCount = 0;
  gpuDestroyTail = [];
  for (const key of Object.keys(gpuDestroySizeCounts)) delete gpuDestroySizeCounts[key];
  gpuProtectedBuffers = [];
  gpuDestroyProtected = 0;
  gpuTraceActive = true;
  if (!Array.isArray(message.messages) || message.messages.length === 0) {
    throw new Error("Keine Nachrichten für das Modell.");
  }
  debugStage = "Tokenizer Vorlage";
  const rendered = tokenizer.apply_chat_template(message.messages, {
    tokenize: false,
    add_generation_prompt: true,
    enable_thinking: false,
  });
  debugStage = "Tokenisierung";
  const inputs = await tokenizer(rendered, {
    truncation: false,
    add_special_tokens: false,
  });
  const inputTokens = Number(inputs.input_ids.dims.at(-1) ?? 0);
  const inputIdShape = `${inputs.input_ids.type}${JSON.stringify(inputs.input_ids.dims)}`;
  const maskShape = inputs.attention_mask
    ? `${inputs.attention_mask.type}${JSON.stringify(inputs.attention_mask.dims)}`
    : "fehlt";
  answerSummary =
    `Eingaben=${Object.keys(inputs).join(",")}; input_ids=${inputIdShape}; ` +
    `attention_mask=${maskShape}; num_logits_to_keep=automatisch(int64[])`;
  if (inputTokens > MODEL.maxInputTokens) {
    throw new Error(
      `Eingabe zu lang: ${inputTokens} Tokens, erlaubt sind ${MODEL.maxInputTokens}. Kürzere Frage oder weniger Auszüge verwenden.`,
    );
  }
  post({
    type: "started",
    requestId: message.requestId,
    inputTokens,
    promptChars: rendered.length,
  });

  let streamed = "";
  const streamer = new TextStreamer(tokenizer, {
    skip_prompt: true,
    skip_special_tokens: true,
    callback_function: (delta) => {
      streamed += delta;
      post({ type: "token", requestId: message.requestId, delta });
    },
  });
  debugStage = "generate startet";
  const output = await model.generate({
    ...inputs,
    max_new_tokens: message.maxNewTokens || MODEL.maxNewTokens,
    do_sample: false,
    streamer,
  });
  debugStage = "generate erfolgreich";
  const sequenceLength = Number(output.dims.at(-1) ?? inputTokens);
  const generated = output.slice(null, [inputTokens, null]);
  let text = "";
  try {
    text = tokenizer.batch_decode(generated, { skip_special_tokens: true })[0] || "";
  } catch (_) {
    text = streamed;
  }
  text = text.trim();
  if (!text) throw new Error("Das Modell hat keine Antwort erzeugt.");
  post({
    type: "result",
    requestId: message.requestId,
    text,
    inputTokens,
    outputTokens: Math.max(0, sequenceLength - inputTokens),
  });
}

scope.onmessage = (event) => {
  const message = event.data || {};
  if (message.type === "load") {
    ensureLoaded(!!message.allowDownload).catch((error) => {
      const detailParts = [
        webgpuRuntimeSummary,
        wasmMemorySummary,
        externalDataSummary,
        webgpuLimitsSummary,
      ].filter(Boolean);
      let stack = "";
      for (let current = error, depth = 0; current && depth < 3; current = current.cause, depth += 1) {
        if (current.stack) {
          stack +=
            (depth ? " || Ursache: " : " || Stack: ") +
            String(current.stack).replace(/\s+/g, " ").slice(0, 1800);
        }
      }
      const detail =
        (detailParts.length ? ` (${detailParts.join("; ")})` : "") +
        ` | Stufe: ${debugStage}` +
        stack;
      post({
        type: "error",
        requestId: message.requestId,
        stage: "load",
        message: errorMessage(error) + detail,
      });
    });
    return;
  }
  if (message.type === "ask") {
    answer(message).catch((error) => {
      let stack = "";
      for (let current = error, depth = 0; current && depth < 3; current = current.cause, depth += 1) {
        if (current.stack) {
          stack +=
            (depth ? " || Ursache: " : " || Stack: ") +
            String(current.stack).replace(/\s+/g, " ").slice(0, 1800);
        }
      }
      const sizeSummary = Object.entries(gpuBufferSizeCounts)
        .filter(([size]) => Number(size) < 128)
        .sort((left, right) => Number(left[0]) - Number(right[0]))
        .slice(0, 20)
        .map(([size, count]) => `${size}B×${count}`)
        .join(",");
      const trace = gpuTrace.slice(-48).join(" || ");
      const gpuDetail =
        ` | GPU-Trace-Installation=${gpuTraceInstalled}` +
        (sizeSummary ? ` | GPU-Buffer-Größen(<128B)=${sizeSummary}` : "") +
        ` | GPU-kleine-Bindungen=${gpuSmallBindings.length ? gpuSmallBindings.join(" || ") : "keine"}` +
        ` | GPU-Destroy-Aufrufe=${gpuDestroyCount}` +
        ` | GPU-Destroy-geschützt=${gpuDestroyProtected}` +
        (gpuDestroyCount
          ? ` [${Object.entries(gpuDestroySizeCounts)
              .map(([size, count]) => `${size}B×${count}`)
              .join(",")}] letzte=${gpuDestroyTail.join(",")}`
          : "") +
        (trace ? ` | GPU-Trace=${trace}` : "");
      post({
        type: "error",
        requestId: message.requestId,
        stage: "ask",
        message:
          errorMessage(error) +
          (answerSummary ? ` | ${answerSummary}` : "") +
          ` | Stufe: ${debugStage}` +
          gpuDetail +
          stack,
      });
    });
    return;
  }
  if (message.type === "dispose") {
    try {
      if (model && typeof model.dispose === "function") void model.dispose();
    } catch (_) {}
    try {
      scope.close();
    } catch (_) {}
  }
};

installBundledRuntime();
installFetchGuard();
