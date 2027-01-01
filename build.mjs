import esbuild from "esbuild";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const root = path.dirname(fileURLToPath(import.meta.url));
process.chdir(root);
const production = process.argv[2] === "production";

fs.mkdirSync(".build", { recursive: true });

const wasmPath = path.join(
  root,
  "node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.wasm",
);
const factoryPath = path.join(
  root,
  "node_modules/@huggingface/transformers/dist/ort-wasm-simd-threaded.jsep.mjs",
);

const wasm = fs.readFileSync(wasmPath);
const wasmGzip = gzipSync(wasm, { level: 9 });
fs.writeFileSync(".build/ort-wasm-simd-threaded.jsep.wasm.gz", wasmGzip);
fs.writeFileSync(".build/ort-wasm-simd-threaded.jsep.mjs.txt", fs.readFileSync(factoryPath));
console.log(
  `WebGPU wasm: ${(wasm.length / 1048576).toFixed(1)} MB -> ${(wasmGzip.length / 1048576).toFixed(1)} MB gzip`,
);

await esbuild.build({
  entryPoints: ["src/worker.mjs"],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2022",
  minify: production,
  outfile: ".build/worker.js",
  loader: { ".gz": "binary", ".txt": "text" },
  logLevel: "warning",
});
fs.copyFileSync(".build/worker.js", ".build/worker-source.txt");
console.log(`Worker source: ${(fs.statSync(".build/worker.js").size / 1048576).toFixed(1)} MB`);

await esbuild.build({
  entryPoints: ["src/main.mjs"],
  bundle: true,
  format: "cjs",
  platform: "browser",
  target: "es2022",
  external: ["obsidian"],
  loader: { ".txt": "text" },
  minify: production,
  outfile: "main.js",
  logLevel: "warning",
  banner: {
    js: "/* Local Vault AI: local WebGPU question answering for Obsidian. Source: https://github.com/Jamin-23/obsidian-local-vault-ai */",
  },
});
console.log(`main.js: ${(fs.statSync("main.js").size / 1048576).toFixed(1)} MB`);

const manifest = JSON.parse(fs.readFileSync("manifest.json", "utf8"));
const packageJson = JSON.parse(fs.readFileSync("package.json", "utf8"));
if (manifest.version !== packageJson.version) {
  throw new Error("manifest.json and package.json versions differ");
}
if (manifest.id !== "local-vault-ai") throw new Error("Unexpected plugin id");
const hash = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const sums = ["main.js", "manifest.json", "styles.css"]
  .map((file) => `${hash(file)}  ${file}`)
  .join("\n");
fs.writeFileSync("checksums.sha256", sums + "\n");
console.log(`Built version ${manifest.version}; checksums.sha256 written.`);
