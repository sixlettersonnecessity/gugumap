# GEO ATLAS STUDIO · 通用地理 · 气候 · 水文 16K 编辑器（须知侧 P1）

> 任务编号：**XUZHI-STUDIO-P1-001**
> 接口协议：**GEO-CONTRACT-001《联合数据接口协议 v1.0》**（等距圆柱 / 任意非 2:1 尺寸 / float32 小端）
> 物理引擎：uuz 交付前使用协议兼容 **Mock 引擎（engine/engine_cli.js）** 兜底，交付后可零改动切换真实 uuz engine_cli.js。

工程目录：本目录（单仓布局中为 `studio/`；独立工作区中为 `geo_editor_studio/`）。不依赖任何特定世界观数据，可独立运行，也可与同级 `../engine/` 联调。

---

## 1. 快速开始

环境要求：

- Python 3.10+，依赖见 requirements.txt（numpy / Pillow / pytest）
- Node.js（物理引擎 engine_cli.js 运行所需；探测顺序：环境变量 `GEO_EDITOR_NODE` → `PATH` 中的 node → 当前 Python 环境 Playwright 自带的 node → 常见系统安装路径）

启动：

    cd studio          # 独立工作区中为 cd geo_editor_studio
    python -m pip install -r requirements.txt
    python server.py --port 8765

浏览器打开 http://127.0.0.1:8765/ 。首次启动若 projects/ 为空会自动生成默认演示工程 terra_nova（1024×560，程序造陆 + Priority-Flood D8 河网）。

引擎探测顺序：环境变量 `GEO_EDITOR_ENGINE_CLI` → 单仓同级 `../engine/engine_cli.js` → 本目录内置 Mock `engine/engine_cli.js`。uuz 交付后把 `engine_cli.js` 放到单仓 `engine/` 即可自动切换；也可用环境变量显式指定（PowerShell）：

    $env:GEO_EDITOR_ENGINE_CLI = "..\\engine\\engine_cli.js"   # 可选；单仓默认自动探测
    $env:GEO_EDITOR_NODE = "C:\\Tools\\nodejs\\node.exe"       # 可选
    python server.py --port 8765

Terrain Diffusion 精炼插件：设置 `GEO_TERRAIN_DIFFUSION_DIR` 指向本地工作区，或使用同级相对路径 `../terrain_diffusion_work`；未配置时自动禁用（界面显示 Pro 能力暂不可用），不影响其余功能。

---

## 2. 目录结构

    geo_editor_studio/
    ├─ server.py                 HTTP API（多线程）+ 异步重算任务 + 静态页面
    ├─ requirements.txt
    ├─ core/
    │  ├─ constants.py           协议常量、Peel 30 类、共享河宽律 river_width_px()
    │  ├─ io_utils.py            原子写（tmp+rename，Windows 并发读重试）、JSON/float32
    │  ├─ project.py             工程清单、Contract v1.0 打包/读取、任意尺寸、覆写文档
    │  ├─ terrain.py             程序造陆、5 笔刷、海岸保护、撤销、Priority-Flood+D8、河道 4 动作
    │  ├─ climate.py             输出校验、混合海岸降尺度、Peel 分类、覆写叠加、RK2 流线、explain
    │  ├─ render.py              16K 瓦片（256px+48px 外扩边距）、全图导出、河宽绘制
    │  ├─ gallery.py             1/7 月四联图、寒暖流季风图、罗宾逊海报、Terray 喂料/回烘
    │  ├─ importers.py           外部 DEM（GeoTIFF/PNG/bin）、Azgaar Full、GeoJSON 河流湖泊
    │  ├─ geotiff.py             自实现 float32 GeoTIFF 读写（NoData -9999 海洋镂空）
    │  └─ runtime.py             Node / engine_cli.js / GPU 能力探测、引擎调用
    ├─ engine/
    │  └─ engine_cli.js          Mock uuz 物理引擎（单仓 ../engine/engine_cli.js 存在时优先）
    ├─ web/
    │  ├─ index.html             Dark Atlas 单页界面
    │  ├─ styles.css
    │  └─ app.js                 画布渲染、三模式互斥、手绘工具链、图册、悬停
    ├─ projects/
    │  └─ terra_nova/            默认演示工程（Contract v1.0 标准目录）
    ├─ screenshots/              4 张实机验收截图
    └─ tests/                    核心 pytest + 真实浏览器 E2E + 截图脚本

---

## 3. 功能清单

### 3.1 严格三选一互斥工作模式

