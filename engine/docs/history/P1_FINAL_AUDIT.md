# uuz P1 本轮终稿（中高水平）· 高风险过拟合修正

## 本轮修正

- `slabOcean()` 删除按 Earth HadISST 调的南北半球不对称混合层表（NH 15/75 m、SH 58 m 等）；改为**对称可配置** `mixedLayerEqM`（默认 35 m）→ `mixedLayerPoleM`（默认 60 m）按 `sin²(lat)` 插值；Earth 预设可显式设 34/75 m。无地球半球硬编码默认。
- `itczWind()` 删除默认 `ferrelAmp=3.2 / taper=1.1`，默认恢复未调的通用包络 `taper=2.4, ferrelAmp=0`；Earth 预设可 opt-in（3.2/1.1）。`windCirculation` 元数据从参数读取，不再写死地球值。
- `simulatePrecipitation()` 删除默认 `0.95`；改为 `params.precipScale`（默认 1.0）；只有 Earth 预设显式设 0.95。其他预设/任意行星不再被默认拉向地球湿润度。
- `warmPoolK / shelfWarmK` 改为 params 可配置（默认仍 1.2/6.0，用于数值稳定，可在 project.json 覆盖）。
- `rebake.js` 删除陈旧 `p0_*` 声称，替换为真实描述（legacy80+Geo20；Earth preset opt-in；默认 untuned）。
- `presets.js`：Earth 预设显式携带 Earth 校准参数 `{precipScale:.95, mixedLayerEqM:34, mixedLayerPoleM:75, itczTaper:1.1, ferrelAmp:3.2}`；其他 9 个预设不继承地球调参。
- 之前已删 `p0Coef/p0Mu/p0Sd/0.928676/p0JulGain/precipCalibration`，无 Earth 观测回归代码；`engine_cli` 不读 Earth 观测文件。

## 终稿状态（中高）

- Must-fix：CLI Contract v1.0、11 个 `.bin` 原子写、非 2:1 网格、去 P0 回归、去死代码、web 重复 draw 修复：**完成**。
- 纯 SM 洋流、季风 30 轮网格感知收敛、变混合层+短波穿透、河流→土壤/盐度 CLI 后处理：**完成**（见 P1 delivery）。
- 高风险地球过拟合：**本轮已降级为显式 preset 或可配置参数**；默认物理不再强行按 Earth 非对称表/回归拉。
- 测试：core **39** + CLI **29** = **68 项通过**；API 未在本轮重跑，不声称通过。
- **下轮（明确待办）**：真正的 12 个月逐月大气/水汽平流循环（含月度海陆热力滞后、蒸发、水汽平流、迎风坡/雨影、逐月风与 SST），当前仍为 2 季场重构、wind 仍谐波；meta warnings 保留说明。此项本轮未动。

## 诚实的指标说明

- 本轮默认参数改回未调后，Earth 指标会与 P1 报告（`earth_physics_validation.json`）不同：那份图使用的是 Earth-tuned 版本；**中高终稿不以旧图作为新默认指标**。要复现旧图，请在 Earth 预设中 opt-in 地球参数。本轮未重新生成默认 Earth 对比图。
- `presets.js` Earth 预设才是 Earth 校准入口；其他 preset 只使用通用默认。
