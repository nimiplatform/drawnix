# Drawnix 白板

Drawnix 是一款基于 Plait 框架构建的开源一体化无限画布白板，已适配 Nimi Desktop 与 Hosted Web。你可以在画布中自由创作思维导图、流程图、手绘涂鸦、图形、箭头与图片，并借助 Nimi AI 流式生成思维导图、流程图、节点扩写/总结及可选画布插画，将画布归档保存到你的 Nimi PC。

## 快速上手

1. 打开 Drawnix 即可直接进入无限画布开始创作——访客预览（Guest Preview）模式无需登录。使用顶部创作工具栏绘制思维导图（`M`）、形状（`R`、`O`）、箭头（`A`）、文本（`T`）、画笔（`P`），或通过**更多工具**将 Markdown/Mermaid 转换为画布元素。
2. 点击创作工具栏中的 **Nimi AI** 按钮（或打开**应用菜单 -> Nimi AI 画布助手**）：
   - **思维导图**：输入主题或粘贴笔记，或基于画布当前选中的节点进行扩写/总结，流式生成结构化 Markdown 思维导图并实时预览，点击**插入画布**即可通过 Drawnix 原生转换器直接写入画布。
   - **流程图**：用自然语言描述业务流程或系统架构，流式生成 Mermaid 流程图代码并实时预览，一键插入画布。
   - **画布插画（可选）**：输入画面描述，通过可选的 `illustration` 模型槽位生成配图，一键插入到画布或下载为 PNG。
3. 打开**应用菜单 -> Nimi PC 已存画布**，可将当前画布命名保存到 Nimi PC，跨会话浏览、加载或删除已存画布。
4. 随时可通过**应用菜单**将画布导出为 `.drawnix` JSON、PNG 或 SVG。

## 模型与配置

所有 AI 路由与凭证均由你 Nimi PC 上的 Nimi Center 统一管理，Drawnix 不会索要或保存任何第三方模型 API Key。

- **AI 思维导图与流程图生成（`main`，文本 AI 功能必需）**：用于流式生成 Markdown 思维导图、Mermaid 流程图以及画布节点扩写/总结。
- **AI 画布插画（`illustration`，可选）**：用于按需生成配图（`image.generate`）并插入画布。如仅使用文本图表生成，可不配置此槽位。

## 数据与存储说明

- **访客预览（未连接 Nimi 时）**：当前画布内容、工具状态与语言偏好仅通过浏览器本地 `localforage`（IndexedDB / `localStorage`）自动保存，不会自动上传或同步到 Nimi PC。
- **Nimi PC 已存画布（已连接 Nimi 时）**：显式保存画布时会写入当前登录账号对应的 Nimi Runtime 受管存储（`scope.client.storage`）。较小画布直接存入 JSON 存储（`drawnix/v1/boards/<id>.json`）；超过 200 KiB（例如包含内嵌图片的画布）会自动溢出写入 `storage.assets` 并附带 SHA-256 完整性校验与索引（`drawnix/v1/boards-index.json`）。
- **严格的访客草稿隔离**：本地访客画布绝不会在连接 Nimi 后静默合并进账号存档。当你连接 Nimi 且本地存在非空访客画布时，应用会显式提供一次性提示，由你决定是否将该草稿另存至 Nimi PC 或继续留在本地。
- **断开连接、撤销授权或退出登录**：进行中的 AI 文本流与插画生成任务会立即取消，已加载的 Nimi PC 画布列表与缓存会立即清空；离线时界面会明确提示仅本地保留、尚未保存到 Nimi PC。

## 已知限制

- **桌面端与网页端存储分区隔离**：Nimi Desktop（`managed-web`）与 Hosted Web（`web`）使用独立的 Runtime 存储分区。如需在两端或上游 Drawnix 之间迁移画布，请通过**应用菜单**导出/导入 `.drawnix` 文件。
- **前台运行生成任务**：AI 流式图表与插画生成在当前页面会话中运行，可随时手动取消；关闭或刷新页面将中断进行中的任务。
- **Mermaid 语法支持范围**：Drawnix 原生将 Mermaid 流程图、序列图和类图转换为可编辑 Plait 元素；其他图表类型将按 Drawnix 原生转换器能力以图片方式呈现。

## 帮助与源码

- Nimi 适配仓库：https://github.com/nimiplatform/drawnix
- 问题反馈与支持：https://github.com/nimiplatform/drawnix/issues
- 上游 Drawnix 项目（MIT）：https://github.com/plait-board/drawnix
