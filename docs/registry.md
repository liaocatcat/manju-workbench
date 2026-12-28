# Registry 指南（SFW Starter）

`registry/` 是工坊的**只读配置层**：模型登记、画风、配方（recipe）、模板（template）、规则摘要与别名。应用启动/请求时由 `app/registry/loader.py` 加载并计算 `fingerprint`；用户自建的 recipe/template 存在 SQLite `templates` 表，不写回 `registry/`。

> 公开仓库自带的是 **SFW starter registry**：只含 SFW 画风/配方/模板与**中性示例模型文件名**。**不包含任何模型权重、四视图参考图、私有提示词规则或 18+ 配方**。要真正出图/出视频，必须把模型文件名改成你本机 ComfyUI 里的实际文件名，并确保对应模型已安装、许可允许你的用途。

更简短的清单与快速步骤见 [`registry/README.md`](../registry/README.md)。

---

## 1. Starter 内容与计数

当前公开 starter 的校验结果：

```text
models=16  styles=8  recipes=14  templates=13  aliases=3  actions=0  rules=5
```

| 类别 | 内容 |
| --- | --- |
| 模型 `models_manual.json` | 16 条示例（扩散模型 / CLIP / VAE / LoRA）；文件名均为中性占位（如 `minimax_h3_ref2va_pruned_int8_convrot.safetensors`、`qwen_image_2.1_base_int8.safetensors`、`moss_image_sft_int8_convrot.safetensors`）。**权重不随仓库分发。** |
| 画风 `styles/` | `real_a`、`real_b`、`d25_a`、`d25_b`、`d25_c`、`d25_d`、`d25_e`、`anime`（全 SFW；`fourview_status: "missing"`、`fourview_assets: []`，不附参考图）。 |
| 图片 recipe | `R-IMG-H3-REAL`（H3 Image 定妆）、`R-IMG-25D-V1`（Qwen 定妆）、`R-IMG-ANIME-V1`（Qwen 日漫）、`R-IMG-25DE`（Moss 定妆）。 |
| 关键帧 recipe | `R-KF-COMPOSE-QWEN`（Qwen Edit）、`R-KF-COMPOSE-H3`（H3 Image Edit）。 |
| 视频 recipe | `R-VID-NORMAL-TURBO8`（Turbo 8 步）、`R-VID-NORMAL-PIKA`（Pika lcm6）、`R-VID-REF2VA`（20 步）、`R-VID-FL2VA`（20 步首尾帧/首帧）。 |
| 成片 recipe | `FT-STD-HARDSUB`（1x + 1.25x 硬字幕）、`FT-CARDS-HARDSUB`（叠加悬浮卡片 + 硬字幕）、`FT-MUSIC-1.25X`（配乐 + 1.25×）、`FT-RAW`（仅 1x，无字幕/无卡片/无配乐）。 |
| 项目模板 | `T-PROJ-REAL-A-DRAMA`、`T-PROJ-25DC-SUSPENSE`、`T-PROJ-ACTION-H3`、`T-PROJ-25DE-STYLE`。 |
| 提示词模板 | `PT-H3-REF2VA-BASE`、`PT-H3-I2VA-BASE`、`PT-H3-FL2VA-BASE`、`PT-H3-ACTION-BASE`、`PT-H3IMAGE-5SECTION`（占位；实际提示词由平台编译器或用户编辑生成）。 |
| 成片模板 | `templates/finish_templates.json`：4 个 `FT-*` 的展示/元数据，与 `recipes/FT-*.json` 对应。 |
| 规则 | `rules/v2_22.json`：公开摘要（C01/C02/C03/C08/C13 标题）；**可执行校验在 `app/core/validator.py`**。 |
| 别名 | `recipes/_aliases.json`：`R-VID-ANY → R-VID-REF2VA`、`R-VID-FL2VA-BASE → R-VID-FL2VA`、`R-KF-QWEN → R-KF-COMPOSE-QWEN`。 |

---

## 2. 目录与加载规则

