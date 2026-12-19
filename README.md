# White for DSH

把 DS-WHITE 的聊天前端作为整页面板嵌进 DeepSeek Harness（DSH）的侧栏。  
左栏入口显示 **White for DSH**，图标取自 White 的手写签名。

> 社区插件，不是 DeepSeek 官方发布。

## 功能

- 保留 DS-WHITE 的对话界面、会话列表与本地历史。
- **模型来自 DSH**：模型列表和默认模型跟随 DSH 当前默认 provider / model；其他 provider 通过 DSH 的 `ctx.llm.stream` 调用，密钥和端点由 DSH 管理，浏览器里只有占位 key。
- **深度思考**：非 raw 通路把开关映射到 DSH 的 `reasoningEffort`。关闭时传 `off`，开启时用当前/模型默认的启用档（例如 `deepseek-flash` 的 `high`）；模型必须同时支持 `off` 和一个启用档才显示开关。
- **四套主题色**（来自 GM-WHITE）：深海 `ocean`、暮色 `seoul`、银盐 `silver`、雪松 `nordic`。
- **外观个性化**：可上传本机背景图（png / jpeg / webp / gif，≤ 20 MB），并单独调节背景图、气泡、输入框的背景透明度。字体大小、透明度共用一个实时预览。
- 图片输入会通过 DSH attachment 传给能接收图片的模型。

## 环境

本版本在 **DSH Desktop 0.3.0-rc.4（Windows）** 上测试。

## 安装

在 DSH 的 **插件管理 → 添加插件** 中选择本仓库（本地目录或 Git URL），启用后从左侧栏打开 **White for DSH**。

本包声明为 DSH bundle，无需手动改 profile；入口为 `white-for-dsh`。

### 从插件索引搜索

本仓库同时提供一个 DSH 插件索引：

`https://christinemal721-spec.github.io/white-for-dsh/index.json`

在 **插件 → 发现** 里点击「添加索引源」（或索引菜单里的「管理索引源…」）添加这个地址，然后搜索 `white` 或 `White for DSH` 即可找到本插件。当前索引中 `1.0.16` 的安装来源是 npm 包 `white-for-dsh`（该 npm 版本发布后安装才会成功）。

## 模型与配置

- 默认走 **DSH 通路**：Host 用 `ctx.agentDefaultModel.currentSelection()` 和 `ctx.llm.listModels()` 取模型，再调用 `ctx.llm.stream()`。模型面板只列 DSH 默认 provider 的模型；要换 provider，先在 DSH 的模型选择器里切换。
- 可选的 **raw 通路**只用于“DSH 默认 provider 恰好等于这里配置的 OpenAI 兼容端点”的情况。在 `cordis.patch.yml` 的 `white-for-dsh` 行下配置：

```yaml
config:
  provider: qwen-token-plan-individual-cn
  baseURL: https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1
  apiKeyEnv: QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY
  defaultModel: deepseek-v4.1-flash-1017
```

- `apiKeyEnv` 是 DSH 的凭据引用名，不是密钥本身。不配置时直接使用 DSH 默认通路。

## 数据与隐私

- 对话、附件、草稿和 White 的设置存在 White 前端的本地浏览器存储里（Electron 用户数据目录下的 IndexedDB / localStorage，前缀 `chat-demo:`）；**不写入 DSH Session 日志**。
- 背景图以 Blob 存在同一个本地 IndexedDB 中，不上传；气泡、输入框、背景图透明度存在 localStorage。
- 真实 API key 留在 DSH 的凭据存储里；嵌入前端只持有占位值。
- 手动导出的 ZIP 包含完整对话、思考内容和图片原件，**请自行保管**；导出不包含 API Key，也不会自动生成备份。
- 本插件本身不发送额外遥测。

## 当前限制

- 只列 DSH 默认 provider 的模型，没有内置 provider 选择器。
- 只使用 `ctx.llm.stream`，不进入 DSH 的 agent loop、不读写 DSH Session 日志、不使用 DSH tools。
- 嵌入版不启用联网搜索、余额查询、语音输入、朗读、首次使用说明、版本更新提示和 PWA 服务。
- 图片只支持 data URL，文档附件不转发；模型是否接受图片取决于 DSH 的模型能力。
- 深度思考是二态开关（关 = `off`，开 = 当前启用档或模型默认启用档）；中间档位由 DSH 的模型选择器管理。
- 导出的 ZIP 是 DS-WHITE 自己的历史格式，不是 DSH 原生会话文件；目前也不接受 DSH 日志或 DeepSeek 官网导出。
- 本地对话不加密，也不随 ZIP 自动备份；请把导出的备份文件放在你信任的位置。

## 来源

- 前端来自 [christinemal721-spec/DS-WHITE](https://github.com/christinemal721-spec/DS-WHITE)，基于提交 `90ddbb4fd4ade5620be04dde8afdd31f8729e0c3`。
- 四套主题色取自 [christinemal721-spec/GM-WHITE](https://github.com/christinemal721-spec/GM-WHITE)。
- DSH 插件桥接、适配与外观改动由 Christine 维护。

## 许可

MIT。第三方归属与许可文本见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。