- 浏览查看：左键平移、滚轮缩放、悬停查询；零雕刻零改河。
- 地形雕刻：仅此模式左键刷地形。5 笔刷：抬山 / 压平 / 挖深海湾 / 平滑 / 橡皮擦；海岸保护默认开启；Ctrl+Z 或 [↶ 撤销] 同时恢复 DEM 与雕刻笔数；支持 [河流反推分水岭造山带]。
- 河道编辑：4 动作——连续自由画河（抽稀 + Chaikin 平滑）、选中一笔重画（保留 river_id / 名称 / 级别，替换为新几何并更新 width_scale）、橡皮扫除、微调节点比例软拖（±1 节点 0.55、±2 节点 0.25；节点默认隐藏，勾选 [显示节点] 后可拖）。河道模式空白点击绝不触发地形雕刻；可一键清空自动 D8 河并保留手绘河。

### 3.2 共享河宽律（前后端 / 瓦片 / 导出 / 海报一致）

    宽度 px = max(0.35 × (W/1024), (base + (mouth - base) × f^0.85) × width_scale × (W/1024))

- 3 级：1·大江主干 1.0→5.0 px；2·一级支流 0.7→2.6 px；3·细溪 0.5→1.3 px；沿程比例 f∈[0,1] 自源头到河口渐宽。
- width_scale 合法范围 0.5–3.0（界面滑杆 0.50×–3.00×）。

### 3.3 自动河网与程序造陆

- 程序造陆：周期经度分形噪声 + 山脊/细部多尺度细节，任意非 2:1 尺寸。
- 自动 D8 河网：Priority-Flood 填洼 → 最陡下降 D8 → 累积流量阈值，24 条主干/支流，source_type=auto_d8。

### 3.4 气候、海洋与覆写

- 降尺度混合海岸海陆隔离：纯陆格 sst/salinity 为 NaN（严禁 0），纯陆 ocean_u/v=0.0；纯海格只读 SST，不读陆地气温；陆地按 DEM -6.5°C/km + 迎风/雨影；降水恒 ≥ 0。
- Peel 30 类中文动态图例；海洋格不参与陆地分类（255）。
- climate_overrides.json 仅须知侧读写，uuz 重算/打包永不覆盖；覆写只作用于陆地，支持 Δ气温 / 降水× / 土壤Δ / 强制气候类 / 标签，重读输出后自动叠加。
- RK2 零上陆流线：仅海洋格，SST 暖流/寒流着色，跨 ±180° 断线防伪影；JSON 严格无 NaN。
- 悬停实时解释：海拔、气候中文名、年均温/年降水、土壤湿度、uuz-explain 物理解释与覆写标注。

### 3.5 渲染、图册与 Terray

- 瓦片 256 px + 脏瓦片 48 px 外扩边距裁切修缝；任意尺寸 tile_layout 不写死 2:1；支持地形 / 柯本气候 / 白模 / Terray 正射图层。
- 图册：1/7 月气温降水四联图、寒暖流与季风航海图、罗宾逊世界海报（分层设色 / 白模），全部按最新地形与手绘河网重生成，海报标题跟随工程名。
- Terray 对接：导出喂料 GeoTIFF（海洋 NoData -9999 镂空）；导入正射 PNG 回烘 assets/tiles_terray 瓦片。
- 导入：GeoTIFF（-9999 映射深海）/ 8/16-bit PNG / Float32 .bin / Azgaar Full JSON（含 grid-only fallback）/ GeoJSON 河流、湖泊、多边形 DEM。
- 行星参数面板写入 project.json；世界观/剧情扩展包 gross_extension 默认关闭，纯净通用版不依赖任何特定世界观数据。

---

## 4. Contract v1.0 关键约定

- 坐标：等距圆柱，行优先 index = y*width + x；三维数组 [m][y][x]，m=0..11 对应 1–12 月；y=0 为 +90°N，x=0 为 -180°W，东西周期。
- 所有 .bin 为 IEEE-754 小端 float32；uuz 输出使用 tmp + rename 原子写。
- 工程目录：

      project.json
      dem_highres.bin
      dem_engine.bin
      land_fraction_engine.bin
      rivers.geojson
      water_lakes.geojson
      climate_overrides.json
      climate_output/
        climate_meta.json            schema_version = geoeditor-climate-output-v1.0
        temp_monthly_c.bin           precip_monthly_mm.bin
        sst_monthly_c.bin            wind_u_monthly.bin
        wind_v_monthly.bin           ocean_u.bin
        ocean_v.bin                  upwelling.bin
        salinity_psu.bin             soil_moisture.bin
        cloud_cover.bin

