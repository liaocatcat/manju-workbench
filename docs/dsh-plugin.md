# DSH 插件指南（dsh-manju-workbench）

`dsh-plugin/` 是可选的 **DeepSeek Harness（DSH）Host 插件**：把本机工坊的 HTTP API 包装成 **60 个 `mw_*` 工具**，并注册运行时技能 `manju-workbench`。装上后，任意 DSH 会话都可以用自然语言或工具调用完成建项目、拆段、编译提示词、生成/轮询任务、成片/交付、工作流与创作工作台操作；工坊内的 **AI 助手 / 悬浮助手** 也通过该插件桥接 DSH 会话。

> 工坊**不依赖**插件即可独立运行（浏览器打开 `http://127.0.0.1:8780`）。没有 DSH 时，只是 AI 助手不可用。
> 完整安装细节、60 个工具的逐项说明、排障与验证记录见 [`dsh-plugin/README.md`](../dsh-plugin/README.md)；本页是精简指南。

---

## 1. 要求与特性

| 项 | 说明 |
| --- | --- |
| 适用 DSH | **0.3.0-rc.1+**（`engines.dsh: "^0.3.0-rc.1"`）；Desktop profile（默认 `desktop`）。 |
| 形态 | Host-only：不提供 client 设置页/iframe/composer 按钮；工作台界面直接在浏览器打开。 |
| 依赖 | 零 npm 依赖：仅 Node 内置 `fetch` / `AbortSignal.timeout` / `node:fs`。 |
| 鉴权 | **不读、不发 token**；写请求仅带 `X-Manju-Actor: agent` 审计头；工坊本机无鉴权。 |
| 长任务 | 生成类工具提交即返回 `run_id/job_ids`，用 `mw_jobs_list` / `mw_job_get` 轮询；同步接口只有成片 `POST /finish` 与剪辑渲染 `POST /edit/render`（长超时）。 |
| 技能 | 运行时注册 `manju-workbench` 技能；新会话可直接加载查看使用说明。 |

---

## 2. 安装（推荐方式）

> 不要手改 DSH profile。安装由 DSH 官方 `plugin_manager` 完成；本地目录会被 pnpm `link`，所以源码唯一源就是 `dsh-plugin/`。

### 2.1 安装前备份（可选但建议）

```powershell
cd dsh-plugin
powershell -File .\install.ps1 -Mode Backup
# → 在 profile 下生成 .bak-dsh-manju-<时间戳>\{package.json,cordis.patch.yml,pnpm-lock.yaml,...}
```

`install.ps1` **不会**直接安装插件；它只做 `Check`（默认）/ `Backup` / `Status` / `Rollback` 四件事。若 profile 不在默认位置，传 `-ProfileDir "<profile 目录>"`。

### 2.2 安装（二选一）

1. **在 DSH 会话里用 `plugin_manager`（推荐）**：

   ```text
   plugin_manager action=install_bundle target="<本仓库绝对路径>\dsh-plugin"
   ```

2. **或 DSH 设置 → 插件 → Add plugin**，选择 `dsh-plugin` 目录。

纯 JS、零依赖、无 install 脚本 → 无需 `approvedBuilds`；安装成功返回 `application: applied`（HMR 热加载，通常无需重启 DSH）。

### 2.3 验证

1. `plugin_manager action=list_bundles`：出现 `dsh-manju-workbench`，`enabled=true`；
   `plugin_manager action=list_plugins`：行 `manju-workbench` 为 active。
2. `cordis_inspect`（`platform:"host", provider:"Tool", method:"listTools"`）→ 出现 60 个 `mw_*` 工具。
3. **新开一个 DSH 会话**（旧会话的工具清单在启动时固定）：说「看一下漫剧工坊状态」应调用 `mw_status`；技能目录出现 `manju-workbench`。
4. 工坊页面 → 设置 → 「连接与状态」/「程序性自检」：DSH 在线、双向探针通过（不调用 AI、不创建会话）。

### 2.4 卸载 / 回滚

- **正常卸载**：

  ```text
  plugin_manager action=remove_bundle target=dsh-manju-workbench
  ```

  会移除 bundle 选择与 profile 依赖；`mw_*` 工具与 `manju-workbench` 技能随之消失；工坊 8780 独立运行不受影响。
- **应急回滚**（仅当 `remove_bundle` 失败/异常时）：

  ```powershell
  powershell -File .\install.ps1 -Mode Rollback -BackupPath "<profile>\.bak-dsh-manju-<时间戳>"
  ```

  恢复 profile 清单后**完全退出并重启 DSH**，再用 `list_plugins/list_bundles` 核对。

---

## 3. 配置

`dsh-plugin/cordis.patch.yml` 插入一行（由安装流程应用；不要手改 profile）：

```yaml
- insert:
    - id: manju-workbench
      name: dsh-manju-workbench
      config:
        workbenchUrl: 'http://127.0.0.1:8780'
        workspacePath: ''
```