```text
registry/
├─ README.md
├─ models_manual.json
├─ styles/<style_id>.json
├─ recipes/<recipe_id>.json        # 排除 _aliases.json
│  └─ _aliases.json
├─ templates/
│  ├─ project_templates.json
│  ├─ prompt_templates.json
│  └─ finish_templates.json
├─ rules/<name>.json               # loader 取文件名倒序第一个
└─ actions/*.json                  # 可选；按文件 stem 存入 reg.actions（starter 未附）
```

加载器（`app/registry/loader.py`）对 JSON 形状较宽容：

- **models**：`models_manual.json` 支持 `{"models":[...]}`、`{"items":[...]}`、纯数组、按 id 的 dict、以及按 kind 分组的 dict；条目 id 取 `id` / `file` / `name`。
- **styles / recipes / templates**：支持 `{"styles":[...]}` / `{"recipes":[...]}` / `{"templates":[...]}` 集合，也支持单对象文件（`{"id": ...}`）或按 id 的 dict；templates 还支持按 kind 嵌套（`{"project": [...], "prompt": [...]}`）。
- **rules**：取 `rules/` 下按文件名倒序第一个 JSON。
- **actions**：每个 `actions/*.json` 以 stem 为 key。
- **aliases**：`recipes/_aliases.json` 或顶层 `aliases.json`；值为 canonical id、`{"canonical": ...}` 或旧 id 列表。
- 重复 id 会抛 `RegistryError`；JSON 解析失败也会抛错。
- 加载结果按 `Settings` 缓存；`force=True` 重新读取。`fingerprint` 由参与加载的文件路径 + 内容 SHA-256 聚合得出（前 16 位）。

`registry_dir` 默认是 `<MANJU_HOME>/registry`（默认仓库根 `registry/`），可用 `MANJU_REGISTRY_DIR` 指向别处。

---

## 3. Schema 摘要

### 3.1 模型（`models_manual.json`）

Starter 条目示例：

```json
{
  "id": "minimax_h3_image_pruned_w4a8.safetensors",
  "file": "minimax_h3_image_pruned_w4a8.safetensors",
  "kind": "diffusion_model",
  "family": "h3_image",
  "tasks": ["image"],
  "accelerator_kind": "none",
  "status": "active",
  "available": true,
  "size_gb": 11.69,
  "license": "example config only; model weights are NOT bundled",
  "notes": "Starter example filename — edit registry/models_manual.json ..."
}
```

常用字段：

- `id` / `file`：**recipe 引用模型时逐字使用 `file` 的值**（含子目录/空格/大小写）；`id` 通常与 `file` 相同，便于查找。
- `kind`：`diffusion_model` / `clip` / `vae` / `lora` / `model_patch` / `corrector` / `upscaler` / `latent_upscaler` / `refmod` / `vae_approx`。
- `family`：模型家族（如 `h3`、`h3_image`、`qwen`、`moss` 等；按实际填写）。
- `status`：`active` / `reference` / `candidate` / `experimental` / `risky` / `deprecated` / `missing`；`missing` 应同时 `available: false`，不自动回落。
- `available`：由 `scripts/refresh_models.py` 对照磁盘更新（或手工维护）；运行时 `discovery.py` 还会用实时 `/object_info` + `/models/<kind>` 做差异报告。
- `accelerator_kind`：`none` / `pika` / `turbo` / `fast` / `8turbo` / `8step` / `merged_turbo` 等（用于校验与 builder 选择）。
- LoRA 额外字段：`group`（如 `accel` / `style` / `action`）、`architecture`（如 `h3_video` / `h3_image` / `qwen_image`）、`recommended_strength`、`requires_base_family`、`declared_min_steps`。

### 3.2 画风（`styles/<id>.json`）

```json
{
  "schema_version": 1,
  "styles": [{
    "id": "real_a",
    "name": "真人A · 清冷单特写",
    "prompt_family": "h3image_5section_en",
    "prompt_language": "en",
    "image_preferred": ["R-IMG-H3-REAL"],
    "video_preferred": ["R-VID-NORMAL-TURBO8", "R-VID-NORMAL-PIKA", "R-VID-REF2VA"],
    "image_alternatives": [],
    "video_alternatives": ["R-VID-FL2VA"],
    "sizes": {"portrait": [1760, 2368], "horizontal": [2496, 1664], "fourview": [2368, 1760], "keyframe": [1088, 1920]},
    "fourview_assets": [],
    "fourview_status": "missing",
    "status": "active",
    "content_rating": "sfw",
    "fourview_notes": "公开仓库不附带四视图素材；前端演示模式使用中性占位图。"
  }]
}
```

