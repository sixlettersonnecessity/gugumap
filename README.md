# GEO ATLAS STUDIO · 联合开发 Monorepo（studio × engine）

> 私有共享仓库，用于 **须知**（16K 交互前端与地形/渲染工具链）与 **uuz**（通用物理气候与海洋引擎）按统一契约联调。
> 接口契约：[docs/01_GEO-CONTRACT-001_联合数据接口协议_v1.0.md](docs/01_GEO-CONTRACT-001_联合数据接口协议_v1.0.md)

---

## 1. 仓库结构

    geo_climate_editor_repo/
    ├─ studio/                 须知侧：GEO ATLAS STUDIO 源码、内置 Mock 引擎与测试（XUZHI-STUDIO-P1-001）
    ├─ engine/                 uuz 侧：真实物理引擎目录（当前仅 README 占位，待 UUZ-ENGINE-P1-001 填充）
    ├─ docs/                   联合数据接口协议 v1.0、双方任务书
    ├─ .gitignore
    └─ README.md

- `studio/` 不含 `projects/` 缓存、`screenshots/`、`__pycache__/`、`.pytest_cache/` 或虚拟环境；默认演示工程 `terra_nova` 在首次启动时自动生成。
- `engine/` 当前仅占位，真实引擎由 uuz 在独立分支填入 `engine/engine_cli.js`。

---

## 2. 快速开始（studio）

环境要求：Python 3.10+（numpy / Pillow / pytest）；物理引擎运行需要 Node.js。

    cd studio
    python -m pip install -r requirements.txt
    python server.py --port 8765

浏览器打开 http://127.0.0.1:8765/ 。首次启动若 `studio/projects/` 为空，会自动生成默认演示工程 `terra_nova`（1024×560）。

运行时探测均为跨机器可移植规则：

- **Node**：`GEO_EDITOR_NODE` → `PATH` 中的 node → 当前 Python 环境 Playwright 自带 node → 常见系统安装路径。
- **物理引擎**：`GEO_EDITOR_ENGINE_CLI` → 单仓同级 `../engine/engine_cli.js` → `studio/engine/engine_cli.js`（内置 Mock 兜底）。uuz 提交 `engine/engine_cli.js` 后自动切换，无需改前端或打包逻辑。
- **Terrain Diffusion 精炼插件**：`GEO_TERRAIN_DIFFUSION_DIR` 或同级相对目录 `../terrain_diffusion_work`；未配置时自动禁用，不影响其余功能。

---

## 3. 分支与协作约定

1. `main` 初始骨架：`studio/` 已按 `XUZHI-STUDIO-P1-001` 交付并通过全部自动化测试；`engine/` 为占位。
2. **uuz 在独立分支开发**（建议 `feature/uuz-engine-p1-001`）：按 `UUZ-ENGINE-P1-001` 在 `engine/` 填充 `engine_cli.js` 与纯物理模块，不修改 `studio/` 内部源码。
3. **须知侧**负责 `studio/` 与 `docs/` 契约维护；接口变更先修订契约文档并双方确认。
4. `climate_overrides.json` 仅由 studio 侧读写，uuz 引擎禁止修改或删除。
5. **禁止提交大产物与本地环境**：`projects/`、`screenshots/`、`.venv/`、`__pycache__/`、`*.bin`、`*.npy`、`*.tif*`、`*.sqlite*`、`*.db`、`*.log`、`.env*` 等已列入 `.gitignore`。

---

## 4. 文档索引

- `docs/01_GEO-CONTRACT-001_联合数据接口协议_v1.0.md`：联合数据接口协议 v1.0（双方共同依据）。
- `docs/02_XUZHI-STUDIO-P1-001_须知侧开发任务书.md`：须知侧 P1 任务书（同仓归档版，已清洗本机路径与私有工程名）。
- `docs/03_UUZ-ENGINE-P1-001_引擎侧任务书.PENDING.md`：uuz 侧任务书占位（原始任务书正文未随当前资产归档，待补）。

---

## 5. 验证

    cd studio
    python -m pytest tests -q

- 核心测试 + 真实浏览器 E2E：需运行 pytest 的同一解释器安装 `playwright`（可复用本机 Edge/Chromium；未安装时 E2E 自动跳过）。
- 验收截图：`python tests/make_screenshots.py`（需同一 Python 安装 numpy / Pillow / Playwright；输出到 `studio/screenshots/`，默认被 Git 忽略）。
- 清洗后的 `studio/` 已验证：**61 passed**。