| 字段 | 说明 |
| --- | --- |
| `workbenchUrl` | 工坊地址，默认 `http://127.0.0.1:8780`；尾斜杠自动剥离；非法值回退默认。 |
| `workspacePath` | 可选，仅用于 `mw_status` 展示；插件通过 HTTP 访问工坊，不直接读写其文件。 |
| `assistantModel` | 可选，工坊 AI 助手会话的默认模型（`{provider, model, reasoningEffort?}`）；留空跟随 DSH 默认。工坊侧仍可按请求覆盖。 |

- 改配置后：`plugin_manager action=set_plugin target=include:manju-workbench enabled=true` 触发重载（或重启 DSH）。
- 工坊若不在 8780，需同时保证工坊 `MANJU_HOST/PORT` 与 `workbenchUrl` 一致；工坊仍应只绑定 `127.0.0.1`。
- 工坊不要求 token；插件不会读取 `data/token.txt`，也不发送 `Authorization`。

---

## 4. 工具概览（60 个 `mw_*`）

约定：成功返回 `{ok:true, ...}`；失败返回 `{ok:false, code, message, fix?, details?}`（后端 `error` 原样透传）。列表类工具默认精简输出，支持 `full:true`。参数为 JSON Schema 对象（`additionalProperties:false`，工具内自校验类型/枚举/范围/未知键）。

| 分组 | 工具（示例/全部） |
| --- | --- |
| 只读 · 系统 / 目录（6） | `mw_status`、`mw_doctor`、`mw_styles_list`、`mw_recipes_list`、`mw_templates_list`、`mw_models_list`。 |
| 只读 · 项目 / 段表 / 计划 / 任务（10） | `mw_projects_list`、`mw_project_get`、`mw_segments_list`、`mw_plan_preview`、`mw_validate`、`mw_assets_list`、`mw_jobs_list`、`mw_job_get`、`mw_queue`、`mw_finish_status`。 |
| 写入 · 项目 / 计划 / 剧本 / 提示词（6） | `mw_project_create`、`mw_project_import`、`mw_switch_apply`、`mw_screenplay_parse`、`mw_prompts_compile`、`mw_prompt_update`。 |
| 写入 · 生产（6） | `mw_assets_generate`、`mw_keyframes_generate`、`mw_video_generate`、`mw_continue`、`mw_job_cancel`、`mw_job_retry`。 |
| 成片 / 交付（2） | `mw_finish_run`、`mw_deliver`。 |
| 工作流（13） | `mw_workflow_list/get/import/generate/patch/weights_update/lora_add/lora_update/lora_delete/run/run_get/run_cancel/runs`。 |
| 创作工作台（16） | 画布 `mw_canvas_get/save/ops`；剪辑 `mw_edit_get/save/ops/render/sources`；字幕 `mw_subtitles_get/save/ops/from_segments/export`；卡片 `mw_cards_get/save/ops`。 |
| 通用兜底（1） | `mw_api_request`：调用任意工坊 `/api/` 相对接口（拒绝外域、`..`、反斜杠等路径穿越）；用于没有专用工具的操作（如删除工作流、导入 SRT），同样遵守 AI 确认闸门。 |

> 合计 60 个。精确参数表、返回说明与示例见 [`dsh-plugin/README.md`](../dsh-plugin/README.md) 的「工具清单」；工具清单以 `dsh-plugin/lib/index.js` 为准。上表按 README 分组列出全部工具名。

---

## 5. AI 授权确认（两层确认）

工坊是本地单用户应用：**你在页面上的操作（owner）不需要额外标记**。插件以 `X-Manju-Actor: agent` 调用；高风险接口（生产/成片/交付/渲染/工作流运行/审批/选择/重试/删除生成内容等）未获授权时返回：

```json
{
  "ok": false,
  "error": {
    "code": "E_AI_CONFIRM_REQUIRED",
    "message": "这个操作需要用户明确确认后才能执行……",
    "fix": "先向用户展示本次操作的对象/数量/影响并取得明确“确认授权 AI 执行”；重试时带 HTTP 头 X-Manju-AI-Confirmed: 1 或查询参数 ai_confirm=1（DSH 工具传 ai_confirm:true）。",
    "details": {"actor": "agent", "requires_user_confirmation": true}
  }
}
```

- AI 必须先停下来，向用户说明**对象、数量、影响**（入队 GPU、覆盖成片、删除生成内容等），得到明确“确认授权 AI 执行”后，才对**本次请求**带 `ai_confirm:true` 重试。
- 授权传递：需要确认的工具 schema 带可选 `ai_confirm:boolean`；插件转成 `X-Manju-AI-Confirmed: 1`；HTTP 也接受 `?ai_confirm=1`；`mw_api_request` 同样支持。
- 授权按**单次请求**生效，每次放行写 `events(type=ai_confirm.used)` 审计事件并记日志；不会变成永久放行。
- `confirm:true`（业务确认：>3 段、覆盖已有成片、18+ 等）与 `ai_confirm:true`（用户授权 AI 执行）是**两层确认**，按各自错误提示分别传，不能互相替代。
- 禁止未确认直接重试、伪造 owner 身份或绕过闸门；未获授权时请向用户说明并等待。

---

## 6. 桥接与 AI 助手原理（简版）

插件在 DSH 的 `webServer` 上注册匿名前缀路由 `/manju-workbench`（仅 loopback）：

