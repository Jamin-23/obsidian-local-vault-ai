# Local Vault AI

A local question-answering plugin for Obsidian. It searches the current vault
deterministically on-device, passes a few matching excerpts to Qwen3 0.6B, and
runs that model with WebGPU inside Obsidian's own WebView. No shortcut, no helper
app, no cloud inference.

Tested on an iPhone 17 Pro Max with iOS 27.2.1, Obsidian 1.16.2, Safari WebKit
with WebGPU and `shader-f16`. This is not a claim about every iPhone or iPad.
Desktop WebGPU compatibility is not part of this release.

The 4B and 2B ONNX-OPT builds failed while loading their large decoder shards.
The pure text Qwen3.5 0.8B export downloaded completely, but its WebGPU session
hit the iOS WebContent memory limit under the Asyncify runtime. This release
therefore uses Qwen3 0.6B ONNX-OPT: about 0.36 GB, with a largest shard of
355 MB.

## What it does

1. The command **Local Vault AI: Frage an lokales Modell** opens a small dialog.
2. After the explicit **Modell herunterladen** action it downloads the pinned
   Qwen3 0.6B ONNX export (q4f16, about 0.36 GB) from Hugging Face and
   stores the files in this plugin's Cache Storage bucket.
3. A question is matched against Markdown notes using deterministic German
   keyword search. For example, "Steuer-ID" is expanded to
   "Identifikationsnummer". At most three short excerpts (around 18,000
   characters total) are sent to the model. The model is told to answer only from
   those excerpts, cite their paths, and not invent numbers.
4. The reply appears in the same Obsidian dialog. The token counts, duration,
   source paths, and a check that any long number in the answer occurs in an
   excerpt are shown underneath.

## Network use and privacy

- No telemetry, analytics, ads, account, or cloud API.
- Questions, prompts, note excerpts, and answers never leave the device.
- The plugin JS and both ONNX runtime WebAssembly builds are included in `main.js`.
  The only network requests are model-data downloads from `huggingface.co` when
  you press **Modell herunterladen**.
- Loading a cached model and asking questions runs with a fetch guard that only
  allows Cache Storage. A cache miss fails instead of silently downloading.
- The model cache belongs to this iPad/iPhone installation and doesn't sync.
  iOS may evict browser cache. Download the model again if files go missing.
