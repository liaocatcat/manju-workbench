# 第三方组件与许可说明（Third-Party Notices）

本项目代码与文档以 **MIT + NO CLAUDE License（MITNC-1.0）** 发布（见 [LICENSE](LICENSE)）。MITNC-1.0 仅适用于本项目作者拥有/有权再许可的部分；以下第三方组件、依赖、模型与工具保留各自许可，**不随本仓库分发**（除另有说明）。

## 运行时/开发依赖（由用户通过包管理器安装，不随仓库分发）

| 组件 | 用途 | 许可/说明 |
|---|---|---|
| FastAPI、Starlette、Pydantic、Uvicorn、HTTPX | 后端 HTTP/校验/客户端 | 各自 MIT/BSD 类许可；以安装版本为准 |
| Pillow | 图像处理/占位图/媒体校验 | HPND / MIT-CMU 类许可 |
| openpyxl、Jinja2、python-multipart | 表格/模板/表单上传 | 各自 MIT/BSD 类许可 |
| pytest | 测试（dev） | MIT |
| React、React DOM、Vite、TypeScript、@vitejs/plugin-react | 前端界面/构建 | 各自 MIT/Apache-2.0 等许可（以 `web/package-lock.json` 为准） |

## 外部工具（不随仓库分发，需用户自行安装并遵守其许可）

| 组件 | 说明 |
|---|---|
| **ComfyUI** | 默认运行在 `http://127.0.0.1:8188`；以其仓库许可为准。本项目只通过其 HTTP API 提交/查询工作流。 |
| **FFmpeg / FFprobe** | 成片、硬字幕、1.25×、配乐与交付需要；建议使用带 `libass` 的 GPL 构建。FFmpeg 二进制不随本仓库分发；如分发含 GPL 组件的构建，请遵守 GPL 义务。 |
| **Tela** | 可选外部工具链；公开版未提供配方/执行路径，不随仓库分发。 |
| **DeepSeek Harness（DSH）** | 可选宿主；`dsh-plugin/` 按 DSH Host 插件契约实现。DSH 本体与其插件生态不随本仓库分发，以其许可为准。 |
| **模型 / LoRA / 工作流** | 不随仓库分发。公开 starter 的模型名为中性示例占位；用户需自行获取并按各模型/LoRA/工作流的许可（含商用、署名、禁止再分发等条款）使用。 |

## 素材与演示数据

- `web/public/demo/fourviews/*.jpg`：由 `web/scripts/gen_demo_placeholders.py` 生成的**原创中性渐变占位图**（风格代码/名称/“占位图”文字），不含人物、照片、第三方画风参考或受版权保护素材；随项目以 MITNC-1.0 分发。
- `tests/fixtures/media/*`：测试用的合成 PNG/MP4（由本地 ffmpeg/Pillow 生成的小尺寸样例），随项目以 MITNC-1.0 分发；用于 hermetic 测试。
- `docs/` 中的架构/接口/流程说明为本项目原创文档；不包含真实用户项目、截图或私有素材。

## 许可证说明

- **MITNC-1.0**（MIT + NO CLAUDE）：允许除 Excluded Party 外的任何人免费使用/修改/分发/再许可/销售；Anthropic, PBC 及其关联方/代理/自动化系统被排除（详见 [LICENSE](LICENSE) 第 2 节）。这是 **source-available** 许可证，不是 OSI 认证的开源许可证。
- 上游参考：<https://github.com/the-shop/mitnc>（MITNC-1.0 已冻结；上游同时提供行为导向的 MITNC-1.1）。本项目按作者要求采用 **MITNC-1.0**。
- 若你分发本项目或其衍生作品，请保留 [LICENSE](LICENSE) 全文、版权声明与第 2 节，并遵守所有第三方组件/模型的许可。
- 本项目与 DeepSeek、ComfyUI、FFmpeg、Anthropic 等组织无隶属或背书关系；文中提及的商标/名称归各自权利人所有。

*本文件为许可告知，不构成法律意见；如有疑问请咨询专业律师。*
