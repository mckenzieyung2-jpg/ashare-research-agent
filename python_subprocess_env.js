/**
 * Build env for `python3 -c` subprocesses (AkShare / Baostock).
 * When `config.akshare_bypass_system_proxy` is true: strip common proxy vars and
 * extend NO_PROXY for Eastmoney (and a few AkShare-related hosts). This fixes
 * cases where HTTP_PROXY sends traffic through a local proxy while leaving
 * Fake-IP / TUN DNS (198.18.x) unchanged — turn off Fake-IP in the VPN app if
 * DNS still resolves to 198.18.
 */
const config = require("./config.json");

const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy"
];

const DEFAULT_NO_PROXY_PARTS = [
  ".eastmoney.com",
  "eastmoney.com",
  ".eastmoney.cn",
  "eastmoney.cn",
  ".push2.eastmoney.com",
  "push2.eastmoney.com",
  "82.push2.eastmoney.com",
  "28.push2.eastmoney.com",
  "push2delay.eastmoney.com",
  ".push2delay.eastmoney.com",
  "quote.eastmoney.com",
  ".10jqka.com.cn",
  "hq.sinajs.cn",
  "qt.gtimg.cn"
];

function removeNoProxyParts(raw, blockedParts) {
  const blocked = new Set(blockedParts.map((part) => part.toLowerCase()));
  return String(raw || "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part && !blocked.has(part.toLowerCase()))
    .join(",");
}

function getPythonSubprocessEnv(options = {}) {
  const base = { ...process.env };
  if (options.eastmoneyProxy && config.akshare_eastmoney_use_proxy && config.akshare_eastmoney_proxy) {
    const env = { ...base };
    const proxy = String(config.akshare_eastmoney_proxy).trim();
    env.HTTP_PROXY = proxy;
    env.HTTPS_PROXY = proxy;
    env.http_proxy = proxy;
    env.https_proxy = proxy;
    delete env.ALL_PROXY;
    delete env.all_proxy;
    const noProxy = removeNoProxyParts(env.NO_PROXY || env.no_proxy, DEFAULT_NO_PROXY_PARTS);
    if (noProxy) {
      env.NO_PROXY = noProxy;
      env.no_proxy = noProxy;
    } else {
      delete env.NO_PROXY;
      delete env.no_proxy;
    }
    return env;
  }

  if (!config.akshare_bypass_system_proxy) return base;
  const env = { ...base };
  for (const k of PROXY_ENV_KEYS) {
    delete env[k];
  }
  const extra = String(config.akshare_bypass_extra_no_proxy || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const merged = [...DEFAULT_NO_PROXY_PARTS, ...extra];
  const add = merged.join(",");
  const prev = [env.NO_PROXY, env.no_proxy].filter(Boolean).join(",");
  env.NO_PROXY = prev ? `${add},${prev}` : add;
  env.no_proxy = env.NO_PROXY;
  return env;
}

module.exports = { getPythonSubprocessEnv };
