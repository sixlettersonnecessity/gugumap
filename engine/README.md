# engine/ · uuz 物理气候与海洋引擎（占位）

> 状态：**占位 README**，尚未填入引擎实现。  
> 负责方：**uuz**  
> 任务编号：**UUZ-ENGINE-P1-001**（独立分支，如 `feature/uuz-engine-p1-001`）  
> 接口契约：`../docs/01_GEO-CONTRACT-001_联合数据接口协议_v1.0.md`

---

## 待填充内容（由 uuz 完成）

- `engine_cli.js`：标准无头命令行入口；可配套拆分纯物理模块/数据表于 `engine/` 内。
- 可选：引擎自身的单元测试。请勿修改 `studio/` 内的源码与测试。

## CLI 契约

    node engine/engine_cli.js --project <project_dir> --out <project_dir>/climate_output
    node engine/engine_cli.js --project <project_dir> --out <project_dir>/climate_output --explain <lon,lat>

- **进度上报**：环境变量 `GEO_EDITOR_PROGRESS` 指向 JSONL 文件，逐行写入 `{"stage": "...", "percent": 0-100, "message": "..."}`。
- **写入安全**：所有输出先写临时文件再原子重命名（`tmp + rename`），防止 studio 读到半截文件。
- **禁止触碰** `climate_overrides.json`；每次重算只更新 `climate_output/` 下的物理基线。
- **输出字段口径**：见协议 §5.2–5.4。纯陆格 `sst_monthly_c.bin` 与 `salinity_psu.bin` 严格填 `NaN`（不得写 `0`）；纯陆格 `ocean_u.bin` / `ocean_v.bin` 严格为 `0.0`；降水 `>= 0`；所有 `.bin` 为 IEEE-754 小端 float32；`soil_moisture` 与 `cloud_cover` 在 `[0,1]`。

## 与 studio 的衔接

studio 的 `core/runtime.py` 按以下顺序探测引擎：

1. 环境变量 `GEO_EDITOR_ENGINE_CLI`
2. 单仓同级 `../engine/engine_cli.js`（即本目录下的 `engine_cli.js`）
3. `studio/engine/engine_cli.js`（内置 Mock 协议兼容引擎，uuz 未交付前兜底）

`engine/engine_cli.js` 一旦存在即自动成为外部 uuz 引擎。studio 通过读取引擎文件前 600 字符是否包含字符串 `"Mock uuz physics engine"` 来区分 Mock 与外部引擎——真实引擎请勿包含该标记。调用命令、输出路径与环境变量保持不变，studio 前端与测试无需改动。