- `image_preferred` / `video_preferred` 为数组，resolver 取 `[0]`；`*_alternatives` 作为备选。
- `sizes` 给出画幅参考尺寸（竖屏/横屏/四视图/关键帧）；recipe 里也有生成尺寸，二者按层合并。
- `fourview_assets` 是相对仓库/工作区根的可选路径；公开 starter 为空，`fourview_status="missing"`。若你自行添加有权的四视图素材，可填路径并把状态改为 `available`。

### 3.3 Recipe（`recipes/<id>.json`）

统一包裹 `{"schema_version": 1, "recipes": [{...}]}`。公共字段：`id`、`kind`（`image` / `keyframe` / `video` / `finish`）、`name`、`status`、`motion`、`content_rating`、`toolchain`（`comfy` / `ffmpeg`；`tela` 为可选但公开版未实现）、`prompt_template`、`quality_profile`、`provenance`。

**image**（`image` 块）：

- 字段：`engine`、`base`、`alt_base?`、`clip`、`clip_type?`、`vae`、`loras[]`、`steps`、`cfg`、`sampler`、`scheduler`、`size`、`sizes`、`vertical` / `horizontal` / `fourview` / `keyframe`、`lang`、`negative`、`min_mp`、`constraints` 等。
- `engine` 可用：`h3img_t2i` / `qwen_t2i`（别名 `qw_t2i`）/ `moss_t2i` / `zimage_draft` / `flux2_t2i` / `ph3_image_t2i`；编辑轨 `h3img_edit` / `qwen_edit`（用于关键帧或 i2i）。

**keyframe**（`keyframe` 块）：

- 字段：`engine`、`base`、`clip`、`clip_type?`、`vae`、`loras[]`、`steps`、`cfg`、`sampler`、`scheduler`、`size`、`base_role_policy`、`refs_max`、`chars_max`、`keyframe_policy`。
- Starter：`R-KF-COMPOSE-QWEN`（`qwen_edit`）、`R-KF-COMPOSE-H3`（`h3img_edit`）。生成时按参考图顺序使用 `<imageN>`（Qwen）或 `<Picture N>`（H3）。

**video**（`video` 块）：

- 字段：`base`、`base_by_task?`、`clip`、`clip_type`、`vae`、`audio_vae`、`accelerator_kind`、`loras[]`、`style_loras?`、`action_loras?`、`fl2va_loras?`、`steps`、`cfg`、`sampler`、`scheduler`、`shift`、`size`、`vertical`、`size_by_aspect?`、`frames`、`fps`、`mode`、`quality_profile`、`refmod`、`toolchain` 等。
- `mode`：`ref2va` / `i2va` / `fl2va`（`auto`/`continue` 由计划解析）；`size` 必须是 32 倍数且满足最小像素约束（C03/C10）。
- 加速约束：Pika 与 turbo/fast/merged 等加速底模/LoRA 互斥（C01）；加速 LoRA 有最小步数（C02）。Starter 中 `R-VID-NORMAL-PIKA` 与 `R-VID-NORMAL-TURBO8` 分别演示两条路径，不要混用。
- `frames` 用 `"17n+5"` 表示吸附到模型帧网格；实际帧数由时长与 builder 计算。

**finish**（`finish` 块）：

- 字段：`pipeline`（顺序、音频、字幕、配乐、播放倍率、交付等参数）、`templates` 等。
- 公开 starter 的 4 个 `FT-*` 对应 `finish.py` 支持的档位语义：`FT-STD-HARDSUB`、`FT-CARDS-HARDSUB`、`FT-MUSIC-1.25X`、`FT-RAW`。
- 注意：`finish` 块中的部分描述性字段（如某些高级对齐/校验项）是配置说明，实际执行以 `app/core/finish.py` 为准；公开版不做 ASR/静音检测对齐。

### 3.4 模板（`templates/`）

