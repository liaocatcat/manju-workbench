# 贡献指南（Contributing）

感谢愿意改进 Manju Workbench。提交前请先阅读本文件与 [LICENSE](LICENSE)。

## 开发环境

- Windows 10/11 为当前主支持平台（PowerShell 脚本）；Python 3.10+、Node.js 18+。
- 本地开发：

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe -c "from app.config import get_settings; get_settings().ensure_dirs()"
cd web; npm install; npm run typecheck; npm run build; cd ..
.\.venv\Scripts\python.exe -m app.main
```

- 测试默认不访问真实 ComfyUI/GPU；成片相关用例需要本机 `ffmpeg`/`ffprobe`（建议带 libass），并确保在 `PATH` 或通过 `FFMPEG`/`FFPROBE` 指定。
- DSH 插件测试见 `dsh-plugin/package.json` 的 `npm test` / `node test/mock-ctx.test.mjs`；`--real` 用例需本机 8780 在线，否则应跳过。

## 提交前检查

```powershell
# 后端（成片测试需要 ffmpeg/ffprobe）
.\.venv\Scripts\python.exe -m pytest tests -q

# 前端
cd web; npm run typecheck; npm run build; cd ..

# 插件（纯 mock）
node --check dsh-plugin/lib/index.js
node --check dsh-plugin/test/mock-ctx.test.mjs
node dsh-plugin/test/mock-ctx.test.mjs
```

- 保持 `app/` 现有 API 形状与错误结构（`{ok,data}` / `{ok:false,error:{code,message,fix,details}}`）兼容，除非在 PR 中明确说明迁移。
- 涉及评估/内容分级/校验的改动，请同步更新 `tests/` 与文档。
- 新增配置优先通过环境变量/`.env.ps1`（已 gitignore），不要把本机绝对路径写进代码或文档。
- 不要提交 `data/`、`projects/`、`logs/`、`exports/`、`evidence/`、`.venv/`、`web/node_modules/`、`web/dist/`、`.env.ps1` 或任何 token/凭据。

## 内容与合规

- 本仓库是 **SFW starter**：请勿在 issue/PR/示例中提交 18+ 配方、受限模型名、18+ 素材、真实用户项目数据或未获授权的第三方图片/视频/四视图素材。
- 新增模型/配方时只提交配置，不要提交模型权重；请确认模型/LoRA/工作流的许可允许你的用途，并在 `provenance`/文档中注明。
- 内容分级闸门（`content_rating`、18+ 同意）是平台通用能力；如扩展相关检测，请使用通用元数据（如 `group: restricted`）而非包含真实受限模型名的硬编码列表。

## 代码风格

- Python：类型标注 + 适度 docstring；行宽约 120；遵循现有模块划分（`app/api`、`app/core`、`app/adapters`、`app/registry`、`app/db`）。
- TypeScript/React：遵循现有文件风格；无新增重型依赖；运行 `npm run typecheck`。
- 提交信息建议使用中文或英文祈使句，说明“做了什么/为什么”；一个 PR 尽量聚焦一个主题。

## 许可与贡献者条款

- 本项目以 **MITNC-1.0（MIT + NO CLAUDE）** 发布；提交贡献即表示你同意你的贡献以同一许可证随项目分发。
- 请确保你提交的代码/文档为你原创或有权按 MITNC-1.0 再许可；不要剥离第三方版权/许可声明。
- 依据 MITNC-1.0，Anthropic, PBC 及其关联方/代理/自动化系统不在授权范围内；贡献者应遵守该限制。

## 安全问题

不要在公开 issue 中披露漏洞或粘贴敏感数据；请按 [SECURITY.md](SECURITY.md) 私下联系维护者。

## 行为准则

保持尊重、建设性与务实；不发布骚扰、歧视、违法或 18+ 内容。维护者有权拒绝不符合许可证/合规/安全要求的贡献。
