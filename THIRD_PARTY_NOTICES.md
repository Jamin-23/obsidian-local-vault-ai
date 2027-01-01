# Third-party notices

Local Vault AI bundles the following software and downloads the listed model
data. Their licenses remain in force.

| Component | Version | License | Source |
| --- | --- | --- | --- |
| Transformers.js | 4.3.2 | Apache-2.0 | https://github.com/huggingface/transformers.js |
| ONNX Runtime Web | bundled with Transformers.js 4.3.2 | MIT | https://github.com/microsoft/onnxruntime |
| fflate | 0.8.4 | MIT | https://github.com/101arrowz/fflate |
| Qwen3.5-4B | ONNX-OPT revision `bb072268d0912bdc5cf4f41c8c6f53a03fd68624` | Apache-2.0 | https://huggingface.co/Qwen/Qwen3.5-4B |

License texts for the JavaScript dependencies are in `third-party/`. The Qwen
model weights are not redistributed by this repository. They are downloaded
directly from `onnx-community/Qwen3.5-4B-ONNX-OPT` on explicit user action.
