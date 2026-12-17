#!/usr/bin/env python3
"""Deterministic signal-review renderer. Reads review.v1.json; does not synthesize prices."""

import json
import sys
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib import font_manager


def pick_font():
    for candidate in (
        "/System/Library/Fonts/PingFang.ttc",
        "/System/Library/Fonts/STHeiti Light.ttc",
        "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
    ):
        if Path(candidate).exists():
            return font_manager.FontProperties(fname=candidate)
    return None


FONT = pick_font()


def text(ax, *args, **kwargs):
    if FONT is not None:
        kwargs["fontproperties"] = FONT
    ax.text(*args, **kwargs)


def title(ax, value):
    if FONT is not None:
        ax.set_title(value, fontproperties=FONT, loc="left", color="#d7e4e2")
    else:
        ax.set_title(value, loc="left", color="#d7e4e2")


def load(path):
    with open(path, "r", encoding="utf-8") as handle:
        return json.load(handle)


def ema(values, span):
    if not values:
        return []
    alpha = 2 / (span + 1)
    out = []
    current = values[0]
    for value in values:
        current = alpha * value + (1 - alpha) * current
        out.append(current)
    return out


def atr(bars, span=14):
    series = []
    previous_close = None
    for bar in bars:
        high, low = bar["high"], bar["low"]
        tr = high - low if previous_close is None else max(high - low, abs(high - previous_close), abs(low - previous_close))
        previous_close = bar["close"]
        series.append(tr)
    return ema(series, span)


def style_ax(ax):
    ax.set_facecolor("#071014")
    ax.tick_params(colors="#9eb0ae")
    for spine in ax.spines.values():
        spine.set_color("#243436")
    ax.grid(True, color="#1c2c2e", linewidth=0.6)


