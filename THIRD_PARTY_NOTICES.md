# Third-party notices

Local Vault AI bundles the following software and downloads the listed model
data. Their licenses remain in force.

| Component | Version | License | Source |
| --- | --- | --- | --- |
| Transformers.js | 4.3.2 | Apache-2.0 | https://github.com/huggingface/transformers.js |
| ONNX Runtime Web | bundled with Transformers.js 4.3.2 | MIT | https://github.com/microsoft/onnxruntime |
| fflate | 0.8.4 | MIT | https://github.com/101arrowz/fflate |
| Qwen3-0.6B | ONNX-OPT revision `4799e655597b49210adb5c1ebe5b9d3bd04005a0` | Apache-2.0 | https://huggingface.co/Qwen/Qwen3-0.6B |

License texts for the JavaScript dependencies are in `third-party/`. The Qwen
model weights are not redistributed by this repository. They are downloaded
directly from `onnx-community/Qwen3-0.6B-ONNX-OPT` on explicit user action.
