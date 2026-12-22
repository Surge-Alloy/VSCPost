# E5 只读结果高亮验收

日期：2026-12-17  
开发版本：`0.13.0`  
范围：Windows x64，VS Code 1.100.0 与 Stable 1.151.0

## 实现

- `src/highlight.ts` 提供固定词表、UTF-16 偏移范围、UTF-8 扫描预算与设置边界校验。先识别非空闭合竞赛 flag 结构，再识别完整路径/文件名，最后识别英文词；词边界按 ASCII 字母、数字及下划线判断。`id`、`ls`、`key` 只对 JSON 字段名着色。
- 只读响应纯文本和 JSON 预览、手动工具文本结果可显示主题色装饰；输入、二进制原始数据、下载文件及静态 HTML 试渲染不参与。DOM 内容通过文本节点和 `<mark>` 节点创建，不使用 `innerHTML`。
- 以 VS Code 原生设置提供总开关和七个分类开关。仅对当前可见预览扫描，最多 256 KiB UTF-8、2,000 处；到达限制会显示提示。工具结果视图仍可键盘选择和复制，并继续使用只读字段悬浮解码路径。

## 验证

| 检查 | 命令或场景 | 结果 |
|---|---|---|
| 类型、构建、Node 回归 | `npm.cmd test` | 117/117 通过 |
| 最低支持版 | `$env:VSCODE_TEST_VERSION='1.100.0'; npm.cmd run test:host` | 退出码 0，非活动隔离桌面 |
| Stable | `$env:VSCODE_TEST_VERSION='1.151.0'; npm.cmd run test:host` | 退出码 0，非活动隔离桌面 |
| 响应 JSON | 回环响应中 `NSSCTF{demo}` 显示为完整结构；分类开关关闭后装饰消失、原文仍在，重新开启恢复 | 通过 |
| 工具结果 | Base64 解码结果高亮仅命中 `flag{demo}`，`configurable` 与 `monkey` 不误命中；复制替身收到未修改的完整正文 | 通过 |
| 64 KiB 密集词项性能 | Node 回归内 20 次扫描，最近一次 p95 | 7.92 ms，低于 100 ms 目标 |
| 主题与现有交互 | Light、Dark、High Contrast；字段悬浮、行尾、折叠、请求历史及文件工具回归 | 通过 |

Node 逻辑测试覆盖竞赛词边界、路径边界、JSON 短键、开关、扫描预算、命中预算及畸形设置。性能数据是本机 Node 中 64 KiB 密集测试文本的 20 次 matcher 扫描，不代表不同设备或 DOM 构建的端到端响应 P95。没有做手工读屏测试。未要求 macOS/Linux 验证。

## 交付

新 VSIX：`vscpost-0.13.0.vsix`。大小 123,308 字节，SHA-256 `77ADD4C0213001405C48FD6082AAAA53E0672C4417AC29AB02734A250DFA8D6B`；包内 `extension/package.json` 版本确认为 `0.13.0`，并包含八项高亮设置。原 `vscpost-0.12.0.vsix` 未覆盖，SHA-256 仍为 `B05D43738E40944C7B1EA23E9D3569ED1C56332814D81CDBEC62CD74F32B1A87`。vsce 提示仓库元数据和 LICENSE 文件缺失；本轮未补写无依据的发布元数据。
