<div align="center">

# 海为云组态 (Haiwell Cloud SCADA Develop) — MCP Server

**让 AI 智能体以降低 97.4% 的 Token 消耗，完成海为云组态 / HMI / PLC 工程的建模、审校、仿真、编译与安全现场调试。**

[![Version](https://img.shields.io/badge/version-2.14.0-0f172a?style=flat-square)](./package.json)
[![MCP](https://img.shields.io/badge/MCP-2026--07--28%20%7C%202025--03--26-2563eb?style=flat-square)](https://modelcontextprotocol.io)
[![Node](https://img.shields.io/badge/node-%3E%3D20.0.0-16a34a?style=flat-square)](./package.json)
[![License](https://img.shields.io/badge/license-MIT-475569?style=flat-square)](./LICENSE)

[English](./README.md) | **简体中文** | [智能体技能规范](./skills/haiwell-scada/SKILL.md) | [发布指南](./docs/PUBLISHING.md)

</div>

---

## 真实画面渲染效果（由本服务直接编译输出）

以下两张工业组态画面由本仓库内置模板编译器与渲染引擎直接生成（`npm run showcase:generate`），均通过 **0 控件碰撞**、**0 越界**、**0 未绑定变量** 以及 ISA-101 / 离散产线人因工程校验，可直接导出 `.hwExport` XML 或写入海为云组态 `3.50.x` `.hwdev` 工程文件。

<table>
  <tr>
    <td width="50%">
      <img src="./docs/showcase/chiller-plant-isa101.svg" alt="冷水机房 ISA-101 浅色组态画面" />
      <p align="center"><sub><b>连续过程工业（ISA-101 浅色主题）：</b>冷水机房水力总览、变频器仪表、负荷柱图、泵阀状态与实时报警表。</sub></p>
    </td>
    <td width="50%">
      <img src="./docs/showcase/packing-line-discrete.svg" alt="离散装配线暗色中控画面" />
      <p align="center"><sub><b>离散制造产线（中控暗色主题）：</b>三工位工艺流程、输送线联动、节拍 KPI 与操作员快捷指令。</sub></p>
    </td>
  </tr>
</table>

---

## 为什么工控工程师需要这个 MCP？

多数 MCP 只是把文档包一层接口，动辄向大模型塞入 4 万+ Token 的冗余 Schema。本项目沉淀了**海为云组态 (`3.50.x`) 真实产线调试踩坑经验**，把最容易在现场翻车的底层规则固化进编译器和审计引擎：

- **原生 `.hwdev` SQLite 双向读写与 32 位 Windows 编译桥**：直接解析存量 `.hwdev` 工程、输出语义变更计划（`haiwell_hwdev_diff_plan`）、安全打补丁并重置 `IsCompiled = 0` 触发干净重编译；写入前自动检测 `ScadaDevelop.exe` 是否占用文件，防止工程损坏。
- **RS-485 `CDevice::ClearData()` 计数器清零防护**：在 RS-485 总线轮询冲突或超时参数配置不当时，海为驱动会触发 `CDevice::ClearData()` 导致实时产量/计数器被清零。内置审计规则（`AUD-RS485-CLEAR-DATA-RISK`、`AUD-RS485-BUS-CONTENTION`、`AUD-SCREEN-CACHE`）在投运前自动拦截此类隐患。
- **`ProjectSymbolText` (`DicSymTxt`) 切换画面覆盖动态数值防护**：自动将动态控件（`NumShowIput`、`TxtShowIput`、`Clock4`、`HWClock4`）排除出静态多语言符号表并移除 `cst="0"`，避免海为运行态 `returnProjectLang` 在切换画面时把 PLC 实时值覆盖成 `"0"` 或 `"---"`。
- **嵌入式 Linux 屏 `TxtBlock` 背景感知渲染**：海为 Linux 触摸屏会忽略 `<textBlock>` 上的 `fill-opacity="0"` 并强制刷不透明底色。`.hwExport` 编译器会自动解析每个控件所在的真实背景层（分组框标题/内容区、工位卡片深色顶栏 `#334155`、深色横幅或画布），彻底消除深色界面上出现“白色补丁文字块”的问题。
- **首轮 Token 消耗降低 97.4%**：默认启用 **3 工具超低成本网关模式（仅约 `1,063 tokens`）**，按需检索 Schema；支持单轮执行多步流水线 / 沙箱 JS（`haiwell_execute`），大型 `.hwExport` XML 与 SVG 默认落盘为 `haiwell://artifact/<id>` 摘要凭证，不撑爆上下文。
- **原生双协议 MCP `2026-07-28` + `2025-03-26`**：同时在 HTTP 与 stdio 上支持无状态 `server/discover` 与按请求 `_meta` 协商、精简摘要文本 + 强类型 `structuredContent` 双输出、聊天内嵌交互式 HMI 预览应用（`ui://haiwell/hmi-preview`，支持缩放与点击查看 PLC 变量绑定）、无状态多轮交互确认（Form 模式收集非敏感 PLC 参数，URL 模式引导带外审批）、一键 `.mcpb` 桌面安装包（`npm run build:mcpb`）以及按需加载的模块化智能体技能包（`skills/haiwell-scada/`）。
- **真实工控写入的密码学人工审批门禁**：对真实 PLC 的 Modbus 写入与 HMI 现场发布均不会由大模型直接下发，必须先生成绑定目标地址与载荷 SHA-256 的待审批挑战，由工程师在带外通过一次性签名令牌确认放行。

---

## 60 秒快速接入

**方式一：一键桌面安装包（`.mcpb`，适用于 Claude Desktop，内置图形化参数表单）：**

```bash
npm run build:mcpb   # 生成 dist/haiwell-cloud-scada-mcp.mcpb
```

**方式二：`npx` 命令行**（默认本地 `stdio` 传输 + 超省 Token 的 3 工具 `gateway` 模式）：

```bash
npx -y haiwell-cloud-scada-mcp
```

或以 Streamable HTTP 服务方式运行（`POST http://127.0.0.1:3000/mcp`）：

```bash
npx -y haiwell-cloud-scada-mcp --http --port 3000
```

### 主流 AI 客户端配置

<details open>
<summary><b>Claude Code / Claude Desktop / Cursor / VS Code / Google Antigravity</b></summary>

```json
{
  "mcpServers": {
    "haiwell-cloud-scada": {
      "command": "npx",
      "args": ["-y", "haiwell-cloud-scada-mcp"]
    }
  }
}
```

- **VS Code**（`.vscode/mcp.json`）：将配置放在 `"servers"` 下，并补充 `"type": "stdio"`。
- **Codex CLI**（`~/.codex/config.toml`）：

```toml
[mcp_servers.haiwell_cloud_scada]
command = "npx"
args = ["-y", "haiwell-cloud-scada-mcp"]
```

如希望客户端直接列出全部 76 个工具（上下文占用更高）：

```json
{
  "mcpServers": {
    "haiwell-cloud-scada": {
      "command": "npx",
      "args": ["-y", "haiwell-cloud-scada-mcp", "--profile", "all"]
    }
  }
}
```

</details>

---

## 透明工具能力分级：真实硬件 vs 文件编译 vs 离线工作区

全部 **76 个工具**在 `haiwell_discover`、`GET /api/manifest` 与 `/llms.txt` 中均明确标注 `executionMode`，绝不混淆模拟与真实硬件操作：

| 执行模式 | 数量 | 实际能力边界 | 代表工具 |
| :--- | :---: | :--- | :--- |
| **`LIVE_HARDWARE`** | **11** | 直接通过 Modbus TCP 连接物理 PLC，或操作本机 Windows 海为云组态 (`3.50.x`) 与加密 `.hwdev` 数据库。受白名单与人工审批门禁双重保护。 | `haiwell_plc_live_probe`（Modbus TCP + 4 种 32 位字节序自检）、`haiwell_plc_live_write_gated`、`haiwell_plc_loop_check`、`haiwell_project_import_hwdev`、`haiwell_hwdev_diff_plan`、`haiwell_desktop_inspect`、`haiwell_desktop_launch`、`haiwell_desktop_deploy_hwexport`、`haiwell_desktop_compile_hwrun`、`haiwell_approval_gate_manage` |
| **`FILE_COMPILER`** | **23** | 离线确定性编译器、导入器、静态分析与视觉/空间审校工具，直接生成或校验真实海为工程产物（`.hwExport` XML、`.hwrun`、矢量 PDF 工程交付文档、Strict-ES5 海为脚本、IEC 61131-3 ST、ISA-101 SVG、NodeSet2 XML、签名发布包）。 | `haiwell_project_export_hwexport`、`haiwell_project_export_pdf`、`haiwell_project_import_hwrun`、`haiwell_project_audit_safety`、`haiwell_hmi_template_instantiate`、`haiwell_hmi_pid_compile`、`haiwell_hmi_design_audit`、`haiwell_hmi_spatial_verify`、`haiwell_iec61131_validate`、`haiwell_script_validate`、`haiwell_fat_suite_run`、`haiwell_release_package_build` |
| **`OFFLINE_WORKSPACE`** | **42** | 内存数字孪生工程区，用于变量建模、扫描周期仿真、报警/配方/MQTT 云平台建模与工程快照回滚，零现场停机风险。 | `haiwell_project_manage`、`haiwell_tag_manage`、`haiwell_plc_scan_simulate`、`haiwell_alarm_manage`、`haiwell_recipe_manage`、`haiwell_mqtt_iiot_configure`、`haiwell_project_snapshot_rollback` |

可在智能体中直接按执行模式筛选工具：

```json
{ "executionMode": "LIVE_HARDWARE" }
```

---

## 实测 Token 成本对比

基于本仓库自动化基准测试（`src/mcp/tokenOptimization.test.ts`）的真实传输报文测算：

| 指标 | 传统全量工具暴露 | 本项目默认 `gateway` 模式 | 节省比例 |
| :--- | :---: | :---: | :---: |
| **`tools/list` 首轮 Schema 开销** | ~40,732 tokens | **~1,063 tokens**（`4,252 B`，3 个元工具） | **-97.4%** |
| **直连 `--profile all`（精简 Schema）** | ~40,732 tokens | ~30,294 tokens（`121,174 B`） | **-25.6%** |
| **`.hwExport` XML 工程导出返回** | ~29,141 tokens 内联 | **~344 tokens** 摘要凭证 + `haiwell://artifact/<id>` | **-98.8%** |
| **多步工程流（变量→画面→审计→导出）** | 5–8 轮对话往返 | **1 轮完成**（`haiwell_execute` 流水线或沙箱 JS） | **减少约 75–85% 往返** |

---

## 安全与工控防护（默认 Fail-Closed）

- **默认禁止直连任何现场 PLC**：只有明确写入 `HAIWELL_LIVE_PLC_ALLOWLIST`（如 `192.168.1.50,10.10.2.0/24`）的主机才允许 Modbus TCP 通信。
- **带外人工审批**：真实 PLC 写入与 HMI 发布不会在 AI 单轮调用中直接生效，必须由运维人员通过 `POST /api/approvals/:challengeId/approve` 与 `HAIWELL_APPROVAL_ADMIN_TOKEN` 签名授权。
- **沙箱化代码批处理**：`haiwell_execute`（`mode: "code"`）运行在隔离 `vm` 上下文中，禁用动态代码生成与 Wasm，严格限制执行时长与步骤上限。
- **防止误改已打开的 `.hwdev`**：自动化工具在写入本地工程前会检查 `ScadaDevelop.exe` 进程锁，避免破坏正在编辑的工程文件。

---

## 本地开发与验证

```bash
git clone https://github.com/YOUR_GITHUB_USERNAME/haiwell-cloud-scada-mcp.git
cd haiwell-cloud-scada-mcp
npm install
npm run lint        # TypeScript 类型检查
npm run build       # 打包 dist/cli.js 与 dist/server.js
npm test            # 运行全部单元测试、3.50 兼容与对抗安全测试
npm run dev         # 启动本地 3000 端口 Streamable HTTP MCP 服务
```

更多说明请查看 [CONTRIBUTING.md](./CONTRIBUTING.md)（贡献指南）和 [docs/PUBLISHING.md](./docs/PUBLISHING.md)（npm 与官方 MCP Registry 发布步骤）。

## 开源协议

[MIT](./LICENSE)