- **project**：`{id, name, kind:"project", status, description, definition:{...}, provenance}`；`definition` 是扁平默认值（`profile`、`content_rating`、`style`、`motion`、`aspect`、`fps`、`segment_seconds`、`mode`、`playback_rate`、`image_recipe`、`video_recipe`、`keyframe_recipe`、`finish_recipe`、`prompt_template`、`toolchain`、`keyframe_policy`、`quality_profile`）。
- **prompt**：`{id, name, kind:"prompt", category, dialect, format, description, ...}`；公开 starter 为占位模板，实际文本由编译器/用户生成。
- **finish**：展示元数据 + `definition.finish_recipe`，与 `recipes/FT-*.json` 保持一致。
- 用户自建模板可存 DB（`POST /api/templates`、`POST /api/templates/import`）；`GET /api/templates/{tid}/export` 导出。

### 3.5 规则与别名

- `rules/v2_22.json`：`{schema_version, version, note, rules:[{id, level, forceable, title}]}`。公开 starter 只列 5 条摘要；完整 C 规则的可执行部分在 `app/core/validator.py`（C01–C14、C16–C18、C22、C23）与 `app/core/prompts.py`（C20）。
- `recipes/_aliases.json`：旧 id → canonical；loader 在查找 style/recipe/template 时支持别名。

---

## 4. 让 starter 在你的机器上跑起来

1. 安装并启动 ComfyUI（默认 `http://127.0.0.1:8188`），确认模型文件在 `ComfyUI/models/<kind>/...` 下。
2. 设置 `COMFY_ROOT` 指向 ComfyUI 根目录（含 `models/`）；如 ComfyUI 不在默认地址，设置 `COMFY_URL`。
3. 编辑 `registry/models_manual.json`：把每个占位 `id`/`file` 改成你的实际文件名；保留/修正 `kind`、`family`、`tasks`、`accelerator_kind`、LoRA 的 `group`/`architecture`/`declared_min_steps`。
4. 编辑 `registry/recipes/*.json`：把 `base` / `alt_base` / `clip` / `vae` / `audio_vae` / `loras[].name` 改成与上一步完全一致的文件名；保持 recipe ID 稳定（项目模板按 ID 引用）。
5. 如需检查磁盘可用性：
   ```powershell
   .\.venv\Scripts\python.exe scripts\refresh_models.py            # 只读对照，不改文件
   .\.venv\Scripts\python.exe scripts\refresh_models.py --write    # 写回 available / last_checked
   .\.venv\Scripts\python.exe scripts\refresh_models.py --comfy-root "D:\ComfyUI"
   ```
6. 校验 registry：
   ```powershell
   .\.venv\Scripts\python.exe scripts\validate_registry.py
   .\.venv\Scripts\python.exe scripts\validate_registry.py --json
   ```
   期望 starter 输出 `OK` 与 `models=16 styles=8 recipes=14 templates=13 aliases=3 actions=0 rules=5`。若你改过模型名，`validate_registry` 会以 warnings 提示引用了未登记/缺失模型（交叉引用校验主要产生 warnings；重复 id/JSON 错误才导致失败）。
7. 重启后端，打开设置页「运行体检」或 `GET /api/doctor`，确认 registry / ComfyUI / ffmpeg 等状态；真实出图前先在 ComfyUI 里确认对应节点与模型可加载。

> 说明：`scripts/validate_registry.py` 只校验 registry 内部结构与交叉引用；它**不会**验证模型权重是否真的存在或能加载。模型可用性以 `refresh_models.py` 与运行时 `discovery` / ComfyUI `/object_info` 为准。缺模型时生成会以结构化错误失败（不会自动换模型）。

---

## 5. 如何新增/修改

### 5.1 新增模型

1. 在 `models_manual.json` 的 `models` 数组追加条目；`file` 必须是 ComfyUI 里实际的文件名（含子目录时按相对 `models/<kind>/` 的路径或文件名，与 builder/ComfyUI 期望一致）。
2. 填对 `kind` 与 `family`；LoRA 填 `group`、`architecture`、`requires_base_family`、`declared_min_steps`（如有）。
3. `available` 初始可填 `true`，随后用 `refresh_models.py --write` 校正。
4. 不要修改已有 `id`/`file` 来“复用”另一个模型；新增条目并在 recipe 中引用。

