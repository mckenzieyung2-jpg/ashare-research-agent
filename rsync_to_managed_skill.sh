#!/usr/bin/env bash
# Sync skill code to OpenClaw managed path WITHOUT wiping local paper / journal / scan artifacts.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
DEST="${HOME}/.openclaw/skills/ashare-trading-agent"
mkdir -p "$DEST"
exec rsync -av \
  --exclude 'trades.jsonl' \
  --exclude 'paper_state.json' \
  --exclude 'ai_paper_state.json' \
  --exclude 'human_ledger.json' \
  --exclude 'scanner_results.json' \
  --exclude 'stock_pool_cache.json' \
  --exclude 'stock_list_cache.json' \
  --exclude 'value_fundamentals_cache.json' \
  --exclude 'symbol_meta_cache.json' \
  --exclude 'daily_context_packet.json' \
  --exclude 'equity_curve.json' \
  --exclude 'full_pipeline_check_report.json' \
  --exclude 'research_validation_report.json' \
  --exclude 'data/signal_review_journal/' \
  --exclude 'news_cache/' \
  --exclude 'runtime/daily_bar_cache/' \
  --exclude '.sina_news_cache.json' \
  --exclude '.tushare_news_cache.json' \
  --exclude '.deepseek_api_key' \
  --exclude '.tushare_token' \
  --exclude '.venv/' \
  --exclude '.git' \
  "$ROOT/" "$DEST/"
