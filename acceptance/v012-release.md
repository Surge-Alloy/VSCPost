# v0.12.0 打包验收

日期：2026-12-15

## 产物

- 文件：[vscpost-0.12.0.vsix](../vscpost-0.12.0.vsix)
- 大小：100.81 KB（100,810 B）
- SHA-256：`B05D43738E40944C7B1EA23E9D3569ED1C56332814D81CDBEC62CD74F32B1A87`
- 打包命令：`npx --yes --package=@vscode/vsce@4.1.1 vsce package --no-dependencies`
- Node.js：`v24.14.0`
- VSIX 文件数：15

## 内容边界

包含 `dist/`、`media/`、`package.json`、本地化文件、README 和升级方案；未包含 `src/`、`webview/`、`test/`、`.vscode-test/`、验收数据、原型和 `node_modules/`。

## 已验证

- `npm.cmd test`：91/91 通过
- `npm.cmd run typecheck`：通过
- VS Code 1.100.0 隔离宿主回归：通过
- VS Code Stable 1.151.0 隔离宿主回归：通过
- VSIX 体积门槛：通过，100.81 KB < 2 MiB

## 发布限制

- `vsce` 提示 `package.json` 未声明 `repository`。
- `vsce` 提示项目未提供 `LICENSE`、`LICENSE.md` 或 `LICENSE.txt`。
- 本产物是技术预览，不作正式市场发布结论。

## 回退

安装上一份 [vscpost-0.11.0.vsix](../vscpost-0.11.0.vsix)。安装前保留用户设置和存储；回退不删除新版本创建的数据，兼容性问题需按开发记录中的迁移说明处理。
