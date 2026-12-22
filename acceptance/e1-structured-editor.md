# E1 验收：结构化请求编辑

日期：2026-12-16  
基线：D2 工作区，扩展包仍为 `v0.12.0`  运行时：Windows x64，VS Code `1.100.0` 与当前 Stable `1.151.0`

## 变更

移除参数与 HTTP 报文编辑视图、逐键解析回写、同步诊断与错误恢复入口。方法、URL、Query、Header、鉴权和正文模式由独立控件编辑。保存、发送和导出时 URL 查询串与附加 Query 行合并一次，编辑中的 URL 不被改写。旧 v1 草稿的独立 Query 行仍可恢复；v2 查询串归属 URL，避免重复附加。非文本正文模式隐藏完整行尾镜像框，表单实际发送预览保留且可折叠。

原版在 VS Code 1.100.0 实测：输入 URL 会重建 Query 控件，Query 修改/删除会即时回写 URL；当时样本未观察到焦点丢失。表单、Multipart、文件模式留下 104 px 空白，根因是隐藏 textarea 后 `.line-ending-editor` 仍保留 `min-height: 8em`。

## 自动验收

- `npm.cmd test`：退出码 0，107/107 测试通过。
- `VSCODE_TEST_VERSION=1.100.0 npm.cmd run test:host`：退出码 0，完整宿主回归通过。
- `VSCODE_TEST_VERSION=stable npm.cmd run test:host`：退出码 0；运行版本日志为 VS Code 1.151.0，完整宿主回归通过。
- 两版均通过原有历史重开、表单编码开关、重复 Header、多行正文、导入导出、上传、悬浮和渲染检查。URL `/items?a=1&a=2&empty=#local` 与独立 `b=3` 的保存及两次发送回归目标为 `/items?a=1&a=2&empty=&b=3`。
- 新增旧 `restoreDraft` v1 边界样本：URL 内保留 `bare&x=%2f`，独立 Query `x=/`、`empty=` 保留顺序且不在编辑时改写 URL；真实回环路径为 `/wire-probe?bare&x=%2f&x=%2F&empty=`。
- 混合 `CRLF/CR/LF` 正文经一次插入后撤销，输入值恢复，装饰显示对应三种真实行尾，回环正文逐字符一致。旧 `form.rawBody` 混合行尾保持原文，预览及回环正文一致。
- 新增两窗口互不覆盖检查；旧草稿边界通过实际 Webview 消息接口注入，真实命名请求保存、关闭、重开及历史行为另有宿主回归覆盖。

证据日志：`unit-final.log`、`full-1.100.0.log`、`full-stable.log`、`undo-probe.log`。宿主使用项目隔离非活动桌面脚本。

## 限制

Windows 文件对话框细节和行尾镜像在屏幕阅读器、缩放及真实系统剪贴板下仍未进行人工专项验收。没有重新打包或改变版本号。`vscpost-0.12.0.vsix` 未更新。尚未开始 E2。
