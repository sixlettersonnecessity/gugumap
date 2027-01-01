# uuz 侧第一阶段开发任务书（待补 / PENDING）

> 状态：**PENDING**  
> 说明：在现有资产归档（`.minimax` 资产库、`saves/`、`GROSS-AUDIT-001/`、开源资料等）中未检索到 `UUZ-ENGINE-P1-001` 原始任务书正文。本文件仅为占位索引，待 GM 或 uuz 提供原文后替换/补充；**请勿将本文件视为已批准的完整任务书**。

---

## 已知约束（摘自《联合数据接口协议 v1.0》与协作约定，仅作索引）

- **任务编号**：`UUZ-ENGINE-P1-001`；**负责方**：uuz；独立分支开发，目标目录 `engine/`。
- **核心交付**：`engine/engine_cli.js` 标准无头入口：

      node engine_cli.js --project <project_dir> --out <project_dir>/climate_output [--explain lon,lat]

- **输入**（由 studio 打包，uuz 只读）：`project.json`、`dem_engine.bin`、`land_fraction_engine.bin`、`rivers.geojson`、`water_lakes.geojson`。
- **输出**（写入 `project_dir/climate_output/`）：`climate_meta.json` 与 12 个月/静态物理场 `.bin`：`temp_monthly_c`、`precip_monthly_mm`、`sst_monthly_c`、`wind_u_monthly`、`wind_v_monthly`、`ocean_u`、`ocean_v`、`upwelling`、`salinity_psu`、`soil_moisture`、`cloud_cover`。
- **硬约束**：IEEE-754 小端 float32；纯陆格 `sst` / `salinity` 为 `NaN`（不得写 `0`）；纯陆格 `ocean_u` / `ocean_v` 严格为 `0.0`；降水 `>= 0`；输出原子写（`tmp + rename`）；不得修改或删除 `climate_overrides.json`；进度通过 `GEO_EDITOR_PROGRESS` 上报 JSONL（`stage` / `percent` / `message`）。
- **验收方向**：uuz 交付后，不改 studio 前端与 Contract 打包/读取逻辑，studio 能自动探测 `../engine/engine_cli.js` 并完成 12 个月场读取与 `--explain` 悬停解释。

---

## 待补事项

- [ ] 原始 `UUZ-ENGINE-P1-001` 任务书正文与验收标准
- [ ] uuz 侧数值格式细节、模块划分、性能预算与分支计划
