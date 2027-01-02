# Third-party notice: planet-simulation (星球推演 · 世界生成器)（清理后）

本项目早期版本的 `computeCurrentsCoastal()` 参考过来自 planet-simulation 的 `oceanTransport()` 思路（PolyForm Noncommercial 1.0.0）。

## v1.9.2 清理状态

- `computeCurrentsCoastal()` 函数体及调用已于 2027-01-01 从 `engine/model.js` **删除**；
- 当前只保留独立重写的纯 Stommel–Munk 函数 `computeOceanCurrentsSM()` 与 `solveStommelMunk()`，不含 PolyForm 来源代码；
- 本目录的 `LICENSE`/`NOTICE.md` 仅作为历史许可存档保留，不再约束当前运行源码；
- 如商业发布，仍建议法务复核历史记录。
