# VSCPost AI 实施规格

- 当前已验证产品包仍为 `v0.12.0`，工作区包含后续开发改动，不能将开发版状态归于已发布包。A3、B2、A2、B1、B3、C2、D2 已有对应验收；C1 报文同步已按用户反馈由 E1 撤回，现使用独立结构化控件和保存／发送时 Query 合并。E1、E2、E3、E4 已在 Windows VS Code 1.100.0 与 Stable 1.151.0 完成自动化回归；E3 长期项编辑改用新密钥 ID 事务式替换。E4 增加当前请求 Ctrl+S、编辑器/Webview 选区存入记忆板和显式剪贴板导入，限制疑似凭据、单项/批量大小并原子保存多选区。E5 尚未开始，RSA、SM2 仍待评估。详细开发顺序见 [升级方案](VSCPost-插件升级方案.md)、[E3 验收](acceptance/e3-scratchpad.md)、[E4 验收](acceptance/e4-shortcuts.md) 与 [开发记录](开发记录.md)。macOS/Linux 当前不作要求。
- 2026-12-15 历史开发状态：当时技术预览为 v0.11.0，C1 参数与 HTTP/1.1 报文同步尚未由用户反馈撤回。历史 C3 行尾状态和旧版测试数据保留在下方记录；当前工作状态以本文件首条及 [升级方案](VSCPost-插件升级方案.md) 为准。
- 2026-12-15 增量：[B1 发送历史](acceptance/b1-history.md)。侧栏用「最近 / 已保存」取代集合管理，保留旧数据。`npm test` 76/76，Windows 1.100.0 和 1.150.0 均通过常规、授信与历史重启测试。下一项 B3。
- 2026-12-15 增量：[A2 网络模式与空响应](acceptance/a2-network.md)，机器级默认直连，可选跟随宿主。`npm test` 67/67，Windows 1.100.0 和 1.150.0 均通过常规与网络隔离回归。旧版的代理限制不再适用于这两种模式，手动代理地址仍未实现。
- 2026-12-15 增量：[B2 记忆板验收](acceptance/b2-scratchpad.md)，`npm test` 64/64，Windows 1.100.0 和 1.150.0 隔离回归通过。下表为旧版基线。
- 基线核对日期：2026-12-08。需求优先级：`AGENTS.md` 的代码规则 → 本文的实施约束与验收 → 原型的视觉与交互。原型示例数据不是产品行为证据。

## 1. 接手时先核对什么

1. 阅读根目录 `AGENTS.md`、本文件、`README.md` 和 `开发记录.md`。检查实际源码与现有改动；不要将计划写成完成状态。
2. 运行 `npm test`。它依次执行类型检查、构建、Node 回环测试；修改 VS Code 窗口生命周期或消息协议时，还要运行 `npm run test:host` 及最低版本宿主测试。
3. 每次只认领一个可验证的任务。先定接口和测试，再实现；更新 `开发记录.md`，标记「已实现 / 已测试 / 未验证」并区分平台。

| 核对项 | 当前可证实状态 | 实施入口 |
|---|---|---|
| 构建与测试 | `npm test` 56/56 通过，覆盖 SSE 分片、事件保留、取消、空闲超时和最终一跳耗时 | `test/transport.test.ts`、`test/requestLibrary.test.ts` |
| 请求链路 | HTTP/1.1，UTF-8 文本、URL 编码表单、multipart、原始文件、有序且可重复的 Query/Header、取消、超时、受限重定向、压缩响应、大小限制、流式另存 | `src/transport.ts`、`src/protocol.ts`、`test/transport.test.ts` |
| UI 与宿主 | 主侧栏展示新建按钮和注册表驱动的四种工具。每份请求占用当前编辑器组中的一个标签页，界面读取宿主主题变量 | `src/sidebar.ts`、`webview/sidebar.ts`、`src/requestTabs.ts` |
| Windows 宿主记录 | 本机 Stable 1.149.0 和最低版 1.100.0 均在本轮隔离桌面通过交互回归 | `.vscode-test/host-1.149.0.log`、`.vscode-test/host-1.100.0.log` |
| 兼容性 | HTTP/2 + CONNECT + mTLS 仍属回环探针。macOS、Linux 与远程工作区待测 | `test/tls-probe.ts`、`开发记录.md` |
| 本轮及下一步 | 已完成 25/50/100/200 MiB 接收里程碑探针、同宿主 4 次 100 MiB 连续样本及最低版 100 MiB 样本。Stable 单次峰值 RSS 46.61–90.35 MiB，连续样本未见单调增长但数据波动大；40 MiB 目标仍未达成，产品内存行为尚未修复。下一步用独立进程重复样本和堆/外部内存剖析确认分配与回收边界，再实现受控流式改进并复测 | [分档原始样本](acceptance/download-scaling-samples.json)；[诊断报告](acceptance/download-scaling.md) |