- The model is Qwen3-0.6B by Qwen, Apache-2.0. See
  [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Install on iPhone

Install the repository with an Obsidian sideloader (for example AnySource
Sideloader), or put the three release files in
`<vault>/.obsidian/plugins/local-vault-ai/` and enable **Local Vault AI** in
Community plugins. Requires Obsidian 1.16.2 or newer and is enabled for mobile.

## Development

```sh
npm install
npm test
npm run build
```

The build bundles the worker and gzip-compresses the WebGPU ONNX runtime wasm
into `main.js`. The release files are `main.js`, `manifest.json`, `styles.css`,
plus `checksums.sha256`.

### Pinned tokenizer loading

Transformers.js 4.3.2 omits the revision in its tokenizer metadata lookup, so
`AutoTokenizer.from_pretrained(..., { revision })` requests the mutable `main`
branch. The worker therefore loads `tokenizer.json` and `tokenizer_config.json`
directly from the pinned commit URL (`modelFileUrl`) and caches them under that
exact URL. This keeps every downloaded byte on the tested revision.

### generation_config.json prefetch

The Hugging Face CDN sometimes omits `content-length` for small JSON files.
Transformers.js 4.3.2 then makes a Range metadata probe, which stalled on
`generation_config.json` in iOS WebKit. During an allowed download the worker
therefore fetches this 120-byte file first and caches a response with an
explicit `content-length`, so the normal model loader takes its fast path.

### iPhone WebGPU memory cap

ONNX Runtime Web passes the adapter's maximum `maxBufferSize` and
`maxStorageBufferBindingSize` to `requestDevice`. On iOS that request was
rejected with `RangeError: Out of memory`. The worker therefore supplies ORT
with the adapter through `env.backends.onnx.webgpu.adapter` and caps those two
limits at 256 MiB. The largest initializer in the Qwen3 0.6B model is
77,791,232 bytes (74 MiB), so all weight buffers still fit under the cap.

The WebGPU session also disables ORT's storage and uniform buffer caches,
memory patterns and the CPU arena, and uses sequential execution with basic
graph optimization. These settings reduce the temporary memory spike while
the 355 MB q4f16 weights are moved from the cached file into GPU buffers.

### iOS 27 JSPI WebGPU runtime

Transformers.js selects the Asyncify WebGPU build by default. Safari must
optimize its very large rewritten functions at runtime, which adds hundreds of
MB of memory pressure on iPhone. iOS 27 supports JSPI (JavaScript Promise
Integration), so the worker detects `WebAssembly.Suspending` and `promising`
and then loads the bundled JSPI runtime instead. Without JSPI support it falls
back to the asyncify runtime. This follows the iOS Safari findings in
https://qiita.com/sayo0127/items/df3c0fe1f98bc820e4c9 and transformers.js
issue https://github.com/huggingface/transformers.js/issues/1835.

The threaded ONNX wasm glue creates a shared `WebAssembly.Memory` with a 4 GB
declared maximum. On some iPad/iPhone Safari versions that constructor throws
`RangeError: Out of memory` before any backend can initialize (lmlite PR 127).
The worker wraps `WebAssembly.Memory` and retries shared memories with a smaller
maximum: 4 GB, 2 GB, 1 GB, then 512 MB. The accepted maximum is shown in error
diagnostics. https://github.com/decitre/lmlite/pull/127.

### Tied weights and ConstantFolding

Qwen3 0.6B ties its input embedding to the output projection. On the WebGPU
execution provider, ORT's ConstantFolding can materialize another full copy of
that weight in the wasm heap and on the GPU, exhausting iOS memory. The worker
therefore sets `optimization.disable_specified_optimizers: "ConstantFolding"`
in the session options. This follows onnxruntime issue
https://github.com/microsoft/onnxruntime/issues/33793.

### OPFS-backed lazy external data

Normally Transformers.js reads the whole 355 MB `.onnx_data` into a
`Uint8Array` from Cache Storage before ORT creates the WebGPU session. The
worker instead streams that file into an OPFS file once, then supplies ORT with
a lazy `Uint8Array` whose `byteLength` and `subarray(begin, end)` read only the
requested range from the OPFS file. `use_external_data_format: 0` with
`session_options.externalData` makes Transformers.js use this view without
loading the data file again. The approach follows transformers.js issue
https://github.com/huggingface/transformers.js/issues/1827.

### WebGPU int64 scalar input

Transformers.js creates `num_logits_to_keep` as an int64 Tensor with shape `[]`.
On iPhone WebGPU, the 8-byte scalar binding failed validation with
`buffer length(1) ... less than required bufferSize(8)`. The worker passes an
explicit int64 Tensor with shape `[1]` to `model.generate` instead, equal in
meaning but with one explicit dimension. Ask failures include the tokenizer
shapes and the stack so further runtime issues can be located.

To locate a WebGPU binding validation failure, the worker wraps the GPU device
prototype methods `createBuffer`, `createBindGroup`, `setBindGroup` and
`writeBuffer` while an answer runs. Ask errors include the last GPU events, the
bind group labels and the tensor binding sizes, plus a count of small buffer
allocations. Everything stays inside the page.
The bind-group entries are read from Safari's nested
`resource: { buffer, offset, size }` object; entries with a bound size below
8 bytes are marked `ACHTUNG-kleine-Bindung` in the trace.
Small bindings are also collected in a separate `GPU-kleine-Bindungen` list so
they stay visible after the short rolling `GPU-Trace` window drops older events.

The Transformers.js 4.3.2 dependency pins an older onnxruntime-web dev build. From v0.1.19 the package overrides it to 1.33.0-dev.20261112; the worker and Transformers.js share the same ORT instance. The stable 1.31.1 override (v0.1.18) showed the same validation error.

v0.1.20 enables the WebGPU provider option ep.webgpuexecutionprovider.enableInt64 via session extra, so the int64 Neg/Unsqueeze path for num_logits_to_keep runs on GPU. The manual int64[1] shape override was removed; Transformers.js sets the documented scalar int64 [] input itself.

v0.1.21 is a diagnostic build: int64 GPU kernels are disabled again, but vault context is limited to one note and 1500 characters to test whether the WebGPU buffer validation error depends on the 5477-token input.

v0.1.22 restores the normal retrieval window and adds forceCpuNodeNames for /lm_head/num_logits_to_keep/Slice and /lm_head/MatMul_Quant. This bypasses only the final two WebGPU nodes while keeping all layers on WebGPU and int64 disabled.

v0.1.23 also forces /model/layers.28/final_norm_layernorm/SkipLayerNorm to CPU alongside the final Slice and lm_head MatMul. This moves the GPU boundary one node earlier to test whether the persistent validation error sits after the final norm.

v0.1.24 removes the CPU fallbacks and all four buffer cache mode overrides, returning to ORT defaults (storage bucket, uniform simple). The WebKit placeholder buffer is exactly one byte, matching the validation error: a destroyed buffer was still referenced. Caching instead of immediate wgpuBufferRelease should avoid that lifetime bug.

v0.1.25 uses lazyRelease for all four WebGPU buffer cache types. This postpones wgpuBufferRelease until after submission, avoiding the destroyed-buffer placeholder error without retaining the very large default bucket cache that hung the run.

v0.1.26 returns to disabled caches for speed and keeps every GPUBuffer created via device.createBuffer alive in gpuRetainedBuffers during an answer. This prevents the JS wrapper from being finalized (WebKit placeholder buffer) when ORT releases its own reference. The array resets on the next ask.

v0.1.27 blocks GPUBuffer.prototype.destroy while an answer is running (reporting the count in diagnostics) and keeps references to all created buffers. The context is again limited to one note and 1500 characters (920 tokens) to avoid the memory crash seen with cache modes.

v0.1.28 removes the destroy block and retained array and logs every GPUBuffer.destroy during the answer with size counts and the last 12 sizes. This identifies which buffer is destroyed before the validation error so it can be protected selectively.

v0.1.29 logs all destroyed buffer sizes and selectively protects buffers of size 303872 (the f16 logits readback buffer) from destroy during an answer. This is the last buffer created before the validation error and becomes the placeholder.

v0.1.30 tests lazyRelease for all four caches again, now with the 920-token context and the 303872-byte protection. lazyRelease delays release by one submit, much less memory than holding all buffers, and was previously only tested at 5477 tokens where memory was exhausted.

v0.1.31 keeps lazyRelease but reduces the context from 1500 to 400 characters (the smallest non-empty excerpt allowed by findRelevantNotes), lowering the prefill token count and activation memory after the 920-token lazyRelease run still ended in a WebContent reload.

v0.1.32 adds a GPUDevice.lost diagnostic handler. If the GPU process dies during prefill (possible iOS 27.2 watchdog at ~870-920 tokens), the dialog should now report the lost reason and message instead of silently being replaced. Context stays 400 characters and all caches stay lazyRelease.

v0.1.33 FIRST PRACTICAL SUCCESS on v0.1.32: "Was ist meine Steuer-ID?" produced an answer on iPhone with 385 input tokens, 110 output tokens in 2.9 s, no GPU error. The same-context question "Was ist meine Steuernummer?" used 427 input tokens and the dialog disappeared at 3 s, matching the iOS 27.2 WebKit GPU watchdog boundary. Context is reduced to 250 chars (retrieval floor 120) for a safer margin.

v0.1.33 VERIFIED on iPhone (2027-01-01): a "Was ist meine Steuernummer?" question was answered correctly from one private note twice. Both runs: 339 input tokens, 33 output tokens, 1.2 s and 1.3 s. At 400 chars the same query used 427 tokens and crashed; 250 chars keeps it reliably below the watchdog limit.
