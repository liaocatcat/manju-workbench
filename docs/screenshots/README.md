# 平台界面截图

本目录是公开版 README 使用的界面截图，拍摄自**公开版前端 + 离线演示模式**（静态托管 `web/dist`，不连接后端）：

- 数据来自 `web/src/api/demoData.ts` 的 SFW 演示项目（`暮色档案` / `雨夜便利店` / `潮汐来信`）与公开 starter 模板；
- 界面中的「演示」/「E_DEMO」徽标表示当前后端不可用、展示本地演示数据；
- 四视图与缩略图为 `web/public/demo/fourviews/` 下的原创中性占位图；
- **不含**真实用户项目、私有配方/提示词规则、真实模型名/权重、私有截图或第三方画风素材。

| 文件 | 页面 |
|---|---|
| `manju-home.png` | 项目列表（演示模式） |
| `manju-overview.png` | 项目总览（阶段卡 / 下一步 / 段表） |
| `manju-combo.png` | Combo Studio（组合、校验、影响预览） |
| `manju-new-project.png` | 新建项目向导 |

重新生成方式（可选）：启动静态服务托管 `web/dist`、使 `/api/*` 返回 5xx 进入演示模式，用 Chrome headless 按 1440×1000 截图；或启动真实后端后按需截取你自己的项目（请先脱敏）。
