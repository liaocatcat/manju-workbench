# 变更记录（Changelog）

本项目从内部开发版整理为公开精简版；公开仓库从 **v0.1.0（2026-12-28）** 开始记录。格式参考 Keep a Changelog。

## [Unreleased] - 2026-12-28

### Added

- **工坊内回答 `ask_user_question`**：DSH 回合中的阻塞式提问会进入工坊 AI 助手 / 悬浮助手的回答卡片（单选、多选、补充回答、跳过、推荐项预选；approval / plan-review 仅显示固定选项）。提交后回合自动继续；已回答记录保留到下一轮用户消息。新增 `POST /api/assistant/questions/answer` 与会话字段 `pending_questions`；timed/continued 提问及非工坊会话仍由 DSH 原 UI 处理。
- **全平台图片全屏查看**：在详情/预览弹窗中双击图片可全屏打开（排除已有 lightbox、链接、按钮等自带交互的图片）；按 Esc、点击空白处或右上角关闭按钮退出。打开时锁定页面滚动并保持键盘焦点在关闭按钮。
- 新增后端测试 `tests/test_assistant_questions.py`（3 项）和插件 mock 的阻塞提问桥接用例。

### Fixed

- **生成内容自动刷新**：项目任务列表在空闲时也按 5 秒轮询（任务进行中仍为 2.5 秒），切回页面时立即同步；页面发现新的已完成任务时也会刷新内容。AI 助手或其它页面启动的资产/关键帧/视频/成片任务完成后，资产与关键帧、视频、总览、成片页无需手动刷新。
- **关键帧卡片删除后不再自动补回**：删除某段的最后一张卡片时记录清除标记，列表刷新不再为该段重建空主卡；卡片可删到 0，之后显式新增卡片或继续生产/生成时仍会按需补卡。新增 `tests/test_keyframe_card_delete.py`。
- ComfyUI 控制台监控在 8188 离线时会每 4 秒调用一次 `netstat`；由于以 pythonw 运行且未隐藏子进程窗口，会出现连续控制台弹窗。已为 `netstat` 调用增加 `CREATE_NO_WINDOW` 并重定向标准流。

## [0.1.0] - 2026-12-28

### 公开版首次发布

- **单一仓库**：平台程序 `app/` + 前端 `web/` + `registry/` starter + `scripts/` + `docs/` + 精简 hermetic 测试；DSH 插件位于 `dsh-plugin/`。
- **许可证**：MIT + NO CLAUDE License（MITNC-1.0，Copyright 2026 liaoyexian）；source-available，非 OSI 认证。
- **公开 starter registry：**
  - 8 个 SFW 画风：`real_a`、`real_b`、`d25_a`–`d25_e`、`anime`；
  - 4 个项目模板：`T-PROJ-REAL-A-DRAMA`、`T-PROJ-25DC-SUSPENSE`、`T-PROJ-ACTION-H3`、`T-PROJ-25DE-STYLE`；
  - 14 个 recipe：image `R-IMG-H3-REAL` / `R-IMG-25D-V1` / `R-IMG-ANIME-V1` / `R-IMG-25DE`；keyframe `R-KF-COMPOSE-QWEN` / `R-KF-COMPOSE-H3`；video `R-VID-NORMAL-TURBO8` / `R-VID-NORMAL-PIKA` / `R-VID-REF2VA` / `R-VID-FL2VA`；finish `FT-STD-HARDSUB` / `FT-CARDS-HARDSUB` / `FT-MUSIC-1.25X` / `FT-RAW`；
  - 5 条规则摘要、16 个中性示例模型/LoRA 条目；不附带模型权重与四视图素材。
- **视频续接（接上段尾帧）**：按段启用；`ref2va` 替换 `<Picture 1>`，`i2va`/`fl2va` 替换首帧（`fl2va` 保留本段关键帧为尾帧）；执行时提取、同批按序、版本切换/删除标下游待重跑、提示词编译对齐、AI 助手上下文注入、批量设置、状态徽标与占位符提示。
- **平台能力**：项目/向导/导入、Combo Studio 与计划校验、剧本/提示词、资产/关键帧卡片、视频/任务队列/取消/重试/批量操作、成片/字幕/1.25×/配乐/交付、无限画布/剪辑台/字幕台/卡片、工作流、知识库、AI 助手桥接、备份/恢复/体检。
- **DSH 插件（`dsh-manju-workbench` 0.2.0）**：60 个 `mw_*` 工具 + `manju-workbench` 运行时技能；Host-only、零依赖；默认连接 `127.0.0.1:8780`，不接触 token；AI 确认闸门与业务确认分离；默认助手模型跟随 DSH 默认。
- **测试**：精简为 hermetic 公开测试集（约 238 项），使用临时目录、FakeComfy、中性模型 fixture；成片相关测试需 `ffmpeg`/`ffprobe` 在 PATH 或显式设置。插件提供 mock 测试（`--real` 需 8780 在线）。
- **文档**：新增 README（含 4 张脱敏演示模式界面截图 `docs/screenshots/`、**AI 助手作用与权限重点章节**）、`docs/ai-assistant.md`、`docs/architecture.md`、`docs/registry.md`、`docs/video-continuity.md`、`docs/batch-operations.md`、`docs/api-overview.md`、`docs/dsh-plugin.md`、`web/README.md`、`registry/README.md`、`dsh-plugin/README.md`、CONTRIBUTING、SECURITY、THIRD_PARTY_NOTICES。
- **安全/脱敏**：
  - 移除私有绝对路径、私有模型/配方/提示词规则、18+ 配方与受限模型名、真实项目/数据库/日志/截图、第三方四视图素材；
  - 18+ 分级改为通用合规闸门（`content_rating` + `adult_consent`），公开 starter 不含 18+ 配方；
  - 演示四视图改为原创中性占位图；
  - 新增/更新永久安全规则：禁止子代理执行删除、删除仅限白名单、默认隔离移动、禁止 `$HOME`/`$env:USERPROFILE` 递归删除。

### 已知限制

- 公开版不包含 tela 执行路径与私有配方；仅 Windows 脚本；模型/ComfyUI/ffmpeg 需自备并配置；不保证与内部完整版 registry 的 recipe 兼容。
- 公开版不保证所有内部功能/规则都与私有版一致；以本仓库代码、测试与文档为准。