def draw_price(ax, review):
    bars = review["input"]["bars"]
    xs = list(range(len(bars)))
    sessions = [bar["session"] for bar in bars]
    width = 0.6
    for index, bar in enumerate(bars):
        up = bar["close"] >= bar["open"]
        color = "#d24b4b" if up else "#3f9d6a"
        ax.vlines(index, bar["low"], bar["high"], color=color, linewidth=1)
        ax.bar(index, abs(bar["close"] - bar["open"]) or 0.01, bottom=min(bar["open"], bar["close"]), width=width, color=color)
    closes = [bar["close"] for bar in bars]
    ax.plot(xs, ema(closes, 20), color="#73d6c7", linewidth=1, label="EMA20")
    ax.plot(xs, ema(closes, 60), color="#d6b15a", linewidth=1, label="EMA60")
    session_index = {bar["session"]: index for index, bar in enumerate(bars)}
    for zone in review["input"].get("zones") or []:
        known = zone["known_time"][:10]
        start = session_index.get(known)
        if start is None:
            continue
        end = len(bars) - 1
        if zone.get("invalidated_at"):
            end = session_index.get(zone["invalidated_at"][:10], end)
        if end < start:
            continue
        ax.axhspan(zone["lower"], zone["upper"], xmin=0, xmax=1, color="#73d6c7", alpha=0.08)
        ax.plot([start, end], [zone["upper"], zone["upper"]], color="#73d6c7", linewidth=1)
        ax.plot([start, end], [zone["lower"], zone["lower"]], color="#73d6c7", linewidth=1)
    focus = review.get("focus_signal_id")
    for signal in review["input"].get("signals") or []:
        known = signal["known_time"][:10]
        event = signal["event_time"][:10]
        if event in session_index:
            ax.scatter(session_index[event], bars[session_index[event]]["low"] * 0.995, marker=".", color="#8d8d8d", s=30, zorder=3)
        if known not in session_index:
            continue
        x = session_index[known]
        y = bars[x]["close"]
        if signal["channel"] == "shadow":
            ax.scatter(x, y, marker="o", facecolors="none", edgecolors="#73d6c7", s=60, zorder=4)
        else:
            ax.scatter(x, y, marker="^", color="#d6b15a", s=60, zorder=4)
        if signal["signal_id"] == focus and review.get("mode") == "review":
            ax.axvspan(x, len(bars) - 0.5, color="#d7e4e2", alpha=0.06, zorder=0)
            text(ax, x, y, " 事后观察", color="#d7e4e2", fontsize=9, va="bottom")
    ax.set_xticks(xs[:: max(1, len(xs) // 8)])
    ax.set_xticklabels([sessions[i] for i in xs[:: max(1, len(xs) // 8)]], rotation=30, ha="right")
    title(ax, "当时可见：K线 / EMA / 支撑带 / known")
    ax.legend(facecolor="#071014", edgecolor="#243436", labelcolor="#d7e4e2", fontsize=8)
    style_ax(ax)


def draw_volume(ax, review):
    bars = review["input"]["bars"]
    xs = list(range(len(bars)))
    colors = ["#d24b4b" if bar["close"] >= bar["open"] else "#3f9d6a" for bar in bars]
    ax.bar(xs, [bar["volume"] for bar in bars], color=colors, width=0.7)
    twin = ax.twinx()
    twin.plot(xs, atr(bars), color="#d6b15a", linewidth=1)
    twin.tick_params(colors="#d6b15a")
    title(ax, "环境：成交量 / ATR")
    style_ax(ax)
    style_ax(twin)


def draw_outcomes(ax, review):
    ax.axis("off")
    style_ax(ax)
    if review.get("mode") != "review":
        text(ax, 0.02, 0.7, "as-known：未来结果已隐藏", color="#d7e4e2", fontsize=12, transform=ax.transAxes)
        return
    focus = next((row for row in review.get("outcomes") or [] if row["signal_id"] == review.get("focus_signal_id")), None)
    if focus is None:
        text(ax, 0.02, 0.7, "无选中信号", color="#d7e4e2", fontsize=12, transform=ax.transAxes)
        return
    lines = [
        f"信号 {focus['signal_id']}  {focus.get('channel')}  参考收盘 P0={focus.get('p0')}（非成交价）",
        f"R1={fmt(focus['r1'])}  R3={fmt(focus['r3'])}  R5={fmt(focus['r5'])}",
        f"MFE5={fmt_num(focus.get('mfe_5'), focus.get('mfe_5_reason'))}  MAE5={fmt_num(focus.get('mae_5'), focus.get('mae_5_reason'))}",
        f"触及={focus.get('touch', {}).get('status')}  事后观察",
    ]
    for index, line in enumerate(lines):
        text(ax, 0.02, 0.82 - index * 0.18, line, color="#d7e4e2", fontsize=11, transform=ax.transAxes)
    title(ax, "后来的路径")


def fmt(metric):
    if not metric or metric.get("value") is None:
        return metric.get("reason") if metric else "无证据"
    return f"{metric['value'] * 100:.2f}%"


def fmt_num(value, reason):
    if value is None:
        return reason or "无证据"
    return f"{value * 100:.2f}%"


def draw_gallery(review, out_dir):
    buckets = (review.get("labels") or {}).get("buckets") or {}
    names = [
        ("support_success", "支撑成功"),
        ("support_failed", "支撑失败"),
        ("miss", "漏报"),
        ("noise", "噪声"),
    ]
    for key, label in names:
        rows = buckets.get(key) or []
        fig, ax = plt.subplots(figsize=(8, 3), dpi=120)
        fig.patch.set_facecolor("#071014")
        style_ax(ax)
        ax.axis("off")
        if not rows:
            text(ax, 0.05, 0.55, f"{label}：零样本", color="#d7e4e2", fontsize=16, transform=ax.transAxes)
        else:
            text(ax, 0.05, 0.75, f"{label}：{len(rows)}", color="#d7e4e2", fontsize=16, transform=ax.transAxes)
            preview = ", ".join(str(row.get("zone_id") or row.get("key") or row.get("symbol") or "item") for row in rows[:8])
            text(ax, 0.05, 0.4, preview, color="#9eb0ae", fontsize=10, transform=ax.transAxes)
        fig.savefig(Path(out_dir) / f"gallery-{key}.png", facecolor=fig.get_facecolor())
        plt.close(fig)


def main():
    if len(sys.argv) != 3:
        print("usage: render.py REVIEW.json OUT_DIR", file=sys.stderr)
        return 4
    review = load(sys.argv[1])
    out_dir = Path(sys.argv[2])
    out_dir.mkdir(parents=True, exist_ok=True)
    if not review.get("input", {}).get("bars"):
        print("no bars to draw", file=sys.stderr)
        return 3
    fig = plt.figure(figsize=(16, 10), dpi=120)
    fig.patch.set_facecolor("#071014")
    grid = fig.add_gridspec(10, 1, hspace=0.35)
    header = fig.add_subplot(grid[0, 0])
    price = fig.add_subplot(grid[1:6, 0])
    volume = fig.add_subplot(grid[6:8, 0], sharex=price)
    outcome = fig.add_subplot(grid[8:10, 0])
    header.axis("off")
    manifest = review.get("manifest") or {}
    text(
        header,
        0.01,
        0.35,
        f"{review.get('symbol')}  as_of={review.get('as_of')}  {review.get('mode')}  RESEARCH ONLY  {manifest.get('price_basis')}  {manifest.get('capture')}",
        color="#73d6c7",
        fontsize=12,
        transform=header.transAxes,
    )
    draw_price(price, review)
    draw_volume(volume, review)
    draw_outcomes(outcome, review)
    fig.savefig(out_dir / "signal-review.png", facecolor=fig.get_facecolor())
    plt.close(fig)
    draw_gallery(review, out_dir)
    return 0


if __name__ == "__main__":
    sys.exit(main())