## 2. 不可变约束

**侧栏交互约束**　优先使用直达按钮，只有长列表且空间不足时才考虑下拉框。请求编辑器的方法菜单始终列出全部候选。

**本轮任务卡：** 新建请求附在当前编辑器组内，不打开独立系统窗口。宿主回归不得占用用户的活动桌面。右侧布局是用户偏好，不是激活扩展时应修改的全局设置。原型中固定配色、重复的窗口内工具栏不作为产品规范。

**原型复核：** 直接打开 `prototype/vscpost-workbench.html`；在示例响应的 `message_b64`、`message_url`、`tag_hex` 值上悬停或键盘聚焦。右侧面板用于手动转换，设置可禁用单项工具。浏览器验收已覆盖 1440×860、390×844 两种视口、敏感字段不提示、关闭自动识别、模拟发送/取消；未观察到 HTTP 请求。该验证不涉及 VS Code 窗口生命周期。

- **TypeScript 严格模式，不允许 `any`。** 输入边界用 `unknown` 与类型收窄；消息、配置与导入内容按不可信输入校验。新增可执行逻辑包括原型交互，均以严格 TypeScript 为源；HTML 中的脚本可以是其构建产物，不手写第二套 JavaScript。
- **采用 Google TypeScript Style Guide 的命名规则。** 类型用 `UpperCamelCase`；函数、成员、局部变量用 `lowerCamelCase`；真正的模块级常量用 `CONSTANT_CASE`；不使用 `I` 接口前缀，不凭缩写另立规则。遵循关注点分离：视图、消息契约、应用用例、注册表、传输和存储分层。
- 公共 API 和接口必须有 JSDoc，说明契约与副作用；复杂逻辑只写边界和原因。待完善状态用 `TODO`，临时绕行或已知缺陷用 `FIXME`，写清触发条件与移除路径；不写复述代码的注释。
- 网络仅由扩展宿主发起。工具没有网络、文件、凭据、VS Code API 或日志访问权。禁止动态执行导入内容、加载外部插件脚本或在 Webview 执行响应 HTML。

### 响应试渲染与工具插件目录

- 请求页先显示原文及负担估算；只对完整且已通过宿主密钥回显遮盖的 JSON、HTML 开放手动试渲染。按 UTF-8 字节、元素/节点数和深度限制预算；具体阈值及复现见 [第三轮验收](acceptance/v011.md)。禁止读取下载文件补齐正文，禁止执行或挂载来自响应的 DOM。
- 侧栏从 `CodecRegistry.list()` 生成已注册项，不另存一份插件清单。必须显示禁用项、能力、API 版本和接入说明。只允许编译时注册；开关走 VS Code 原生设置。

## 3. 产品边界与发布顺序

目标是轻量、无账号、默认无遥测的 VS Code **桌面 HTTP/HTTPS 客户端**。首屏突出「方法 / URL / 发送」，高级选项按需出现。按 HTTP 工作流接近 Postman，不复刻整个平台。浏览器版、WebSocket、gRPC、Mock Server、云协作、监控和 Postman 脚本运行不在 v1.0 范围。