### 5.2 新增/修改 recipe

1. 先定 canonical ID（`R-IMG-*` / `R-KF-*` / `R-VID-*` / `FT-*`），复制同类 recipe 修改；旧 ID 进 `_aliases.json`。
2. 模型/LoRA 名逐字复制 `models_manual.json` 的 `file`。
3. 保持约束：视频 `size` 为 32 倍数且 ≥0.7MP；Pika 不混 turbo；加速 LoRA 步数不低于声明；`mode` 与 `base` 家族匹配（ref2va 用 ref2va 底模，i2va/fl2va 用 fl2va 底模或对应 builder 支持）。
4. 跑 `validate_registry.py`；再在 ComfyUI 里实测一次图/视频（建议先单段）。
5. 若要让新 recipe 出现在向导/组合里，更新对应 `styles/*.json` 的 `image_preferred`/`video_preferred` 或 `templates/project_templates.json`。

### 5.3 新增画风 / 模板

- 画风：`styles/<id>.json`，包裹 `{"schema_version":1,"styles":[{...}]}`；引用的 recipe 必须存在；如需四视图，添加你有权分发的素材路径并把 `fourview_status` 改为 `available`。
- 项目模板：在 `templates/project_templates.json` 的 `templates` 数组追加；`definition` 为扁平默认值；可复制现有模板改 `style`/recipe/`aspect`/`motion`。
- 提示词模板：`templates/prompt_templates.json`（占位或自定义说明）；`dialect`/`format` 与 recipe/模式匹配。

### 5.4 用户自建 recipe/template（不入 registry）

通过 `POST /api/recipes`、`POST /api/templates`、`POST /api/templates/import` 保存到 SQLite；`GET /api/templates/{tid}/export` 导出。导入会做 schema/缺件/冲突/C 规则/同名检查（见 `routes_core.py` 与 `store.py`）；用户模板不写 `registry/`，也不随备份之外的途径同步。

---

## 6. 许可与责任

- 仓库中的 `registry/` 配置与占位模型名按 **MITNC-1.0** 提供（见根 `LICENSE`）。
- **模型权重、LoRA、ComfyUI 自定义节点、四视图/参考图均不随仓库分发**；它们各自受上游许可证约束（可能禁止商用、限制再分发或要求署名）。使用前请逐项核对：
  - 底模 / CLIP / VAE / LoRA / 加速 LoRA 的许可证与用途限制；
  - 你使用的参考图/四视图/字体（硬字幕使用系统字体，如微软雅黑/SimHei，不随仓库分发）；
  - 生成内容涉及的肖像、版权、平台规则与当地法律。
- 公开 starter 仅含 SFW 配方与示例；如你在本地自行添加 18+ 或其它分级配方，请自行承担合规责任，并注意不要将私有配方/模型名/素材提交到公开仓库（见 [`CONTRIBUTING.md`](../CONTRIBUTING.md)）。
- 本仓库不提供任何模型下载地址或绕过许可的技术手段；`refresh_models.py` 只扫描本地目录。

---

## 7. 常见问题

- **`validate_registry` 报某 recipe 引用未登记模型**：检查 `models_manual.json` 的 `file` 是否与 recipe 中的字符串逐字一致（大小写、子目录、空格、扩展名）。
- **生成时报 `E_MODEL_MISSING` / `E_COMFY_REJECT`**：模型未登记/未在盘/ComfyUI 节点缺失/参数不被工作流接受；先看 `GET /api/doctor`、`scripts/refresh_models.py` 与 ComfyUI 控制台/历史错误。
- **换了模型但前端仍显示旧状态**：重启后端或调用 `POST /api/models/refresh`；registry 有进程内缓存。
- **为什么四视图是空白/占位**：公开仓库不附带参考图；starter 的 `fourview_status` 为 `missing`。可自行添加有权素材，或直接在向导中跳过四视图。
- **为什么 `huang` profile 没有对应配方**：公开 starter 只提供 SFW 配方；`huang` 仅保留 18+ 分级语义与闸门，不附 18+ 配方或素材。
- **tela 配方**：公开版不提供 tela 配方/引擎执行；请使用 `toolchain: "comfy"` 的 recipe。
