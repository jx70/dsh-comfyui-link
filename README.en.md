# dsh-comfyui-link

[![CI](https://github.com/jx70/dsh-comfyui-link/actions/workflows/ci.yml/badge.svg)](https://github.com/jx70/dsh-comfyui-link/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](https://nodejs.org)
[![dsh](https://img.shields.io/badge/dsh-%3E%3D0.2.0--rc.1-blueviolet.svg)](https://github.com/deepseek-ai/deepseek-harness)

Let [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) drive your own ComfyUI: write prompts, submit jobs, and pull images back so the model can see them; also review-gate, upscale, analyze workflows, and learn/reuse workflow knowledge over time.

> 中文: [README.md](./README.md)

## Features

- **22 tools** (including 6 LoRA tools from the embedded lora-download skill) covering status → capability discovery → workflow recommend/validate/repair → generate → fetch → review → upscale → workflow analysis → prompt compilation → workflow knowledge learning; no ComfyUI HTTP API knowledge needed.
- **Capability discovery**: `comfy_capabilities` maps a task to the machine's real models and nodes, so the agent stops reaching for Python/rembg from world knowledge.
- **Smart workflow engine**: `comfy_workflow_recommend` → `comfy_workflow_validate` → `comfy_workflow_repair` (adds output node / default / removes broken links; never changes node types or link semantics).
- **Prompt Compiler**: `comfy_prompt` compiles natural language into structured requirements + positive/negative prompts + conflict detection + versioning, preserving quoted intent; `comfy_run` does not auto-compile by default.
- **Review loop**: `comfy_review` scores across 8 dimensions and redraws until satisfied; a reference image checks character fidelity (scores are advisory).
- **Draw mode** + **LoRA prompt documents** + **ComfyUI conversation view** (node graph, edit-and-resubmit, image → workflow lookup).
- **Models page** (4th sub-tab of the conversation ComfyUI view): fixed 14 categories with counts on the left, a card grid in the middle, a detail drawer on the right. Every local model is hashed (full SHA256) and looked up on Civitai by-hash for cover / base model / trigger words / examples (NSFW images shown sharp). Diffusion models get a VAE / text-encoder pairing from the architecture rules (checkpoints show "bundled"; unprofiled ones like Anima / Krea 2 stay empty for the user to pick from local files); **Apply this pairing** writes `draw.vae` / `draw.clip` / `draw.clipType`.
- **LoRA / generation-model fit gate**: checks Civitai base model → architecture family before submission and blocks a known mismatch; unresolved cases pass with a note. The workflow view's LoRA dropdown lists only fitting LoRAs, `lora:"auto"` filters out unfit candidates first, and `comfy_workflow_validate` uses the same verdict.
- **Unified job management**: a Job Manager tracks state / concurrency cap / retry; terminal states are immutable.
- **No host internals**: `lib/*.mjs` uses only Node's built-in `fetch`/`node:crypto`/`node:test` and runs standalone.

## Tools

| Tool | What it does |
| --- | --- |
| `comfy_status` | Alive?, VRAM, queue, recent jobs |
| `comfy_models` | Model files; leads with current draw config, loras carry character aliases |
| `comfy_capabilities` | Reverse-lookup local capabilities and nodes by task |
| `comfy_node` | Node class inputs/defaults/ranges; also accepts a keyword to list candidates |
| `comfy_run` | Submit: `template` txt2img / `img2img` / `graph` with your own workflow |
| `comfy_result` | Wait for the job and return the image plus its path, optional `save_to` |
| `comfy_control` | Cancel / interrupt / clear queue / free VRAM |
| `comfy_review` | Review-and-regenerate; `reference_prompt_id` compares character fidelity |
| `comfy_upscale` | Algorithmic upscale (lanczos by default) |
| `comfy_lora_doc` | Inspect prompt docs: score table, chosen tag and negative sections |
| `comfy_inspect` | Workflow analysis: nodes / links / editable params / diagnostics |
| `comfy_learn` | Workflow knowledge base: `learn`/`recall`/`list`/`get`/`feedback` |
| `comfy_workflow_recommend` | Recommend workflows by need (task type + knowledge recall + history) |
| `comfy_workflow_validate` | Workflow compatibility precheck (structure + model/LoRA/VAE deps) |
| `comfy_workflow_repair` | Conservative repair (add output node / default / remove broken links) |
| `comfy_prompt` | Natural language → structured requirement + prompts + conflict detection + version |
| `comfy_lora_scan` | Scan LoRA folders → JSONL inventory with SHA256 and safetensors metadata (embedded lora-download) |
| `comfy_lora_lookup` | Look up hashes on Civitai for model name / trigger words / base model / model id |
| `comfy_lora_classify` | Classify into base model + tool / style / character; writes decisions.json and review.json |
| `comfy_lora_inventory` | decisions.json → LoRA inventory Excel (requires openpyxl) |
| `comfy_lora_download` | Dedupe + download + SHA256 verify (partial files removed on mismatch) |
| `comfy_lora_archive` | Archive by base model / class, isolate duplicate copies (dry-run by default) |

## Requirements

- A running ComfyUI (defaults to `http://127.0.0.1:8188`)
- DSH `>= 0.2.0-rc.1`, Node `>= 22`
- The built-in template supports two layouts: a `diffusion_models` model uses the trio (`UNETLoader + CLIPLoader + VAELoader`, needs one file each in `text_encoders` / `vae`); a `checkpoints` bundle uses `CheckpointLoaderSimple` and needs only one file.
- The 6 embedded `comfy_lora_*` tools need a local Python (`python` / `py` / `python3`), and `comfy_lora_inventory` also needs `openpyxl`; the models page itself does not need Python.

## Install

```bash
dsh plugin --profile web add dsh-comfyui-link          # npm (recommended)
dsh plugin --profile web add github:jx70/dsh-comfyui-link   # latest code
dsh plugin --profile web add link:/path/to/dsh-comfyui-link             # local dev
```

Restart DSH afterwards: the new-session mode menu should show Draw mode, and Settings → ComfyUI Bridge should list vision models. Uninstall with `remove`.

## Usage

Easiest inside a **draw mode** session (model and LoRA controls sit left of the input box); other modes work too but need an explicit `unet` and cannot use LoRA.

Both the generation model and the LoRA toggle are **per session** (k129 / k142): whatever you pick in the controls left of the input box belongs to that session alone, is not inherited by other sessions, and there is no global default or "make this global" switch. Both are stored in `<DSH_HOME>/comfyui-link/draw-scope.json`: a new session starts with the model at "Auto (default model)" and LoRA **on**. Precedence: this session's pick > `unet` passed to `comfy_run` > first entry under `diffusion_models`.

| Want | Say | Path |
| --- | --- | --- |
| Generate | "a little robot by a rainy window, warm desk lamp, 832×832, 24 steps" | `comfy_run` → `comfy_result` |
| Review | "draw Shinobu, then have the review model check fidelity and redraw if it misses" | `comfy_review` (enable review in settings) |
| img2img | "repaint that one with a seaside background, denoise 0.5" | `comfy_run` `mode="img2img"` (enable the switch) |
| LoRA | "draw a portrait with my_style, strength 0.8" | `comfy_run` + `lora` (turn LoRA on) |
| Upscale | "upscale that to 2048×2048" | `comfy_upscale` (enable the switch) |
| Own workflow | Paste an API-format JSON export | `comfy_run` `mode="graph"`, no switches involved |

## Settings page

DSH Settings → ComfyUI Bridge. Edits collect as a draft; **Save** writes them to the profile and takes effect without a restart.

| Group | Field | Default | Notes |
| --- | --- | --- | --- |
| Review | `enabled` | off | Master switch for review-and-regenerate |
| | `provider` / `model` | empty | Vision model (dropdown lists only image-capable ones); empty follows the session model |
| | `maxAttempts` | 1 | Redraws allowed (1–5) |
| Switches | `img2img.enabled` | off | Blocks `mode="img2img"` when off |
| | `upscale.enabled` | off | Blocks `comfy_upscale` when off |
| Output | `dir` | empty | Copy destination; empty keeps images in ComfyUI's own output. Picker button only, no text input |
| LoRA docs | `dir` | empty | Prompt document folder; empty reads nothing |
| | `maxChars` | 10000 | Max characters merged per doc (prompt must not exceed 10,000 characters) |
| Civitai | `proxy` | empty | HTTP proxy used when the models page looks up Civitai (e.g. `http://127.0.0.1:<PORT>`); empty = direct |

The generation model is not a settings-page item: each session picks its own in the dropdown left of the input box, stored in `<DSH_HOME>/comfyui-link/draw-scope.json`; empty means auto (first under `diffusion_models`).

Switches ship off on purpose: install and generate immediately, opt in to the rest. `save_to` overrides per call; existing files get a `-1` / `-2` suffix instead of being overwritten.

## LoRA prompt documents

Drop `.md` / `.txt` character notes into one folder and select it in settings. When a LoRA is used, the plugin scores each doc and merges **only its tag section into `prompt` and its "negative:" section into `negative`** — prose never reaches the prompt. Outfits are picked as sets; `lora:"auto"` attaches only on a unique character-name hit; no `lora`, no reading. Call `comfy_lora_doc` to preview.

## Workflow knowledge base (comfy_learn)

Analyzed workflows are accumulated for the long term, retrieved by need, and refined with real run evidence. Stored at `<ComfyUI output>/_dsh_meta/workflow-knowledge/`, survives restarts. Five `action`s: `learn` / `recall` / `list` / `get` (with `include_graph`) / `feedback` (append-only). `store_graph` defaults to false; execution status and quality assessment are tracked separately; re-check local dependencies before running even on a recall hit.

## Configuration

Static values come from the bundled `cordis.patch.yml`. To change the address, override the same block in the profile's `cordis.patch.yml`:

```yaml
- id: comfyui
  config:
    baseUrl: 'http://192.168.1.9:8188'
```

Other options: `timeoutMs` (20000), `pollMs` (2500), `maxWaitSeconds` (900), `outputRoot` (empty auto-detects), `maxConcurrent` (default 2), `maxRetries` (default 0, retries require authorization). These six keys are not in the schema and invisible in settings; they merge via `{...DEFAULTS, ...config}`.

## template model compatibility

`comfy_run mode="template"` loads a `diffusion_models` model with the trio (requiring one file each in `text_encoders` / `vae`); a `checkpoints` bundle uses `CheckpointLoaderSimple` and needs no companion encoder/VAE.

**Key rule: when you explicitly select a generation model (in the draw controls, or by passing `unet` to `comfy_run`), the plugin enters strict mode — if it cannot infer the model family from the filename (one of `flux` / `sd3` / `sdxl` / `sd15` / `hunyuan` / `cascade`) and no `clipType` is given, it refuses and never falls back to the first model or guesses the type.** This is intentional (avoids "unrecognized yet mis-paired encoder").

Three fixes (pick one):

1. **Pick a recognizable model or "auto"**: in the draw controls, choose a model whose filename carries a family keyword (e.g. `fake-illustrious-sdxl.safetensors`), or choose "auto" to use the first `diffusion_models` model (auto-selection does not trigger strict mode; it falls back to the first with a warning).
2. **Specify clipType / clip / vae explicitly**: pass `clipType` (e.g. `sdxl`), `clip`, `vae` to `comfy_run`, or pin them in the `draw` block of the profile's `cordis.patch.yml`.
3. **Use graph mode**: `comfy_run mode="graph"` with an API workflow that carries its own `CheckpointLoaderSimple` bundle — no family inference involved.

`template` vs `graph`: `template` builds the built-in txt2img/img2img workflow for you, subject to the switches (img2img/LoRA) and strict-mode rules; `graph` submits your API-format JSON verbatim, with no automatic model/prompt-doc filling — everything is exactly as you provided it.

**Recognizing an architecture is not knowing its companion dependencies**: `comfy_models` now labels model architecture with a unified detector (`flux` / `sd3` / `sdxl` / `sd15` / `hunyuan` / `cascade` / `anima` / `krea`; `unknown` when unrecognized). Knowing the architecture does not mean knowing its text encoder / VAE — `anima` / `krea` are "recognized model, no known companion rule", so the plugin never auto-binds a `qwen_image` encoder or VAE; specify `clipType` / `clip` / `vae` yourself or use a checkpoint bundle / `graph` mode. Capability labels (`text-to-image`, etc.; purpose only) and architecture detection are separate and never infer each other. This read-only labeling can be disabled with `DSH_COMFYUI_MODEL_ENGINE=off`.

## Known limits

- Verified against ComfyUI 0.30.2; older builds may 404 on `comfy_control`'s `cancel` while `interrupt` still works.
- Upscaling is algorithmic (`ImageScale`), no ESRGAN-style models; use graph mode for AI upscaling.
- Generation is a synchronous wait: `comfy_result` polls up to `maxWaitSeconds`. A timeout never loses the job — call again.
- The settings page and the draw controls are Web UI. Under plain CLI the tools work but switches cannot be changed (write them in `cordis.patch.yml`).
- **Job Manager concurrency cap is not enabled by default**: `maxConcurrent` (default 2) only applies when `enforceLimit` is explicitly set; the main submit path does not block queued jobs by default, so the ComfyUI queue is authoritative.
- **Job Manager cross-session restore is not wired**: job state is registered/synced in-process; after a DSH restart it is not auto-restored from persisted index (`restore()` exists but is not called at startup).
- Model-family recognition is filename + local `object_info` based; low `confidence` is reported as "not verified on this machine" instead of being asserted as fact.
- **Generation evidence is created only after real result confirmation**: `comfy_result` checks ComfyUI History execution status and the output image's path/format/fingerprint before creating generation evidence. If real model/parameter context cannot be recovered it reports "generation evidence: not created" explicitly, without changing the image itself. Evidence carries a scope (dimensions / loading path / batch) that invalidates it when conditions change; history is retained. Static validation (`comfy_workflow_validate`) and successful submission (`comfy_run`) are not generation success.

## Development

```bash
npm test              # unit tests, no ComfyUI needed
npm run smoke         # fake-ctx smoke
npm run e2e           # end to end: submit → fetch → validate image blocks
npm run probe:features # real generation: template / img2img / LoRA / upscale
```

Design rationale lives in [docs/DESIGN.md](./docs/DESIGN.md); pitfalls and env vars in [docs/DEVELOPMENT.md](./docs/DEVELOPMENT.md).

## License

[MIT](./LICENSE) · changes in [CHANGELOG.md](./CHANGELOG.md)
