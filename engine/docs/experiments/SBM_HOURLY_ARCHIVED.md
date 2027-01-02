# SBM 小时级内子步实验 — 已封存（非默认）

日期：2027-01-01
状态：**代码保留，默认关闭；不在默认 Earth 验证路径中**

## 实验配置

- 8 层 SBM prognostic T/q 柱；
- 外层水循环子步 48h；
- SBM 内层每个小时调用一次（48h 内层循环 48 次）；
- `tau_bm = 7200 s` 原始默认，不再使用 6 天有效 tau；
- LCL bisection + 虚拟温度浮力 + do_envsat=true qref；
- 滤波、SoA active-list、warm-start、Anderson、静态缓存保持。

## 实测性能（Earth 280×140，1991–2020 验证）

| 配置 | wall time | monthlyCoupling |
|---|---:|---:|
| 8 层，48h 单次 SBM（默认） | 49.1 s | 3 iterations, maxResidualK 0.0978, converged |
| 8 层，小时级 SBM 内子步（本次封存） | **1546.3 s（25.8 分钟）** | 3 iterations, maxResidualK 0.0967, converged |

相对默认 48h：**约 31.5× 性能代价**。

## 改善幅度（1991–2020 新观测）

| 指标 | 48h 默认 | 小时级 |
|---|---:|---:|
| 年均温 bias / RMSE / r | −0.024 / 6.409 / 0.9432 | −0.004 / 6.426 / 0.9429 |
| 年降水均值 | 1013.6 mm (+297.1) | 1006.6 mm (+290.2) |
| 年降水 RMSE / r | 1783.7 / 0.1938 | 1769.2 / 0.1977 |
| 1 月降水 r | 0.1732 | 0.1755 |
| 7 月降水 r | 0.0860 | 0.0883 |

结论：小时级只带来微小改善（降水 r +0.004，bias 改善约 7 mm），代价为 31.5× 墙钟时间；不足以补偿成本。降水仍偏湿 +290 mm，r 仍约 0.198。后续由接手智能体判断是否重启用其他时间积分/硬件加速。

## 如何重新启用（不删除）

`engine/monthly_core.js` 的默认逻辑：
- 默认：`hourlyArchiveEnabled=false`，`innerHours=dtDays*24`，`tauBmSeconds=6*86400`，相当于每 48h 水循环子步调用一次 SBM；
- 重启用：在调用参数中设置
  ```js
  { sbmHourly: true }          // 内层默认 1 h，tau 默认 7200 s
  // 或显式
  { sbmInnerHours: 1, sbmTauSeconds: 7200 }
  ```
- 代码路径和 `sbm_kernel.js` 8 层 kernel 均保留，没有删除；
- 若要恢复为默认，必须重新评估成本/收敛并更新验证与文档，不能静默恢复。
