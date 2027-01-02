# Geo Climate Studio (MIT) — 使用说明（当前版核对）

本项目参考了 Geo Climate Studio Open Source v1.0 的以下思路/结构：
- `engine/climate_sim.py` 的可降水量平流、海陆蒸发、地形坡面抬升与下沉干燥；
- Geo 风格四皮肤/瓦片/流线呈现与 Peel 30 类输出；
- 原项目：Geo Climate Studio Open Source v1.0；MIT（见本目录 `LICENSE`，版权人 “Geo Climate Studio Contributors”）。

## 当前代码状态（2027-01-01）

- `engine/model.js` 的 `simulatePrecipitationGeo()` 仍存在：它是**旧两季快速引擎中 20% 的 Geo 分量**（80% 快速土壤桶 + 20% Geo PW，`precipScale` 默认 1.0，Earth 预设 0.95）；
- 旧两季方案不是当前唯一的 12 个月降水；`engine/monthly_core.js` 新增了 12 月逐月 PW 水汽收支核心（半拉格朗日平流、MFC、瞬变涡旋扩散、蒸发/地形/土壤/云）；
- **当前 stdin/stdout 输出口径**：`engine_cli.js` 的月降水是 **15% 逐月核心 + 85% 旧两季物理降水气候态** 的 interim hybrid（`monthlyPrecipCoreWeight=0.15`）；不是纯 Geo 最终输出，也不是纯 12 月核心；
- 原 Geo 的 12 个月方案在旧两季引擎中被压缩为 1/7 月；`monthly_core` 的 12 月核心为另建的物理实现，不复制 Geo 源文件；
- MIT 许可允许使用、修改、分发；本目录保留原始版权与许可声明。
