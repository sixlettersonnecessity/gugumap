# Third-party notices / 第三方声明（当前版 v1.9.1）

> 本文件为 2027-01-01 逐项核对后的当前声明；旧阶段说明已归档到 `docs/history/`。

| 来源 | 当前用途与位置 | 许可 | 核对结论 |
|---|---|---|---|
| `planet-simulation`（星球推演 · 世界生成器） | 历史参考：旧海岸环流函数 `computeCurrentsCoastal()` 已于 v1.9.2 从 `engine/model.js` 删除；当前仅用 `computeOceanCurrentsSM()`/solveStommelMunk 纯 SM | PolyForm 不再适用于运行源码（历史 LICENSE 仅归档） | ✅ 遗留 PolyForm 来源函数已删除 |
| `Geo Climate Studio Open Source` v1.0 | `simulatePrecipitationGeo()` 是旧 2 季引擎中 20% 分量的来源；Geo 风格的 12 月 PW 思路启发了 `engine/monthly_core.js` | MIT | ✅ 保留 MIT LICENSE；当前默认降水为 15% 逐月核心 + 85% 旧两季气候态混合，不是纯 Geo 最终输出 |
| `climlab 0.9.2` | RH 三层云量诊断、AplusBT 风格 OLR/短波、迭代云辐射反馈；`engine/monthly_core.js` 的云量反馈 | MIT | ✅ 保留 LICENSE；当前辐射反馈已进入温度/SST 和逐月主耦合（不再只是诊断）；不含 climlab 源码或 Python 运行时 |
| `jax-gcm`（Apache-2.0） | `references/jax_gcm_betts_miller.py` 等为下载参考；`engine/betts_miller.js` 是按其结构重写的 JS 3 层 SBM 骨架（未接默认） | Apache-2.0 | ✅ 新增声明；保留 Apache LICENSE；未打包 JAX 源码，JS 重写参考其公式/结构 |
| `Isca`（GPLv3） | `references/isca_simple_betts_miller.rst` / `isca_betts_miller.f90` 仅作只读算法参考；**未把 Isca 源码复制进运行代码** | GPLv3 | ✅ 参考文件与声明保留；不得把 Isca Fortran 直接复制进本项目 |
| Peel et al. (2007) | Köppen–Geiger 30 类分类体系/配色署名 | CC BY 4.0 | ✅ 保留署名 |
| Anderson acceleration | 仅参考 `andacc` 用户指南 / `cvxgrp/aa`（MIT）文献，无第三方 Anderson 源码打包进本包 | 算法公开 / 参考许可各自适用 | ✅ 当前代码未包含第三方 Anderson 实现（后续自实现时保留声明） |

说明：

- 本包不包含 Python 气候引擎 `climate_sim.py` 的运行路径；旧 Studio 的 Python 气候层由 JS 引擎替代。
- `engine/model.js`、`mapping.js`、`renderer.js`、`server.js` 是 JS 重写/合并代码；MIT/PolyForm 原始许可与版权声明保留在各子目录。
- **v1.9.2 已删除 PolyForm 来源的 `computeCurrentsCoastal()` 函数体及调用**；当前仅保留独立重写的纯 SM `computeOceanCurrentsSM()`/solveStommelMunk；原 `third_party/planet-simulation/LICENSE` 仅作为历史许可存档。
- 新增第三方资料目录：`references/` 含 jax-gcm / Isca 文档；`third_party/jax-gcm/`、`third_party/isca/` 见对应 NOTICE。