| 顺序 | 实施任务 | 完成条件 |
|---|---|---|
| P0-A 标签页 | 一次新建对应一份草稿，在当前编辑器组内工作 | 可同时保留两个标签；关闭其中一个不影响另一个；不创建额外系统窗口 |
| P0-B 编码工具 | 统一插件接口、注册表、4 个内置插件、工具面板、悬浮识别、配置与回归 | §5–§6 的用例全部通过；工具操作不触发发送或写入请求、历史和日志 |
| P1 完成 MVP | 保存、集合、历史、密钥引用；Basic/Bearer/API Key；JSON/XML/表单/multipart/文件；Chrome/Python 请求预设，导出 Fetch/Python/cURL，并导入常用 cURL 参数 | 发送、查看、保存、复用闭环；可安装 VSIX；MVP 24 条核心用例全部通过 |
| P2 v1.0 兼容性 | HTTPS HTTP/2、HTTP 代理/CONNECT、自定义 CA、客户端证书、Cookie Jar；Digest、OAuth 2.0（授权码 + PKCE、客户端凭据）；SSE、分段耗时、Postman Collection v2.1 子集、声明式断言/手动集合运行 | ≥40 条核心用例全部通过；明确列出不支持字段/组合；显式 HTTP/2 不静默降级；自动模式显示实际协议，不重试已发送请求 |

原计划 W4 内测 / W9 v1.0、84 工程人日是**新窗口和工具需求加入前的估算**。不要直接沿用作承诺；P0-A 确认方案并为 P0-B 列出测试用例后重估。可顺延集合运行与 Node.js 导出模板，不削减窗口、安全与性能门槛。Chrome/Python 预设填写常用报文字段，不模拟浏览器指纹、浏览器会话或 CORS；代码导出应提示无法等价表达的字段。

## 4. 请求标签页（取代旧版独立窗口要求）

- 入口：通过 `viewsContainers.activitybar` 注册 VSCPost 图标；点击在**主侧栏**打开「新建请求」与 Base64、URL、十六进制、MD5 工具，不使用辅助侧栏冒充右侧活动栏。推荐主侧栏靠右、活动栏使用默认纵向位置；尊重用户已有布局，不静默更改设置。侧栏提供打开布局设置的入口。
- 判定：侧栏按钮与命令面板均在当前编辑器组创建请求标签页；不移动编辑器、不另开系统窗口。
- 主题：活动栏单色图标；侧栏、请求窗口跟随 VS Code 的字体、字号、前景/背景、按钮、输入框、边框和焦点色。代码字段使用编辑器字体。验收亮色、暗色、高对比与运行时主题切换；禁止复制 HTML 原型的固定品牌色。
- 每个请求标签页独立维护草稿与执行状态。关闭时取消本页请求并回收订阅，不影响其他请求。未保存的草稿不得静默写入工作区。
- 最低版与 Stable 在非交互测试桌面运行：创建两个标签页、关闭第二个、验证第一个仍可用。Windows 隔离桌面无法启动时报告失败，不在活动桌面重试。

## 5. 工具插件与注册表契约

每个工具是 VSCPost 的**内置、纯函数式插件**，不是一个独立 VS Code 扩展。原型和产品都由注册表选择插件，不在视图中按插件 ID 编写分发 `switch`。产品建议将接口、注册表、各实现、识别和 UI 适配器分文件；优先复用原型已验证的语义，不直接搬运演示状态管理。

```ts
/** A stable operation exposed by a built-in codec plugin. */
type CodecOperation = 'encode' | 'decode' | 'digest';

/** A high-confidence, local preview for a reversible encoding. */
interface DecodeMatch {
  readonly preview: string;
  readonly confidence: number;
}

/** A bounded transform result; errors are safe and never echo input. */
type TransformResult =
  | {readonly ok: true; readonly value: string}
  | {readonly ok: false; readonly error: 'unsupported' | 'invalid-input' | 'too-large'};

/** VSCPost built-in plugin contract v1. Implementations have no side effects. */
interface CodecPlugin {
  readonly id: string;
  readonly apiVersion: 1;
  readonly label: string;
  readonly operations: readonly CodecOperation[];
  /** Transforms explicitly supplied text; does not persist it. */
  transform(operation: CodecOperation, input: string): TransformResult;
  /** Optional: recognizes one field; undefined means no safe match. */
  detect?(input: string): DecodeMatch | undefined;
}
```