- rivers.geojson 每条 Feature 必需属性：river_id、name、tier（1/2/3）、width_scale、source_type（auto_d8 | manual）。
- 引擎 CLI 契约：

      node engine/engine_cli.js --project <工程目录> --out <工程目录/climate_output>
      node engine/engine_cli.js --project <工程目录> --out <...> --explain <lon,lat>

  进度通过环境变量 GEO_EDITOR_PROGRESS 指向的 JSONL 文件上报（stage / percent / message）。

---

## 5. 自动化测试

核心测试（工程/协议/打包、非 2:1 任意尺寸、混合海岸海陆隔离、海陆 NaN/0 掩膜、河道空白点击零雕刻、重画保留与宽度、覆写隔离、Peel 30 类、RK2 流线、用途渲染接缝、图册、Terray、导入器）：

    python -m pytest tests -q --ignore=tests/test_browser_e2e.py

真实浏览器全流程 E2E（Playwright + 本机 Edge 无头；自动用独立端口启动新服务进程、创建 e2e_sandbox 沙盒工程并在结束后清理，不触碰 terra_nova）：

    python -m pytest tests/test_browser_e2e.py -q -s

- 驱动子进程统一使用当前解释器 `sys.executable`；运行 pytest 的 Python 需安装 `playwright`（`pip install playwright`，可复用本机 Edge/Chromium）。未安装时该浏览器用例自动跳过。
- 111 个检查点：三模式互斥、河道空白点击雕刻笔数=0 与 terrainApplyCalls=0、3 级手绘河持久化、重画保留 river_id/名称/级别并更新 width_scale、橡皮扫除、节点比例软拖、清空自动 D8 河保留手绘河、抬山与 Ctrl+Z 撤销（DEM checksum 恢复）、覆写与重算后不丢失、uuz-explain 悬停/土壤湿度、Peel 30 类中文图例、图册 4 图加载、Terray 正射回烘、保存打包、无 console/page error。

全量测试：

    python -m pytest tests -q

验收截图重生成（需同一 Python 安装 numpy / Pillow / Playwright；自动创建并清理临时 showcase_atlas 工程）：

    python tests/make_screenshots.py

---

## 6. 验收截图（screenshots/）

    01_pristine_startup.png        纯净通用开局（默认 terra_nova 工程，浏览模式 / 地形图层）
    02_river_redraw_3tiers.png     河道编辑：自由重画大江主干（保留 ID，2.40×）+ 3 级明显宽度对比
    03_gallery_poster_modal.png    图册弹窗：四联图 / 季风航海图 / 罗宾逊分层设色与白模海报 / Terray 对接
    04_uuz_closed_loop.png         联调闭环：改地形 + 画大河 → 触发 engine_cli.js → 柯本气候 30 类图例
                                   + 零上陆流线 + 悬停土壤湿度 / uuz 解释 / 手动覆写「龙脊暖谷」

---

## 7. 说明与边界

- Mock 引擎用于协议双向联调（输入 dem_engine / land_fraction / rivers / lakes，输出 12 个月标准文件与 explain），其物理精度不代表最终 uuz；接入真实 uuz 后无需改前端与 Contract 打包逻辑。
- 已支持 16384×8192 / 16384×7168 等 16K 工程元数据、打包与瓦片布局（如 64×28），交互演示默认 1024×560 以保证普通机器流畅。
- Windows 上并发读取时 os.replace 可能瞬时 PermissionError，core/io_utils.py 已带短退避重试，避免接口偶发 500。
- 可移植性：路径均通过环境变量或相对目录探测，不含本机私人绝对路径；`.gitignore` 已排除虚拟环境、`projects/`、`screenshots/` 与二进制大产物。

---

## 8. WebGL2 实时卫星材质渲染器（XUZHI-RENDER-WEBGL2-001）

