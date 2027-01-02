# 示例工程

- `earth_280x140/`：当前正式 Earth 校准工程（仅 `project.json` 与空河/湖模板）。
  从仓库根运行 `node tools/example_inputs.cjs` 会用 `data/earth-280x140-1991-2020.json`
  重建 `dem_engine.bin` 与 `land_fraction_engine.bin`。随后
  `UUZ_SST_FLUX_DRIVEN=1 UUZ_MOUNTAINS=1 node engine_cli.js --project examples/earth_280x140 --out examples/earth_280x140/climate_output`
  生成 12 个月输出与 `snow_water_equivalent_mm.bin`。当前验证结果和对比图已保留在
  `reports/current/mountains_earth_280x140.json` / `docs/mountains_earth_validation.png`。
- `earth_560x280/`：只保留 `project.json`。560×280 按约定延后；输入可用材料化工具重建，
  当前发布包不带旧版 `climate_output/`，避免把过时结果误当当前验证。