- 注册表只接受编译时显式注册的 v1 模块；拒绝重复 ID、空操作集，以及没有 `decode` 却提供 `detect` 的插件。按注册顺序渲染工具选择，但识别结果按置信度降序、同分按稳定 ID 排序。默认启用内置工具；关闭工具同时禁用手动与识别入口。新增工具只增加一个实现、一次注册及测试，不改通用工具与提示 UI。
- 手动转换默认上限为输入 UTF-8 **256 KiB**，不静默裁剪。编码统一以 UTF-8 为源。解码保留原文（包括首尾空白），无效字节返回错误，不以替换字符蒙混通过。

| 插件 | 手动能力 | 自动识别规则 |
|---|---|---|
| `base64` | UTF-8 ↔ RFC 4648 标准 Base64；手动解码也接受 Base64URL，独立校验字母表、填充与规范往返 | 单字段须具备填充、变体符号或足够混合字符；检查规范往返、有效 UTF-8、可读性；不猜普通单词 |
| `url` | 按 URI 组件编码/解码 `%HH`；`+` 不当空格，整 URL 不自动改写 | 至少两个合法转义，拒绝坏转义与非法 UTF-8，要求确实发生可读变化 |
| `hex` | UTF-8 ↔ 十六进制；手动解码接受 `0x` 前缀或字节间空格；拒绝奇数位与非法字符 | 优先显式 `0x` 或分隔字节；裸字符串至少 8 位且含字母；排除未标明的常见 32/40/64 位摘要，要求可读文本 |
| `md5` | 计算 UTF-8 字符串的 MD5 摘要（32 位小写十六进制） | **不可逆、不参与探测。** 只用于兼容或校验；不是加密，不用于密码、签名或安全用途 |

## 6. 悬浮解码与隐私验收

已实现的性能退化：JSON 结构索引仅处理完整、有效、≤65,536 UTF-16 代码单元、深度 ≤64、合格字符串 ≤512 的响应；否则回显原文。结构索引不执行解码；真正的探测只针对停留的单字段。用原始区间渲染，保留重复键、空白与大整数拼写。

1. 请求页、主侧栏和记忆板的普通文本框均可独立触发。名称和值互不依赖，URL、正文与混合文本使用选区或键盘光标定位。响应只绑定符合条件的 JSON 字符串和响应头值。凭据、Cookie、密码、令牌、密钥引用和鉴权区不检测。敏感性在进入探测器之前判定。详见 [A3 验收记录](acceptance/a3-hover.md)。
2. 指针停留/键盘聚焦默认 400 ms；离开、滚动、切换页签、目标销毁或 `Esc` 取消。每次只探测单字段，最大 4,096 UTF-8 B；只有高置信结果（≥0.85）才出现，最多留 2 项，单项展示前 512 Unicode 字符。超限则跳过或标注截断，不级联解码，不返回二进制预览。
3. 提示只用纯文本 DOM 节点渲染；显示格式名和预览，必要时注明「可能是」。不自动替换、发送、持久化或记录原值/结果；复制是显式动作。关闭「悬浮解码」后无自动探测，但手动工具仍可用；禁用某个插件立即清除其提示。
4. 最小验收：`SGVsbG8sIFZTQ1Bvc3Qh`（Base64）→ `Hello, VSCPost!`；`%E4%BD%A0%E5%A5%BD` → `你好`；`0x48656c6c6f` → `Hello`；`MD5('hello')` → `5d41402abc4b2a76b9719d911017c592` 且不弹提示。覆盖空值、畸形填充/转义、普通单词、UUID、疑似摘要、非法 UTF-8、大字段、敏感键、键盘与滚动取消；工具内部错误不能影响发送流程。

