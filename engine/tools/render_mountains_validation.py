#!/usr/bin/env python3
"""Render the mountain-mode Earth validation maps and budget summary.

Uses Pillow only (no matplotlib): observed/model/difference maps for annual
precipitation and mean temperature, plus the measured closure diagnostics.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent


def parse_args():
    p = argparse.ArgumentParser()
    p.add_argument("--report", default=str(ROOT / "reports/current/mountains_earth_280x140.json"))
    p.add_argument("--out", default=str(ROOT / "examples/earth_280x140/climate_output"))
    p.add_argument("--output", default=str(ROOT / "docs/mountains_earth_validation.png"))
    return p.parse_args()


def font(size: int, bold: bool = False):
    candidates = [
        Path("C:/Windows/Fonts/msyhbd.ttc" if bold else "C:/Windows/Fonts/msyh.ttc"),
        Path("C:/Windows/Fonts/segoeui.ttf"),
        Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),
    ]
    for candidate in candidates:
        if candidate.exists():
            try:
                return ImageFont.truetype(str(candidate), size)
            except OSError:
                pass
    return ImageFont.load_default()


def cmap(values, stops):
    """values in [0,1], stops [(pos,(r,g,b)), ...] -> HxWx3 float."""
    out = np.empty(values.shape + (3,), dtype=np.float32)
    for c in range(3):
        out[..., c] = np.interp(values, [s[0] for s in stops], [s[1][c] for s in stops])
    return np.clip(out, 0, 255).astype(np.uint8)


PRECIP_STOPS = [
    (0.00, (248, 252, 255)), (0.12, (217, 237, 249)), (0.27, (147, 202, 232)),
    (0.43, (70, 158, 211)), (0.60, (25, 105, 180)), (0.77, (69, 61, 147)),
    (0.90, (122, 44, 126)), (1.00, (49, 14, 73)),
]
TEMP_STOPS = [
    (0.00, (49, 54, 149)), (0.20, (116, 173, 209)), (0.40, (222, 240, 248)),
    (0.50, (255, 255, 255)), (0.60, (254, 224, 144)), (0.80, (244, 109, 67)),
    (1.00, (165, 0, 38)),
]
DIFF_STOPS = [
    (0.00, (49, 54, 149)), (0.25, (142, 188, 222)), (0.50, (247, 247, 247)),
    (0.75, (242, 157, 137)), (1.00, (165, 0, 38)),
]


def norm(arr, lo, hi):
    return np.clip((arr - lo) / max(1e-12, hi - lo), 0, 1)


def draw_map(canvas, draw, arr, lo, hi, stops, x, y, w, h):
    rgb = cmap(norm(arr, lo, hi), stops)
    tile = Image.fromarray(rgb, "RGB").resize((w, h), Image.Resampling.BILINEAR)
    canvas.paste(tile, (x, y))
    draw.rectangle((x - 1, y - 1, x + w, y + h), outline=(55, 65, 81), width=2)


def draw_bar(canvas, draw, x, y, w, h, lo, hi, stops, label, fmt="{:.0f}"):
    t = np.linspace(0, 1, w, dtype=np.float32)[None, :]
    rgb = cmap(np.repeat(t, h, axis=0), stops)
    canvas.paste(Image.fromarray(rgb, "RGB"), (x, y))
    draw.rectangle((x - 1, y - 1, x + w, y + h), outline=(90, 100, 115), width=1)
    small = font(16)
    draw.text((x, y + h + 3), fmt.format(lo), fill="#374151", font=small)
    right = fmt.format(hi)
    tw = draw.textlength(right, font=small)
    draw.text((x + w - tw, y + h + 3), right, fill="#374151", font=small)
    lab = label
    tw = draw.textlength(lab, font=small)
    draw.text((x + (w - tw) / 2, y + h + 3), lab, fill="#374151", font=small)


def panel_title(draw, x, y, w, title, metric, unit, f_bold, f_small):
    draw.text((x, y), title, fill="#0f172a", font=f_bold)
    if metric:
        obs = metric["observed_mean"]
        model = metric["model_mean"]
        detail = f"观测 {obs:.1f} / 模型 {model:.1f} {unit}   bias {metric['bias']:+.1f}   RMSE {metric['rmse']:.1f}   r {metric['corr']:.2f}"
        draw.text((x, y + 29), detail, fill="#475569", font=f_small)


def main():
    args = parse_args()
    report_path = Path(args.report).resolve()
    report = json.loads(report_path.read_text(encoding="utf-8"))
    out = Path(args.out).resolve()
    output = Path(args.output).resolve()
    meta = json.loads((out / "climate_meta.json").read_text(encoding="utf-8"))
    obs_data = json.loads((ROOT / "data/earth-280x140-1991-2020.json").read_text(encoding="utf-8-sig"))
    W, H = meta["engine_grid"]["width"], meta["engine_grid"]["height"]
    N = W * H

    def f32(name):
        return np.fromfile(out / name, dtype="<f4").reshape(12, H, W)

    t_model_m = f32("temp_monthly_c.bin")
    p_model_m = f32("precip_monthly_mm.bin")
    t_model = t_model_m.mean(axis=0)
    p_model = p_model_m.sum(axis=0)
    obs = obs_data["obs"]
    t_obs = np.asarray(obs["tempAnnual"], dtype=np.float32).reshape(H, W)
    p_obs = np.asarray(obs["precipAnnual"], dtype=np.float32).reshape(H, W)
    dt = t_model - t_obs
    dp = p_model - p_obs
    metrics = report["metrics"]

    img = Image.new("RGB", (1800, 1150), "#f8fafc")
    draw = ImageDraw.Draw(img)
    f_title, f_sub = font(38, True), font(19)
    f_panel, f_metric, f_small = font(24, True), font(19), font(16)
    f_box, f_box_b, f_foot = font(21), font(22, True), font(16)
    draw.text((58, 20), "山脉物理候选版 · Earth 280×140 验证", fill="#0f172a", font=f_title)
    draw.text((60, 72), "同一物理核，非 Earth 固定订正｜1991–2020 陆地格点（模型陆海掩膜，cos 纬度加权）｜配色统一", fill="#475569", font=f_sub)

    xs = [75, 625, 1175]
    pw, ph = 500, 250
    p_hi = float(np.percentile(np.concatenate([p_obs.ravel(), p_model.ravel()]), 99.5))
    p_hi = max(1.0, p_hi)
    t_lo = float(np.percentile(np.concatenate([t_obs.ravel(), t_model.ravel()]), 1.0))
    t_hi = float(np.percentile(np.concatenate([t_obs.ravel(), t_model.ravel()]), 99.0))
    d_hi = max(1e-9, float(np.percentile(np.abs(dp), 99.0)))
    dt_hi = max(1e-9, float(np.percentile(np.abs(dt), 99.0)))

    y1_title, y1, y2_title, y2 = 104, 138, 433, 467
    panel_title(draw, xs[0], y1_title, pw, "观测 · 年降水", metrics["precip_annual"], "mm", f_panel, f_small)
    draw_map(img, draw, p_obs, 0, p_hi, PRECIP_STOPS, xs[0], y1, pw, ph)
    panel_title(draw, xs[1], y1_title, pw, "模型 · 年降水（候选山脉版）", metrics["precip_annual"], "mm", f_panel, f_small)
    draw_map(img, draw, p_model, 0, p_hi, PRECIP_STOPS, xs[1], y1, pw, ph)
    panel_title(draw, xs[2], y1_title, pw, "差值 · 年降水（模型 − 观测）", None, "mm", f_panel, f_small)
    draw_map(img, draw, dp, -d_hi, d_hi, DIFF_STOPS, xs[2], y1, pw, ph)
    draw_bar(img, draw, xs[0], 396, 210, 10, 0, p_hi, PRECIP_STOPS, "mm（P99.5 截断）")
    draw_bar(img, draw, xs[1], 396, 210, 10, 0, p_hi, PRECIP_STOPS, "共用色标")
    draw_bar(img, draw, xs[2], 396, 210, 10, -d_hi, d_hi, DIFF_STOPS, "对称差值", "{:+.0f}")

    panel_title(draw, xs[0], y2_title, pw, "观测 · 年均温", metrics["temp_annual"], "°C", f_panel, f_small)
    draw_map(img, draw, t_obs, t_lo, t_hi, TEMP_STOPS, xs[0], y2, pw, ph)
    panel_title(draw, xs[1], y2_title, pw, "模型 · 年均温（候选山脉版）", metrics["temp_annual"], "°C", f_panel, f_small)
    draw_map(img, draw, t_model, t_lo, t_hi, TEMP_STOPS, xs[1], y2, pw, ph)
    panel_title(draw, xs[2], y2_title, pw, "差值 · 年均温（模型 − 观测）", None, "°C", f_panel, f_small)
    draw_map(img, draw, dt, -dt_hi, dt_hi, DIFF_STOPS, xs[2], y2, pw, ph)
    draw_bar(img, draw, xs[0], 725, 210, 10, t_lo, t_hi, TEMP_STOPS, "年均温 °C")
    draw_bar(img, draw, xs[1], 725, 210, 10, t_lo, t_hi, TEMP_STOPS, "共用色标")
    draw_bar(img, draw, xs[2], 725, 210, 10, -dt_hi, dt_hi, DIFF_STOPS, "对称差值", "{:+.0f}")

    # Bottom numeric diagnostics box
    box = (58, 772, 1742, 1100)
    draw.rounded_rectangle(box, radius=16, fill="#ffffff", outline="#cbd5e1", width=2)
    bx, by = 82, 788
    all_pass = bool(report["checks"]["allSevenBudgetsPassed"])
    draw.text((bx, by), "闭合与耦合实测", fill="#0f172a", font=f_box_b)
    by += 32
    b = report["budgets"]
    budget_line = "  ".join(f"{k.replace('Budget','')}:{'PASS' if b[k]['passed'] else 'FAIL'}" for k in
                            ["waterBudget", "soilBudget", "snowBudget", "lakeBudget", "routingBudget", "saltBudget", "sstEnergyBudget"])
    draw.text((bx, by), budget_line, fill="#166534" if all_pass else "#b91c1c", font=f_box)
    by += 31
    mc = report["run"].get("monthlyCoupling") or {}
    rb = report["run"].get("radiativeBalance") or {}
    mon = report["run"].get("monsoonFeedback") or {}
    draw.text((bx, by), f"月耦合: converged={mc.get('converged')} ({mc.get('iterations')} 轮, 残差 {mc.get('maxResidualK', 0):.4g} K)   "
                        f"辐射: {rb.get('converged')}  季风: {mon.get('converged')}   elapsed {report['run'].get('elapsed_ms', 0)/1000:.1f} s",
              fill="#334155", font=f_box)
    by += 31
    m = report.get("mountainDiagnostics") or {}
    pr, sn, dr, og = m.get("pressure", {}), m.get("snow", {}), m.get("drag", {}), m.get("orographic", {})
    draw.text((bx, by), f"山脉模式 ON｜8 层压力柱逐格调整: SBM 顶 {pr.get('sbmTopLevelMinPa', 0)/1000:.2f}–{pr.get('sbmTopLevelMaxPa', 0)/1000:.2f} kPa，"
                        f"底 {pr.get('sbmBottomLevelMinPa', 0)/1000:.2f}–{pr.get('sbmBottomLevelMaxPa', 0)/1000:.2f} kPa",
              fill="#334155", font=f_box)
    by += 31
    draw.text((bx, by), f"地形降水年累计 {og.get('annualPrecipMm', 0):.0f} mm（占总量 {100*og.get('fractionOfTotalPrecip', 0):.2f}%）；"
                        f"背风抑制诊断量 {og.get('rainShadowSuppressedMm', 0):.0f} mm（保留水汽，不销毁 PW）",
              fill="#334155", font=f_box)
    by += 31
    draw.text((bx, by), f"雪储量（SWE）: 年降雪 {sn.get('annualSnowfallMm', 0):.0f} mm，年融雪 {sn.get('annualSnowmeltMm', 0):.0f} mm，"
                        f"峰值 {sn.get('peakStorageMm', 0):.0f} mm，平均覆盖 {sn.get('meanCoverOverLand', 0):.2f}",
              fill="#334155", font=f_box)
    by += 31
    draw.text((bx, by), f"Froude 拖曳: 平均月减速 {100*dr.get('meanMonthlyDecayFraction', 0):.2f}%，最大 {100*dr.get('maxMonthlyDecayFraction', 0):.2f}%；"
                        "系数为物理尺度初值，未对照山地风观测校准",
              fill="#334155", font=f_box)
    by += 34
    draw.text((bx, by), "边界说明：候选二维月核心，不是完整 3D GCM；雪反照率为诊断温度强迫；以上地图为耦合诊断，不是预测技巧证明。",
              fill="#92400e", font=f_small)
    draw.text((60, 1112), "数据：ETOPO2022 子集（山带拟合）；NCEP/NCAR 1991–2020 地表气温；NOAA CMAP 1991–2020 降水。"
                         "  ETOPO 只用于拟合宽度–高度–坡度参数，程序世界从不复制 Earth 高程场。",
              fill="#64748b", font=f_foot)

    output.parent.mkdir(parents=True, exist_ok=True)
    img.save(output, format="PNG", optimize=True)
    print(json.dumps({"ok": True, "output": str(output), "size": list(img.size)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
