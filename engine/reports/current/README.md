# 当前验证入口

- **候选山脉物理版 Earth 280×140**：`mountains_earth_280x140.json`
- 同轮对比图：`docs/mountains_earth_validation.png`（副本 `reports/current/mountains_earth_validation.png`）
- 复验命令（工程根目录）：

```powershell
$env:UUZ_SST_FLUX_DRIVEN='1'
$env:UUZ_MOUNTAINS='1'
node tools/example_inputs.cjs
node engine_cli.js --project examples/earth_280x140 --out examples/earth_280x140/climate_output
node tools/validate_mountains.cjs --run
python tools/render_mountains_validation.py
```

示例 `.bin` 输入/输出不提交仓库；上面的材料化工具从 `data/*.json` 重建输入，
运行 Earth 后重新生成已忽略的 `examples/.../climate_output/`。

`earth_280x140_monthly_hybrid.json`、`earth_validation_current.png`、`monthly-precip-comparison.png`
和 `sbm_8_vs_12_comparison.png` 是前一轮实验记录，不是本次山脉候选版的验证结果。

本版本为**候选物理闭合**：预算通过只说明实现守恒，不代表拖曳系数已用山地风观测校准，
也不代表模型具有预测技巧。详见 `docs/HANDOFF_MOUNTAINS.md` 的“仍未完成/禁止宣称”。
