"use strict";

const DEFAULT_MAX_LEN = 2000;
const SECRET_VALUE_RE = /sk-[A-Za-z0-9_-]{8,}/g;
const SECRET_ASSIGN_RE = /(api[_-]?key|token|secret|password|authorization)(["']?\s*[:=]\s*["']?)[^\s"',]+/gi;

function redactSecrets(text, maxLen = DEFAULT_MAX_LEN) {
  const raw = text == null ? "" : String(text);
  let redacted = raw
    .replace(SECRET_VALUE_RE, "sk-[REDACTED]")
    .replace(SECRET_ASSIGN_RE, "$1[REDACTED]");
  const truncated = redacted.length > maxLen;
  if (truncated) {
    redacted = `${redacted.slice(0, maxLen)}…[truncated ${redacted.length - maxLen} chars]`;
  }
  return redacted;
}

module.exports = { redactSecrets, DEFAULT_MAX_LEN };