- 第五图层模式 **实时卫星 (WebGL2)**：底层 `<canvas id="glTerrain">`（WebGL2 实时地形/微材质）+ 顶层透明 `<canvas id="overlay2d">`（Canvas2D 矢量河网/洋流/经纬网/选中框/画笔/悬停），共用同一相机，缩放范围 0.8×–40×；浏览器不支持 WebGL2 时自动提示并回退烘焙瓦片。
- 数据贴图由服务端按工程动态生成并缓存到 `projects/<name>/cache/webgl/`：`RG8` 16 位高程（R 高字节 / G 低字节 / B 陆海湖掩膜 / A 湿润提示，往返误差 < 0.5 m，默认 1024×560 工程双三次平滑升采样至 4096×2240）、RGBA 气候/坡度权重（湿润度 / 归一化温度 / 宏观坡度 / 林草权重，跟随真实气候与雨影；无气候输出时使用纬度+递减率回退）。
- 6 组 512×512 无缝微材质（`scripts/prepare_materials.py` 基于 EOX Sentinel-2 Cloudless 2016，CC BY 4.0，署名与修改说明见 `web/assets/materials/SOURCES.md`）：`plains_fertile` / `forest_canopy` / `steppe_arid` / `rock_alpine` / `snow_ice` / `ocean_bed`，每组 albedo + micro_height（RGB：R=微高度，G/B=预计算微法线 XY）。
- GLSL：六边形 3 采样随机旋转/偏移 Hex-Tiling（方差归一保对比度/亮度）、Height-Based Texture Splatting（`weight_i + micro_height_i * depth_factor` 竞争性窄窗口混合）、RG8 3×3 宏观法线 + 微法线扰动、低角度暖阳 + 冷石板蓝灰半球环境光、低频 Macro Variation。
- 实时滑块：太阳方位角 0°–360°、太阳高度角 8°–75°、起伏夸张 0.5×–4.0×、材质平铺密度 0.5×–3.0×（60–144 FPS 零烘焙延迟）。
- 服务端接口：`/api/webgl/manifest`、`/api/webgl/height`、`/api/webgl/weights`。
- 新测试：`test_rg8_height_packing_precision`（往返误差 < 0.5 m）、`test_materials_manifest_and_attribution`（尺寸/成对/CC BY 4.0 署名）、`test_weights_packing_and_project_textures` 等。
- 验收截图与真实浏览器验证（需先启动 `python server.py --port 8765` 且 `terra_nova` 已重算气候；需 Playwright + 本机 Edge）：

      python tests/webgl_screenshots.py --base-url http://127.0.0.1:8765

  输出到 `screenshots/`：`webgl_01_overview.png`、`webgl_02_zoom_12x.png`、`webgl_03_extreme_30x_snow_rock.png`、`webgl_04_sun_angle_compare.png`（含硬件 GPU 真实 FPS 与 15°/50° 对比）及 SwiftShader 软件渲染校验图 `webgl_swiftshader_check.png`；脚本同时断言无 pageerror / console error、无外网请求、非黑屏。

---

## 9. 宏观山体长投影与可选人文层（XUZHI-RENDER-WEBGL2-002）

