# Manju Workbench · Starter Registry

This directory is a **SFW starter registry** for Manju Workbench. It is loaded read-only by `app/registry/loader.py`; user-created templates live in SQLite.

> **Model weights are NOT included.** All model filenames here are neutral example placeholders. Edit `models_manual.json` and the `base` / `clip` / `vae` / `loras` fields in `recipes/*.json` to match the files in your local ComfyUI installation. The starter intentionally contains only SFW styles/recipes/templates; add your own recipes for other content ratings under your own responsibility and applicable law.

## Layout

```text
registry/
├── models_manual.json          # 16 example model/LoRA entries (neutral placeholder filenames)
├── styles/                     # 8 SFW styles: real_a, real_b, d25_a–d25_e, anime
├── recipes/                    # 14 recipes:
│                               #   image:   R-IMG-H3-REAL, R-IMG-25D-V1, R-IMG-ANIME-V1, R-IMG-25DE
│                               #   keyframe:R-KF-COMPOSE-QWEN, R-KF-COMPOSE-H3
│                               #   video:   R-VID-NORMAL-TURBO8, R-VID-NORMAL-PIKA, R-VID-REF2VA, R-VID-FL2VA
│                               #   finish:  FT-STD-HARDSUB, FT-CARDS-HARDSUB, FT-MUSIC-1.25X, FT-RAW
│                               #   _aliases.json: a few friendly alias mappings
├── templates/
│   ├── project_templates.json  # T-PROJ-REAL-A-DRAMA, T-PROJ-25DC-SUSPENSE, T-PROJ-ACTION-H3, T-PROJ-25DE-STYLE
│   ├── prompt_templates.json   # PT-H3-REF2VA-BASE, PT-H3-I2VA-BASE, PT-H3-FL2VA-BASE, PT-H3-ACTION-BASE, PT-H3IMAGE-5SECTION (placeholders)
│   └── finish_templates.json   # metadata for the 4 finish recipes
└── rules/
    └── v2_22.json              # public summary of key checks (executable checks live in app/core/validator.py)
```

## Validate

```powershell
.\.venv\Scripts\python.exe scripts\validate_registry.py
```

Expected on the shipped starter: `counts: models=16 styles=8 recipes=14 templates=13 aliases=3 actions=0 rules=5` and `OK`.

## Make it run on your machine

1. Put your models under ComfyUI's model directories and set `COMFY_ROOT` (or `MANJU_COMFY_ROOT`) to your ComfyUI root; set `COMFY_URL` if it is not `http://127.0.0.1:8188`.
2. Edit `models_manual.json`: replace each placeholder `id`/`file` with the actual filename (and keep `kind`, `family`, `tasks`, `accelerator_kind` accurate).
3. Edit `recipes/*.json`: update `base` / `alt_base` / `clip` / `vae` / `audio_vae` / `loras[].name` to the same filenames. Keep recipe IDs stable if you use the bundled project templates.
4. Run `scripts/refresh_models.py` (optional) to check availability, then `scripts/validate_registry.py`.
5. Restart the backend; open **Settings → 运行体检** and confirm ComfyUI/registry are healthy.

## Adding a recipe

- Copy an existing JSON in `recipes/` and keep the wrapper `{"schema_version": 1, "recipes": [{...}]}`.
- Keep IDs stable (`R-IMG-*`, `R-KF-*`, `R-VID-*`, `FT-*`). Old IDs can be mapped in `recipes/_aliases.json`.
- `image` recipes are used for asset portraits/fourviews; `keyframe` recipes for segment keyframes; `video` recipes for clip generation; `finish` recipes for ffmpeg finishing.
- Video recipes choose a base model family (`minimax_h3_ref2va_*` for ref2va, `minimax_h3_fl2va_*` for i2va/fl2va) and, if applicable, accelerator LoRAs (`pika_h3_flex...`, `minimax_h3_ref2v_turbo_8step...`). Do not mix Pika with a turbo/merged base (validator C01).
- For 接上段尾帧 (video continuity), pair `ref2va` segments with a ref2va recipe and `i2va`/`fl2va` segments with `R-VID-FL2VA` (or another fl2va-base recipe). See `docs/video-continuity.md`.

## Adding a style or template

- Styles live in `styles/<id>.json` with `{"schema_version": 1, "styles": [{...}]}`. Reference only recipes that exist.
- Project templates live in `templates/project_templates.json`; `definition` is a flat defaults map (`style`, `image_recipe`, `video_recipe`, `keyframe_recipe`, `finish_recipe`, `mode`, `motion`, `aspect`, …).
- `fourview_assets` in this starter are empty and `fourview_status` is `"missing"` — no reference images are redistributed. Add your own paths if you have the rights to those images.

## Rules & content rating

The starter only ships SFW styles/recipes. The backend still supports generic `content_rating` (`sfw` / `adult` / `mixed`) and 18+ consent gates; if you add 18+ recipes locally, you are responsible for compliance with your local laws and the licenses of the models/LoRAs you use. The public repository does not include any 18+ recipes, model names, or media.

See `docs/registry.md` for more detail.
