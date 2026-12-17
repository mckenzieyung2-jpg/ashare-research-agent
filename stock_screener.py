#!/usr/bin/env python3
"""
Configurable A-share stock screener with scoring, NL query parsing, and table output.

Usage:
  python stock_screener.py --template low_price_breakout
  python stock_screener.py --nl "找5-15元的低价股，不要房地产" --limit 10
  echo '[{"code":"000027","name":"深圳能源",...}]' | python stock_screener.py --stdin
"""
from __future__ import annotations

import argparse
import json
import math
import re
import sys
from copy import deepcopy
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

DEFAULT_CONFIG_PATH = Path(__file__).resolve().parent / "config" / "stock_filters.json"


def load_filters_config(path: Optional[str] = None) -> Dict[str, Any]:
    cfg_path = Path(path) if path else DEFAULT_CONFIG_PATH
    with cfg_path.open("r", encoding="utf-8") as f:
        return json.load(f)


def deep_merge(base: Dict[str, Any], override: Dict[str, Any]) -> Dict[str, Any]:
    out = deepcopy(base)
    for key, val in override.items():
        if isinstance(val, dict) and isinstance(out.get(key), dict):
            out[key] = deep_merge(out[key], val)
        else:
            out[key] = val
    return out


def resolve_screen_config(
    config: Dict[str, Any],
    template: Optional[str] = None,
    overrides: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    merged = deepcopy(config.get("defaults") or {})
    if template:
        tpl = (config.get("templates") or {}).get(template)
        if not tpl:
            raise ValueError(f"unknown template: {template}")
        merged = deep_merge(merged, tpl)
    if overrides:
        merged = deep_merge(merged, overrides)
    merged["exclusions"] = deepcopy(config.get("exclusions") or {})
    merged["condition_scores"] = config.get("condition_scores") or {}
    merged["risk_penalties"] = config.get("risk_penalties") or {}
    merged["advice_rules"] = config.get("advice_rules") or []
    return merged


def parse_natural_language(text: str, config: Dict[str, Any]) -> Dict[str, Any]:
    """Parse Chinese NL query into filter overrides."""
    t = str(text or "").strip()
    if not t:
        return {}

    overrides: Dict[str, Any] = {}
    hints = config.get("natural_language_hints") or {}
    sector_map = hints.get("sector_exclude_keywords") or {}

    m = re.search(r"(\d+(?:\.\d+)?)\s*[-~到至]\s*(\d+(?:\.\d+)?)\s*元", t)
    if m:
        overrides["price_min"] = float(m.group(1))
        overrides["price_max"] = float(m.group(2))
    elif "低价" in t:
        overrides["price_max"] = overrides.get("price_max") or 15
        overrides["price_min"] = overrides.get("price_min") or 3
    elif "高价" in t:
        overrides["price_min"] = overrides.get("price_min") or 50

    if re.search(r"不要|排除|避开", t):
        for sector, keywords in sector_map.items():
            if any(kw in t for kw in keywords):
                excludes = list(overrides.get("exclude_sectors") or [])
                if sector not in excludes:
                    excludes.append(sector)
                overrides["exclude_sectors"] = excludes

    if "突破" in t:
        overrides["breakout"] = True
    if "放量" in t or "量能" in t:
        overrides["volume_surge"] = True
    if "动量" in t or "强势" in t:
        overrides["pct_chg_min"] = overrides.get("pct_chg_min") or 2
    if "估值" in t or "低pe" in t.lower():
        overrides["pe_max"] = overrides.get("pe_max") or 25

    lim = re.search(r"找\s*(\d+)\s*只", t) or re.search(r"前\s*(\d+)", t)
    if lim:
        overrides["limit"] = int(lim.group(1))

    return overrides


def is_st_stock(stock: Dict[str, Any]) -> bool:
    name = str(stock.get("name") or "")
    return bool(re.search(r"(^|\*)st", name, re.I))


def is_suspended_stock(stock: Dict[str, Any]) -> bool:
    if stock.get("suspended") is True:
        return True
    status = str(stock.get("status") or "").strip()
    if status in ("停牌", "suspend", "suspended"):
        return True
    vol = stock.get("volume")
    amt = stock.get("amount")
    if vol == 0 and (amt is None or amt == 0):
        return True
    return False


def is_hot_money_pulse(stock: Dict[str, Any], rule: Dict[str, Any]) -> bool:
    if not rule.get("enabled", True):
        return False
    pct3 = _num(stock.get("pct_chg_3d"))
    turnover = _num(stock.get("turnover"))
    if pct3 is None or turnover is None:
        return False
    return pct3 > float(rule.get("pct_3d_min", 15)) and turnover > float(rule.get("turnover_min", 20))


def _num(val: Any) -> Optional[float]:
    if val is None or val == "":
        return None
    try:
        n = float(val)
        return n if math.isfinite(n) else None
    except (TypeError, ValueError):
        return None


def _in_sector(stock: Dict[str, Any], sectors: List[str]) -> bool:
    industry = str(stock.get("industry") or "")
    for s in sectors:
        if s and s in industry:
            return True
    return False


def apply_exclusions(stock: Dict[str, Any], screen_cfg: Dict[str, Any]) -> Optional[str]:
    ex = screen_cfg.get("exclusions") or {}
    if ex.get("st", True) and is_st_stock(stock):
        return "st_filtered"
    if ex.get("suspended", True) and is_suspended_stock(stock):
        return "suspended_filtered"
    pulse = ex.get("hot_money_pulse") or {}
    if is_hot_money_pulse(stock, pulse):
        return "hot_money_pulse_filtered"
    excludes = screen_cfg.get("exclude_sectors") or []
    if excludes and _in_sector(stock, excludes):
        return "sector_excluded"
    includes = screen_cfg.get("include_sectors") or []
    if includes and not _in_sector(stock, includes):
        return "sector_not_included"
    return None


def passes_hard_filters(stock: Dict[str, Any], screen_cfg: Dict[str, Any]) -> bool:
    price = _num(stock.get("price"))
    pe = _num(stock.get("pe"))
    pb = _num(stock.get("pb"))
    debt = _num(stock.get("debt_ratio"))
    turnover = _num(stock.get("turnover"))
    amount = _num(stock.get("amount"))
    cap = _num(stock.get("total_market_cap") or stock.get("market_cap"))
    pct = _num(stock.get("pct_chg"))

    def bound(val, lo_key, hi_key):
        lo = screen_cfg.get(lo_key)
        hi = screen_cfg.get(hi_key)
        if val is None:
            return True
        if lo is not None and val < float(lo):
            return False
        if hi is not None and val > float(hi):
            return False
        return True

    if not bound(price, "price_min", "price_max"):
        return False
    if not bound(pe, "pe_min", "pe_max"):
        return False
    if pb is not None and screen_cfg.get("pb_max") is not None and pb > float(screen_cfg["pb_max"]):
        return False
    if debt is not None and screen_cfg.get("debt_ratio_max") is not None and debt > float(screen_cfg["debt_ratio_max"]):
        return False
    if turnover is not None and screen_cfg.get("min_turnover_pct") is not None and turnover < float(screen_cfg["min_turnover_pct"]):
        return False
    if amount is not None and screen_cfg.get("min_amount") is not None and amount < float(screen_cfg["min_amount"]):
        return False
    if cap is not None:
        if screen_cfg.get("min_market_cap") is not None and cap < float(screen_cfg["min_market_cap"]):
            return False
        if screen_cfg.get("max_market_cap") is not None and cap > float(screen_cfg["max_market_cap"]):
            return False
    if pct is not None and screen_cfg.get("pct_chg_min") is not None and pct < float(screen_cfg["pct_chg_min"]):
        return False
    pct3 = _num(stock.get("pct_chg_3d"))
    if pct3 is not None and screen_cfg.get("pct_chg_3d_min") is not None and pct3 < float(screen_cfg["pct_chg_3d_min"]):
        return False

    if screen_cfg.get("breakout"):
        if not _detect_breakout(stock):
            return False
    if screen_cfg.get("volume_surge"):
        if not _detect_volume_surge(stock):
            return False
    return True


def _detect_breakout(stock: Dict[str, Any]) -> bool:
    if stock.get("breakout") is True:
        return True
    price = _num(stock.get("price"))
    high20 = _num(stock.get("recent_high_20d"))
    if price is not None and high20 is not None and high20 > 0:
        return price >= high20 * 0.98
    return False


def _detect_volume_surge(stock: Dict[str, Any]) -> bool:
    if stock.get("volume_surge") is True:
        return True
    ratio = _num(stock.get("volume_ratio"))
    return ratio is not None and ratio >= 1.5


def evaluate_conditions(stock: Dict[str, Any], screen_cfg: Dict[str, Any]) -> List[Tuple[str, int, str]]:
    """Return list of (key, points, label) for matched scoring conditions."""
    scores = screen_cfg.get("condition_scores") or {}
    matched: List[Tuple[str, int, str]] = []
    price = _num(stock.get("price"))
    pe = _num(stock.get("pe"))
    turnover = _num(stock.get("turnover"))
    amount = _num(stock.get("amount"))
    pct = _num(stock.get("pct_chg"))

    if price is not None and price <= 15:
        _add(matched, scores, "low_price")
    pmin = screen_cfg.get("price_min")
    pmax = screen_cfg.get("price_max")
    if price is not None and pmin is not None and pmax is not None and float(pmin) <= price <= float(pmax):
        _add(matched, scores, "price_in_range")
    if _detect_breakout(stock):
        _add(matched, scores, "breakout")
    if _detect_volume_surge(stock):
        _add(matched, scores, "volume_surge")
    if turnover is not None and turnover >= float(screen_cfg.get("min_turnover_pct") or 0.35):
        _add(matched, scores, "turnover_active")
    if amount is not None and amount >= float(screen_cfg.get("min_amount") or 30_000_000):
        _add(matched, scores, "liquidity_ok")
    if pe is not None and 0 < pe <= float(screen_cfg.get("pe_max") or 60):
        _add(matched, scores, "value_pe")
    if pct is not None and pct >= float(screen_cfg.get("pct_chg_min") or 1):
        _add(matched, scores, "momentum")
    return matched


def _add(matched: List[Tuple[str, int, str]], scores: Dict[str, Any], key: str) -> None:
    spec = scores.get(key)
    if not spec:
        return
    if any(m[0] == key for m in matched):
        return
    matched.append((key, int(spec.get("points", 10)), str(spec.get("label", key))))


def evaluate_risks(stock: Dict[str, Any], screen_cfg: Dict[str, Any]) -> List[Tuple[str, int, str]]:
    penalties = screen_cfg.get("risk_penalties") or {}
    risks: List[Tuple[str, int, str]] = []
    pe = _num(stock.get("pe"))
    debt = _num(stock.get("debt_ratio"))
    turnover = _num(stock.get("turnover"))
    amount = _num(stock.get("amount"))
    pct = _num(stock.get("pct_chg"))

    if pe is not None:
        vhp = penalties.get("very_high_pe") or {}
        hp = penalties.get("high_pe") or {}
        if pe > float(vhp.get("threshold", 80)):
            risks.append(("very_high_pe", int(vhp.get("points", -20)), str(vhp.get("label", "PE过高"))))
        elif pe > float(hp.get("threshold", 40)):
            risks.append(("high_pe", int(hp.get("points", -15)), str(hp.get("label", "PE偏高"))))
    if debt is not None:
        vhd = penalties.get("very_high_debt") or {}
        hd = penalties.get("high_debt") or {}
        if debt > float(vhd.get("threshold", 80)):
            risks.append(("very_high_debt", int(vhd.get("points", -20)), str(vhd.get("label", "负债过高"))))
        elif debt > float(hd.get("threshold", 65)):
            risks.append(("high_debt", int(hd.get("points", -15)), str(hd.get("label", "负债偏高"))))
    ll = penalties.get("low_liquidity") or {}
    if (turnover is not None and turnover < 0.2) or (amount is not None and amount < 10_000_000):
        risks.append(("low_liquidity", int(ll.get("points", -10)), str(ll.get("label", "流动性偏弱"))))
    oh = penalties.get("overheated") or {}
    if pct is not None and pct > 9:
        risks.append(("overheated", int(oh.get("points", -12)), str(oh.get("label", "短期过热"))))
    return risks


def compute_score(
    stock: Dict[str, Any], screen_cfg: Dict[str, Any]
) -> Tuple[int, List[str], List[str], str]:
    """Score 0-100 from condition matches and risk penalties."""
    base = 40
    conditions = evaluate_conditions(stock, screen_cfg)
    risks = evaluate_risks(stock, screen_cfg)
    raw = base + sum(p for _, p, _ in conditions) + sum(p for _, p, _ in risks)
    score = max(0, min(100, int(round(raw))))
    matched_labels = [label for _, _, label in conditions]
    risk_labels = [label for _, _, label in risks]
    advice = _pick_advice(score, screen_cfg.get("advice_rules") or [])
    return score, matched_labels, risk_labels, advice


def _pick_advice(score: int, rules: List[Dict[str, Any]]) -> str:
    ordered = sorted(rules, key=lambda r: float(r.get("min_score", 0)), reverse=True)
    for rule in ordered:
        if score >= int(rule.get("min_score", 0)):
            return str(rule.get("text", "观察"))
    return "观察"


def screen_stocks(
    stocks: List[Dict[str, Any]],
    screen_cfg: Dict[str, Any],
) -> List[Dict[str, Any]]:
    results: List[Dict[str, Any]] = []
    for stock in stocks:
        ex_reason = apply_exclusions(stock, screen_cfg)
        if ex_reason:
            continue
        if not passes_hard_filters(stock, screen_cfg):
            continue
        score, matched, risks, advice = compute_score(stock, screen_cfg)
        results.append(
            {
                "code": str(stock.get("code") or "").zfill(6),
                "name": str(stock.get("name") or ""),
                "score": score,
                "matched_conditions": matched,
                "risk_points": risks,
                "advice": advice,
                "meta": {
                    "price": _num(stock.get("price")),
                    "pe": _num(stock.get("pe")),
                    "turnover": _num(stock.get("turnover")),
                    "industry": stock.get("industry"),
                },
            }
        )
    results.sort(key=lambda r: (-r["score"], r["code"]))
    limit = screen_cfg.get("limit")
    if limit is not None:
        results = results[: int(limit)]
    for i, row in enumerate(results, start=1):
        row["rank"] = i
    return results


def format_results_table(results: List[Dict[str, Any]]) -> str:
    header = "| 排名 | 代码 | 名称 | 评分 | 匹配条件 | 风险点 | 建议 |"
    sep = "|------|------|------|------|----------|--------|------|"
    lines = [header, sep]
    for r in results:
        cond = "+".join(r.get("matched_conditions") or []) or "-"
        risks = "+".join(r.get("risk_points") or []) or "-"
        lines.append(
            f"| {r.get('rank', '-')} | {r.get('code', '')} | {r.get('name', '')} | "
            f"{r.get('score', 0)} | {cond} | {risks} | {r.get('advice', '')} |"
        )
    return "\n".join(lines)


def run_screen(
    stocks: List[Dict[str, Any]],
    config_path: Optional[str] = None,
    template: Optional[str] = None,
    nl_query: Optional[str] = None,
    overrides: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    config = load_filters_config(config_path)
    nl_overrides = parse_natural_language(nl_query, config) if nl_query else {}
    merged_overrides = deep_merge(nl_overrides, overrides or {})
    screen_cfg = resolve_screen_config(config, template=template, overrides=merged_overrides)
    results = screen_stocks(stocks, screen_cfg)
    return {
        "ok": True,
        "template": template,
        "nl_query": nl_query,
        "applied_config": {
            k: v
            for k, v in screen_cfg.items()
            if k not in ("condition_scores", "risk_penalties", "advice_rules", "exclusions")
        },
        "count": len(results),
        "results": results,
        "table": format_results_table(results),
    }


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Configurable A-share stock screener")
    parser.add_argument("--config", default=str(DEFAULT_CONFIG_PATH), help="Path to stock_filters.json")
    parser.add_argument("--template", help="Named template from config")
    parser.add_argument("--nl", dest="nl_query", help="Natural language filter query")
    parser.add_argument("--stdin", action="store_true", help="Read stock JSON array from stdin")
    parser.add_argument("--limit", type=int, help="Max results")
    parser.add_argument("--json", action="store_true", help="Print JSON envelope (default with --stdin)")
    args = parser.parse_args(argv)

    stocks: List[Dict[str, Any]] = []
    if args.stdin:
        try:
            payload = json.load(sys.stdin)
            stocks = payload if isinstance(payload, list) else payload.get("stocks") or []
        except json.JSONDecodeError as e:
            print(json.dumps({"ok": False, "error": f"invalid stdin json: {e}"}))
            return 1
    else:
        stocks = _demo_stocks()

    overrides: Dict[str, Any] = {}
    if args.limit is not None:
        overrides["limit"] = args.limit

    out = run_screen(
        stocks,
        config_path=args.config,
        template=args.template,
        nl_query=args.nl_query,
        overrides=overrides or None,
    )

    if args.stdin or args.json:
        print(json.dumps(out, ensure_ascii=False, indent=2))
    else:
        print(out["table"])
        if not out["results"]:
            print("\n(无匹配标的)")
    return 0


def _demo_stocks() -> List[Dict[str, Any]]:
    """Sample universe for CLI demo without network."""
    return [
        {
            "code": "000027",
            "name": "深圳能源",
            "price": 8.5,
            "pct_chg": 3.2,
            "pct_chg_3d": 5.1,
            "turnover": 2.1,
            "amount": 120_000_000,
            "pe": 45,
            "pb": 1.2,
            "debt_ratio": 58,
            "industry": "公用事业",
            "volume_ratio": 1.8,
            "breakout": True,
            "volume_surge": True,
            "recent_high_20d": 8.3,
        },
        {
            "code": "000002",
            "name": "万科A",
            "price": 9.1,
            "pct_chg": 1.1,
            "turnover": 0.8,
            "amount": 90_000_000,
            "pe": 12,
            "industry": "房地产",
            "volume_ratio": 1.0,
        },
        {
            "code": "600519",
            "name": "贵州茅台",
            "price": 1680,
            "pct_chg": 0.5,
            "turnover": 0.15,
            "amount": 2_000_000_000,
            "pe": 28,
            "industry": "消费",
            "volume_ratio": 0.9,
        },
        {
            "code": "000004",
            "name": "*ST国华",
            "price": 12,
            "pct_chg": 2,
            "turnover": 1.5,
            "amount": 20_000_000,
            "pe": -5,
            "industry": "科技",
        },
        {
            "code": "300001",
            "name": "特锐德",
            "price": 22,
            "pct_chg": 18,
            "pct_chg_3d": 22,
            "turnover": 25,
            "amount": 500_000_000,
            "pe": 55,
            "industry": "电力设备",
            "volume_ratio": 3.2,
        },
    ]


if __name__ == "__main__":
    raise SystemExit(main())