- 默认太阳方位角改为制图学黄金标准 315°（西北左上）、高度角压低至 20°；Fragment Shader 沿太阳方向 16 步 RG8 高度场光线步进，生成坡度空间柔和半影的跨谷长投影，背阴谷底保留冷石板蓝灰透光与薄雾，不压成死黑。
- 宏观/微观法线解耦：micro_normal 克制至 0.44×，强化宏观山坡阴影（macroExag 132× × 宏观起伏对比）与 8 向双线性多半径山谷 AO；低谷叠加极轻冷蓝灰薄雾（≤0.12），1700m 以上高峰更通透。
- 新增实时滑块：长投影强度（0–1.5，默认 1.00×）、宏观起伏对比（0.4–2.0，默认 1.00×），零延迟预览。
- 无缝微材质库共 11 组、整库统一 1024×1024（约 30.9 MiB）：7 组基础地形材质（原 512 母版经 LANCZOS 升采样，因 WebGL2 TEXTURE_2D_ARRAY 各层须同分辨率）+ 3 组 z=12 真实碎田样本（诺曼底 / 卢瓦尔林篱、托斯卡纳丘陵、川西林盘，EOX Sentinel-2 Cloudless 2016，CC BY 4.0）+ 1 组开源 Poly Haven farm_soil（CC0 1.0）；农田材质槽位（MATERIAL_IDS 第 7 槽）改用 normandy_hedgerow，其 micro_height 混入 28% CC0 耕土位移；完整署名与修改说明见 web/assets/materials/SOURCES.md，重建脚本：scripts/prepare_materials.py → scripts/prepare_polish_materials.py → scripts/prepare_art_polish_library.py。
- 独立人文掩膜 human_landuse RGBA（R=耕地、G=城镇、B/A 保留）；按适宜度（低海拔平原、湿润、温暖、缓坡、近河）取局部峰值最多 22 座城镇（最小间距 2.2°），道路为陆上 Kruskal MST + 本地链路；双层 guard（纹理分辨率 + 降采样回原生分辨率后再次施加）保证 4,000m 以上雪山与陡坡零误铺（high_altitude_farm/town/human_pixels、steep_human_pixels 均为 0）。
- UI [人文叠加（农田 / 城镇 / 道路）] 默认关闭（保持 100% 纯自然地理），开启时在低地河谷以 Hex-Tiling + Height-Blend 融合农田并切换 Canvas2D 人文图层；[按适宜度生成测试农田 / 城镇] 可换 seed 重新分布；Canvas2D 城镇/道路 LOD：远景小点 + 白描边地名，约 8× 以上绘制中世纪城邦矢量（城墙环 / 棱角堡垒 / 放射主街 / 红陶瓦与深石板街区多边形 + 淡东南投影，朝河一侧城墙贴合河道）与柔和连城土路，可一键隐藏（与显示河网、洋流同列）。
- 服务端接口：/api/webgl/manifest（含 human_stamp / human_stats / human_vectors）、/api/webgl/human_landuse、POST /api/webgl/human/generate。
- 新测试：tests/test_webgl_textures.py 增补 farmland_patchwork 色调/接缝、RGBA 人文掩膜与高海拔/陡坡零误铺、rebuild_human(seed=3) 等断言。
- XUZHI-ART-POLISH-001（美化与交互升级）：① 新增顶层画布 #overlayTop（位于 cloudLayer 之上），地名与图标层改画在其上，云层不再遮挡标注，并修掉地图顶边约 5px 的云层裁剪横缝；② core/labels.py 默认过滤“手绘河 586”类机器编号河名与单字碎河名，collect_labels 以同名同位点（eps=1e-4）合并去重 bookmarks.json 与 labels.json；③ 地图上单击 / 双击任意文字或图标标注即弹出轻巧行内编辑卡（中文名 / 双语副标 / 预设 / 14 枚图标 / minZoom / 字号 / 拖动点位与弧线控制点 / 删除或隐藏），改完即时刷新画布；④ 农田材质槽位改用真实碎田（诺曼底林篱）并整库统一 1024×1024，接入既有 Hex-Tiling + Height-Blend；⑤ zoom ≥ 8 渲染确定性种子的中世纪城邦矢量（城墙 / 堡垒 / 放射主街 / 红陶瓦街区），远中景仍为 ATLAS_ICONS 古典图标。
- 验收截图脚本（需先启动新服务；--old-base-url 指向 002 之前的渲染器 7689140 以生成修复前同机位对照；需 Playwright + 本机 Edge）：

      python tests/webgl2_screenshots.py --base-url http://127.0.0.1:8765 --old-base-url http://127.0.0.1:8766

  输出到 screenshots/：webgl2_v2_before_after_relief.png（修复前 205°/38° 无长投影 vs 修复后 315°/20° + 16 步长投影 + 谷底微雾 + 宏微分离，同机位 -16.0°,36.0° @ 12×）、webgl2_v2_farmland_and_city.png（人文叠加开启 14× 低地河谷农田/城镇/土路 + 30× 雪山零误铺 inset）、webgl2_v2_swiftshader_check.png；脚本断言默认参数/滑块/按钮生成往返/长投影开关差分/人文低地差分/雪山差分≈0/无报错无外网请求/FPS。

- XUZHI-SOIL-002（主导优势土壤图层收尾）：`[分析图层 ▾]` 菜单项改名「主导优势土壤（WRB 17类）」，WebGL2 与 Canvas2D 两套底图下均为半透明叠合地形晕渲（alpha 0.78），海洋与湖泊保持纯水域着色（土壤瓦片 alpha=0，绝不染陆地土壤色）；17 类 WRB 配色重排为互相拉得开的色带（最小配对 CIE76 ΔE 15.6，单测阈值 ≥12），并新增 WRB 短码表 CH/FL/LV/KS/VR/CA/FR/NT/PZ/HS/GL/SC/AR/LP/CR/AN/AT；动态图例卡按陆地占比降序列出当前工程实际出现的土类（色块 + 中文名 + WRB 短码 + 陆地占比 %，图例体内滚动）；悬停 / 点选任意陆地格时，左下极简悬浮胶囊与右上探查卡同步显示「主导土类 X 62%（伴生: Y 24% · Z 14%）」；无气候输出的工程优雅空态（提示先重算气候，零 NaN、零崩溃）。
- 验收截图：screenshots/soil_dominant_layer_live.png（terra_nova 实拍：主导优势土壤分带 + 山体晕渲 + 完整 WRB 图例 + 悬停主/伴生读数；0 console error / 0 pageerror / 0 外网请求）。

