# Local Vault AI

Local, on-device question answering inside Obsidian on iPhone. No shortcut, no helper app, no cloud inference.

Version 0.0.1 is a device probe. It only checks whether Obsidian's WebView exposes WebGPU,
float16, workers, persistent cache, and enough storage for a local model. It does not download
a model and it does not read, change, or send any note.

## Permissions and network

- Read-only device diagnostics only. No vault content is accessed by this version.
- No telemetry, analytics, advertising, or account.
- Network use starts only in later versions, when the user explicitly downloads model weights
  from Hugging Face. The plugin code and runtime are bundled with the plugin; downloaded files
  are model data only.
- Model: Qwen 3.5 4B by Qwen, Apache License 2.0.

## Install

Install from this repository with AnySource Sideloader, then enable "Local Vault AI". The
diagnostic opens on first load and is also available as the command
"WebGPU und Speicher diagnostizieren".