## 7. 设置、日志与安全

| 项目 | 默认 / 约束 |
|---|---|
| 请求 | 总超时 30 s、重定向最多 5 跳、目标最大并发 4、不自动重试；发送时采集当前有效设置快照；默认禁止 HTTPS 降级 |
| 流量 | 预览 ≤1 MiB；传输与解压各 ≤256 MiB；流式下载，取消或失败保留原目标；SSE 首响应 30 s，后续空闲 60 s，最近 500 条且受预览上限约束 |
| 工具 | `vscpost.tools.hover.enabled` 默认开启；延迟默认 400 ms；插件开关为应用级用户设置，不允许工作区或导入配置覆盖。手动工具无工作区数据读取权限 |
| 密钥与记录 | 密码/令牌/证书口令用 `SecretStorage`，文件仅存引用；最近 7 天内最多 200 条，明文摘要不存正文，默认仅会话内保留草稿，跨会话需主动开启加密保留；旧集合和非敏感环境变量带 `schemaVersion` |
| 诊断 | 请求 ID 关联 UI 与 `LogOutputChannel`；诊断仅固定键及经过处理的安全值；目标留存 7 天、10 MiB，导出前预览。禁止原始/解码工具输入、认证、Cookie、正文及查询值进入任意日志级别 |
| 信任边界 | 未受信任工作区只可编辑草稿、手动处理用户自行输入的文本、使用临时记忆板；不发送、不读凭据、不上传；CSP 严格、资源目录最小化；跨源重定向不携带源站认证或 Cookie，不自动重放不可重读正文 |

设置采用 `contributes.configuration` 与 VS Code 原生作用域；网络信任配置为机器级。窗口视觉中的设置控件代表产品交互入口，不另建第二套持久化配置存储。

## 8. 发布门槛与完成定义

| 指标 | 目标与口径 |
|---|---|
| 安装体积 | VSIX ≤ 2 MiB；`prototype/` 不随扩展发布 |
| 首屏可操作 | P95 ≤ 500 ms：冷扩展宿主下，从发出打开工作台命令至 URL 输入可用。若存在首次用户窗口确认动作，另记确认后的耗时，不将等待用户动作混入指标 |
| 响应呈现 | P95 ≤ 100 ms：本地 64 KiB JSON 从读取完毕到可见，不计网络时延 |
| 大响应 | 100 MiB 流式另存时宿主峰值 RSS 增量 ≤40 MiB，并校验文件散列 |
| 使用与质量 | 5 人至少 4 人于 60 s 内独立发送首个请求；功能、安全与标签页发布清单零阻断；测试结果和失败项可追溯 |

性能基准：4 核、16 GiB、SSD、干净 VS Code 配置、独立本地服务；每项至少 30 次，保留版本、原始结果与 P95。现有 Node 下载初测不是发布指标。代码任务完成须通过严格类型检查、适配场景测试、公共契约复核、文档更新；原型任务可单测与浏览器验证，但不能将其计作扩展验收。打包前检查过滤文件、升级迁移与可回退 VSIX。

### 主资料

- VS Code：[Webview API](https://code.visualstudio.com/api/extension-guides/webview)、[Floating Editor Windows](https://code.visualstudio.com/updates/v1_85#_floating-editor-windows)、[Extension API](https://code.visualstudio.com/api/references/vscode-api)、[Contributes Configuration](https://code.visualstudio.com/api/references/contribution-points#contributes.configuration)、[Workspace Trust](https://code.visualstudio.com/api/extension-guides/workspace-trust)、[Testing Extensions](https://code.visualstudio.com/api/working-with-extensions/testing-extension)。
- [Google TypeScript Style Guide](https://google.github.io/styleguide/tsguide.html#identifiers)、[RFC 4648 Base-N Encodings](https://datatracker.ietf.org/doc/html/rfc4648)、[WHATWG Fetch](https://fetch.spec.whatwg.org/)、[Postman Send requests](https://learning.postman.com/docs/reference/vs-code-extension/send-requests/)。
