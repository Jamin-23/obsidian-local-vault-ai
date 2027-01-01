export const MODEL = Object.freeze({
  name: "Qwen3.5 4B",
  repo: "onnx-community/Qwen3.5-4B-ONNX-OPT",
  revision: "bb072268d0912bdc5cf4f41c8c6f53a03fd68624",
  cacheName: "local-vault-ai-model-v1",
  approxBytes: 2820846165,
  maxInputTokens: 7000,
  maxNewTokens: 300,
});

export const MODEL_FILES = [
  "config.json",
  "generation_config.json",
  "tokenizer.json",
  "tokenizer_config.json",
  "chat_template.jinja",
  "onnx/embed_tokens_q4f16.onnx",
  "onnx/embed_tokens_q4f16.onnx_data",
  "onnx/decoder_model_merged_q4f16.onnx",
  "onnx/decoder_model_merged_q4f16.onnx_data",
  "onnx/decoder_model_merged_q4f16.onnx_data_1",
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
    "onnx/decoder_model_merged_q4f16.onnx_data_1",
    "onnx/embed_tokens_q4f16.onnx_data",
    "tokenizer.json",
  ];
  const ready = critical.every((file) => urls.has(modelFileUrl(file)));
  return { ready, files: keys.length, present, required: MODEL_FILES.length };
}