- `GET /manju-workbench/api/health`：插件健康/能力（含工具数、桥版本、模型能力）。
- `POST /manju-workbench/api/chat`、`GET/POST /manju-workbench/api/chat/{sessionId}`、`POST .../cancel`：直接通过 DSH `sessionController` 发起/查询/取消助手回合（供桥接使用）。

同时插件主动与工坊协作：

1. **心跳**：每 10s `POST /api/integrations/dsh/hello` 上报 origin、route、版本、模型目录与默认模型；工坊据此显示 DSH 在线并支持「切换助手模型」。
2. **收件箱**：每 1s `GET /api/assistant/inbox` 领取工坊 AI 助手请求，按类型处理：
   - `chat`：创建/复用 DSH 会话并提交 prompt；通过 `follow` 读取思考/文本/工具增量，节流回传 `POST /api/assistant/inbox/progress`；最终 `POST /api/assistant/inbox/result`。
   - `health`：程序性探针回执（不创建会话、不调模型），用于设置页/助手页/`mw_status self_check`。
   - `dsh_history` / `dsh_sessions`：读取/列出 DSH 会话历史，供工坊同步/导入。
   - `cancel` / `poll`：取消或查询回合。
   - `question_answer`：把工坊回答卡片提交的答案交回正在等待的阻塞式 `ask_user_question`；插件只认领工坊启动会话的阻塞式提问，等待期间保持回合存活，其它会话及 timed 提问仍交给 DSH 原 UI。
3. **模型切换**：工坊 `PUT /api/assistant/model` 保存选择；下一条消息带入 `model`，插件调用 `sessionController.selectModel`；`DELETE` 恢复跟随默认。
4. **知识引用**：工坊在 `context.knowledge` 中注入被引用的技能/经验正文；插件把 `context` 序列化进助手提示。
5. **过程展示**：`process`（thinking / tool / text 步骤）随进度合并，完成后保留在消息中；前端可折叠/展开。

更细的协议、字段与排障见 [`dsh-plugin/README.md`](../dsh-plugin/README.md) 与 [`architecture.md`](architecture.md) §4.7、§14。

---

## 7. 测试

插件测试零依赖，使用 mock ctx + mock fetch；`--real` 会对运行中的 `http://127.0.0.1:8780` 做只读冒烟（不触发 GPU）：

```powershell
cd dsh-plugin
node test\mock-ctx.test.mjs                 # mock 测试（不需要工坊/DSH）
node test\mock-ctx.test.mjs --real          # + 真实 8780 只读冒烟（需先启动工坊）
node test\mock-ctx.test.mjs --real --create # + 创建 plugin-smoke-* 项目并验证 preview/compile（不触发 GPU）
```

也可用 `npm test`（等价于 `node test/mock-ctx.test.mjs`）与 `npm run check`（`node --check`）。`--create` 会在工坊里留下 smoke 项目，请按需清理。测试结果写入 `test/last-run.json`（如传 `--report`）。

---

## 8. 排障

| 现象 | 排查 |
| --- | --- |
| 新会话看不到 `mw_*` | 工具清单在会话启动时固定：**新开一个 DSH 会话**；确认 `list_plugins` 中 `manju-workbench` 为 active。 |
| 工具返回工坊不可达/`E_COMFY_OFFLINE` | 先确认工坊 8780 在跑（`http://127.0.0.1:8780/api/health`）；ComfyUI 离线时任务保持排队而非失败，但生成前需启动 8188。 |
| `409 E_AI_CONFIRM_REQUIRED` | 正常闸门：先向用户说明并取得确认，再带 `ai_confirm:true` 重试；不要未确认重试。 |
| 助手显示 DSH 离线 | 确认插件已安装并 active、DSH 在运行、工坊可访问；设置页点「程序性自检」看心跳/探针结果；旧插件可能缺少 `health` 回执，重载插件后再试。 |
| 模型切换无效 | 切换在**下一条消息/新对话**生效；目录为空或离线时如实提示；用 `GET /api/assistant/models` 检查目录。 |
| 卸载后工坊异常 | 工坊独立运行，不受插件卸载影响；检查 8780 是否仍在监听。 |
| 回滚 | 使用 `install.ps1 -Mode Rollback` 后重启 DSH；仍有问题用 `plugin_manager` 手动移除 bundle。 |

---

## 9. 安全边界

- 插件只访问本机 `workbenchUrl`；桥路由匿名且仅 loopback（DSH `webServer` 的匿名前缀路由）——**不要将 DSH/工坊暴露到局域网或公网**。
- 插件不保存/不发送 DSH 凭据或工坊 token；工坊本机无鉴权。
- `mw_api_request` 只接受 `/api/` 相对路径，拒绝外域与路径穿越；但它的能力覆盖全平台，因此高风险操作仍由工坊 AI 确认闸门与插件提示约束。
- 插件运行在 DSH 进程内，拥有 DSH 授予的工具权限；只从本仓库 `dsh-plugin/` 安装可信代码，并遵守根 `LICENSE`（MITNC-1.0，Anthropic/Claude 被排除）。
