export const MODEL = Object.freeze({
  name: "Qwen3.5 2B",
  repo: "onnx-community/Qwen3.5-2B-ONNX-OPT",
  revision: "ed446636739bf426e73c5a00714fd8e010d36c21",
  cacheName: "local-vault-ai-model-v2",
  legacyCacheNames: Object.freeze(["local-vault-ai-model-v1"]),
  approxBytes: 1402859425,
  sizeLabel: "ca. 1,4 GB",
  maxInputTokens: 7000,
  maxNewTokens: 300,
});

export const MODEL_FILES = [
  "config.json",
  "generation_config.json",
  "tokenizer.json",
  "tokenizer_config.json",
  "onnx/embed_tokens_q4f16.onnx",
  "onnx/embed_tokens_q4f16.onnx_data",
  "onnx/decoder_model_merged_q4f16.onnx",
  "onnx/decoder_model_merged_q4f16.onnx_data",
];

export const MODEL_URL_PREFIX =
  `https://huggingface.co/${MODEL.repo}/resolve/${MODEL.revision}/`;

export function modelFileUrl(file) {
  return MODEL_URL_PREFIX + file;
}

/** Reads only Cache Storage metadata. Never downloads or reads model bytes. */
export async function getModelCacheStatus() {
  if (typeof caches === "undefined") {
    return { ready: false, files: 0, present: 0, required: MODEL_FILES.length };
  }
  const cache = await caches.open(MODEL.cacheName);
  const keys = await cache.keys();
  const urls = new Set(keys.map((key) => key.url));
  const present = MODEL_FILES.filter((file) => urls.has(modelFileUrl(file))).length;
  // These files unambiguously mean that a complete text-only model is present.
  const critical = [
    "onnx/decoder_model_merged_q4f16.onnx_data",
    "onnx/embed_tokens_q4f16.onnx_data",
    "tokenizer.json",
  ];
  const ready = critical.every((file) => urls.has(modelFileUrl(file)));
  return { ready, files: keys.length, present, required: MODEL_FILES.length };
}

/** Frees partial caches from earlier model candidates that this plugin owns. */
export async function clearLegacyModelCaches() {
  if (typeof caches === "undefined") return 0;
  let removed = 0;
  for (const name of MODEL.legacyCacheNames) {
    if (await caches.delete(name)) removed += 1;
  }
  return removed;
}
