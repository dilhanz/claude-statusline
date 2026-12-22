#!/usr/bin/env node
// context-monitor — a PostToolUse hook for Claude Code.
//
// The status line is only visible to you. This hook makes Claude itself aware
// of context pressure: it reads the bridge file statusline.cjs writes and, when
// remaining context runs low, injects a warning as additionalContext.
//
//   1. statusline.cjs writes {dir}/claude-ctx-{session_id}.json on each render
//   2. this hook reads that file after each matched tool use
//   3. below a threshold it prints hookSpecificOutput.additionalContext
//
// Thresholds (remaining_percentage of the raw context window):
//   WARNING  <= 35%  save findings as you go, read less into context
//   CRITICAL <= 25%  save progress to disk now, then continue
//
// Neither level asks Claude to stop: Claude Code compacts the conversation by
// itself, so what matters is that nothing lives only in the conversation.
//
// Debounce: after a warning, the next 4 tool uses stay quiet. Escalating from
// WARNING to CRITICAL bypasses the debounce.
//
// Silent inside a subagent: a subagent shares its parent's session_id, so the
// bridge file holds the parent's usage, not the subagent's.
//
// Never throws and never blocks: any failure exits 0 with no output.

const fs = require('fs');
const os = require('os');
const path = require('path');

const WARNING_THRESHOLD = 35;
const CRITICAL_THRESHOLD = 25;
const STALE_SECONDS = 60;   // ignore metrics older than this
const DEBOUNCE_CALLS = 5;   // tool uses between repeated warnings

// Must match statusline.cjs's CACHE_DIR, or the two never meet.
const DATA_DIR = process.env.CLAUDE_PLUGIN_DATA || path.join(os.tmpdir(), 'claude-ship');

function sanitizeId(id) {
  return String(id || '').replace(/[^a-zA-Z0-9_-]/g, '');
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

// Returns the warning text to inject, or '' for none.
function evaluate(data) {
  // Claude Code sets agent_id only when the hook fires inside a subagent.
  if (data.agent_id) return '';

  const sessionId = sanitizeId(data.session_id);
  if (!sessionId) return '';

  const metricsPath = path.join(DATA_DIR, `claude-ctx-${sessionId}.json`);
  if (!fs.existsSync(metricsPath)) return '';

  const metrics = readJson(metricsPath);
  const now = Math.floor(Date.now() / 1000);
  if (metrics.timestamp && now - metrics.timestamp > STALE_SECONDS) return '';

  const remaining = metrics.remaining_percentage;
  const usedPct = metrics.used_pct;
  // No remaining figure means no basis for a warning.
  if (typeof remaining !== 'number' || !Number.isFinite(remaining)) return '';
  if (remaining > WARNING_THRESHOLD) return '';

  const warnPath = path.join(DATA_DIR, `claude-ctx-${sessionId}-warned.json`);
  let warnData = { callsSinceWarn: 0, lastLevel: null };
  let firstWarn = true;
  if (fs.existsSync(warnPath)) {
    try {
      warnData = readJson(warnPath);
      firstWarn = false;
    } catch (e) {
      // Corrupt debounce file: treat as a first warning.
    }
  }

  warnData.callsSinceWarn = (warnData.callsSinceWarn || 0) + 1;
  const level = remaining <= CRITICAL_THRESHOLD ? 'critical' : 'warning';
  const escalated = level === 'critical' && warnData.lastLevel === 'warning';

  if (!firstWarn && warnData.callsSinceWarn < DEBOUNCE_CALLS && !escalated) {
    fs.writeFileSync(warnPath, JSON.stringify(warnData));
    return '';
  }

  fs.writeFileSync(warnPath, JSON.stringify({ callsSinceWarn: 0, lastLevel: level }));

  if (level === 'critical') {
    return (
      `CONTEXT MONITOR CRITICAL: Usage at ${usedPct}%. Remaining: ${remaining}%. ` +
      'Save your progress to disk now: decisions, findings and the next step. ' +
      'Then continue the task. Compaction is automatic, so do not stop or hand off because of this message.'
    );
  }
  return (
    `CONTEXT MONITOR WARNING: Usage at ${usedPct}%. Remaining: ${remaining}%. ` +
    'Continue the task, but write decisions and findings to disk as you go ' +
    'and avoid reading large files or images into context.'
  );
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => (input += chunk));
process.stdin.on('end', () => {
  try {
    const message = evaluate(JSON.parse(input));
    if (message) {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PostToolUse',
          additionalContext: message,
        },
      }));
    }
  } catch (e) {
    // Silent: a monitoring hook must never break a tool call.
  }
});
