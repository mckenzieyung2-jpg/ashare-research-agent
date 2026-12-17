"""Unit tests for stock_screener.py (no network)."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from stock_screener import (
    apply_exclusions,
    compute_score,
    format_results_table,
    is_hot_money_pulse,
    is_st_stock,
    load_filters_config,
    parse_natural_language,
    run_screen,
    screen_stocks,
    resolve_screen_config,
)

CONFIG_PATH = Path(__file__).resolve().parent / "config" / "stock_filters.json"

SAMPLE_UNIVERSE = [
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
        "price": 12,
        "pct_chg": 18,
        "pct_chg_3d": 22,
        "turnover": 25,
        "amount": 500_000_000,
        "pe": 55,
        "industry": "电力设备",
        "volume_ratio": 3.2,
        "breakout": True,
        "volume_surge": True,
    },
    {
        "code": "600000",
        "name": "浦发银行",
        "price": 10,
        "pct_chg": 0,
        "turnover": 0.5,
        "amount": 50_000_000,
        "pe": 6,
        "industry": "银行",
        "volume": 0,
        "suspended": True,
    },
]


@pytest.fixture
def config():
    return load_filters_config(str(CONFIG_PATH))


def test_config_loads_templates(config):
    assert "templates" in config
    assert "low_price_breakout" in config["templates"]
    assert config["condition_scores"]["breakout"]["points"] == 25


def test_parse_natural_language_price_and_sector(config):
    overrides = parse_natural_language("找5-15元的低价股，不要房地产", config)
    assert overrides["price_min"] == 5
    assert overrides["price_max"] == 15
    assert "房地产" in overrides["exclude_sectors"]


def test_parse_natural_language_breakout_volume(config):
    overrides = parse_natural_language("低价突破放量股", config)
    assert overrides.get("breakout") is True
    assert overrides.get("volume_surge") is True


def test_st_exclusion(config):
    cfg = resolve_screen_config(config)
    st = {"name": "*ST测试", "code": "000001"}
    assert apply_exclusions(st, cfg) == "st_filtered"
    assert is_st_stock(st)


def test_hot_money_pulse_exclusion(config):
    cfg = resolve_screen_config(config)
    pulse = {"pct_chg_3d": 22, "turnover": 25}
    rule = cfg["exclusions"]["hot_money_pulse"]
    assert is_hot_money_pulse(pulse, rule)
    assert apply_exclusions({"name": "脉冲股", **pulse}, cfg) == "hot_money_pulse_filtered"


def test_suspended_exclusion(config):
    cfg = resolve_screen_config(config)
    assert apply_exclusions({"name": "停牌股", "suspended": True}, cfg) == "suspended_filtered"


def test_score_in_range(config):
    cfg = resolve_screen_config(config, template="low_price_breakout")
    stock = SAMPLE_UNIVERSE[0]
    score, matched, risks, advice = compute_score(stock, cfg)
    assert 0 <= score <= 100
    assert "突破" in matched
    assert "放量" in matched
    assert "PE偏高" in risks
    assert advice in ("可关注回调买入", "观察量能确认", "轻仓试探", "暂不介入")


def test_screen_low_price_breakout_template(config):
    cfg = resolve_screen_config(config, template="low_price_breakout", overrides={"limit": 5})
    results = screen_stocks(SAMPLE_UNIVERSE, cfg)
    codes = {r["code"] for r in results}
    assert "000027" in codes
    assert "000002" not in codes  # real estate excluded by hard filter? actually not in template exclude
    assert "000004" not in codes  # ST
    assert "300001" not in codes  # hot money pulse
    assert results[0]["rank"] == 1


def test_screen_nl_exclude_real_estate(config):
    out = run_screen(
        SAMPLE_UNIVERSE,
        config_path=str(CONFIG_PATH),
        nl_query="找5-15元的低价股，不要房地产",
        overrides={"breakout": True, "volume_surge": True, "limit": 10},
    )
    codes = {r["code"] for r in out["results"]}
    assert "000027" in codes
    assert "000002" not in codes


def test_table_format():
    rows = [
        {
            "rank": 1,
            "code": "000027",
            "name": "深圳能源",
            "score": 85,
            "matched_conditions": ["低价", "突破", "放量"],
            "risk_points": ["PE偏高"],
            "advice": "关注回调买入",
        }
    ]
    table = format_results_table(rows)
    assert "| 排名 | 代码 | 名称 | 评分 |" in table
    assert "000027" in table
    assert "低价+突破+放量" in table
    assert "PE偏高" in table


def test_run_screen_json_envelope(config, tmp_path):
    out = run_screen(SAMPLE_UNIVERSE[:2], config_path=str(CONFIG_PATH), template="value_quality")
    assert out["ok"] is True
    assert "table" in out
    assert "results" in out
    assert isinstance(out["count"], int)


def test_score_clamped_to_100(config):
    cfg = resolve_screen_config(config)
    mega = {
        "code": "999999",
        "name": "满分测试",
        "price": 8,
        "pct_chg": 5,
        "turnover": 5,
        "amount": 500_000_000,
        "pe": 15,
        "debt_ratio": 30,
        "volume_ratio": 2.5,
        "breakout": True,
        "volume_surge": True,
        "recent_high_20d": 7.5,
    }
    score, _, _, _ = compute_score(mega, cfg)
    assert score <= 100
