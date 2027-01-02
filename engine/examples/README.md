# 示例工程

- `earth_280x140/`：当前正式 Earth 校准样本与候选山脉版输出。`climate_output/`
  由 `UUZ_SST_FLUX_DRIVEN=1 UUZ_MOUNTAINS=1` 生成，验证数据见
  `reports/current/mountains_earth_280x140.json`。除 Contract v1.0 要求的 `.bin`
  外，还附带候选版的 `snow_water_equivalent_mm.bin`；`climate_meta.json` 含
  `run_config`、`snowBudget`、`mountains` 等扩展诊断。
- `earth_560x280/`：只保留输入工程。560×280 按约定延后，本发布包未携带旧版
  `climate_output/`，避免把过时结果误当当前验证。
