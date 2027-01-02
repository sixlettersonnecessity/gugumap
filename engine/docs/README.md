# 文档索引

## 当前状态与验证

- [`HANDOFF_MOUNTAINS.md`](HANDOFF_MOUNTAINS.md)：当前候选山脉物理版的接续状态、实测结果和仍未完成项。
- [`MOUNTAINS_INTERFACE.md`](MOUNTAINS_INTERFACE.md)：当前山地物理模块的接口、单位、质量闭合口径。
- [`MOUNTAINS_ENGINEERING.md`](MOUNTAINS_ENGINEERING.md)：工程改动与剩余事项。
- [`PRINCIPLES.md`](PRINCIPLES.md)：生成机制原则（Earth 只作校准样本）。
- [`mountains_earth_validation.png`](mountains_earth_validation.png)：当前 Earth 280×140 对比图。

当前版本 **1.9.4-contract-integration**：补上只读 `--explain`、湖泊淡水掩膜、双通道进度、
严格季风湿阈值、风生 Stommel–Munk；详见根 `README.md`。

当前验证入口是 `reports/current/README.md` 与
`reports/current/mountains_earth_280x140.json`。同目录中的旧图/JSON 是
上一轮实验记录，不能当作本版结果；历史交付文件只作追溯。

## 原始协作文档

- [`contracts/GEO-CONTRACT-001_联合数据接口协议_v1.0.md`](contracts/GEO-CONTRACT-001_联合数据接口协议_v1.0.md)：
  须知 × uuz 的联合接口协议原文。
- [`contracts/UUZ-ENGINE-P1-001_uuz侧物理引擎开发任务书.md`](contracts/UUZ-ENGINE-P1-001_uuz侧物理引擎开发任务书.md)：
  找回的 uuz 侧第一阶段任务书原文。它描述的是山脉任务之前的引擎基础开发要求。

## 历史归档

`docs/history/` 与 `reports/history/` 仅用于追溯，不是当前验证。

## 发布包未包含

- 第三方参考资料目录 `references/`（约 36 MB 的下载仓库、网页和参考源码）：
  不参与运行时，也不随本发布包上传；第三方许可声明保留在 `third_party/`。
- `examples/` 下的 `.bin` 输入/输出及 `data/earth_mountains/*.zip`：不提交生成物与校准压缩包。
  用 `node tools/example_inputs.cjs` 从 `data/*.json` 重建输入，运行 CLI 生成输出；
  560×280 仍延后，说明见 `examples/earth_560x280/README.md`。
