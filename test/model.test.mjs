import assert from "node:assert/strict";
import { MODEL, MODEL_FILES, MODEL_URL_PREFIX, modelFileUrl } from "../src/model.mjs";

assert.equal(MODEL.repo, "onnx-community/Qwen3.5-2B-ONNX-OPT");
assert.match(MODEL.revision, /^[0-9a-f]{40}$/);
assert.ok(MODEL_URL_PREFIX.includes("/resolve/" + MODEL.revision + "/"));
assert.ok(MODEL_FILES.every((file) => modelFileUrl(file).startsWith(MODEL_URL_PREFIX)));
assert.ok(!MODEL_FILES.some((file) => file.endsWith("_1")));
assert.ok(MODEL_FILES.includes("onnx/decoder_model_merged_q4f16.onnx_data"));
assert.equal(MODEL_FILES.length, 8);
console.log("model metadata tests: OK");
