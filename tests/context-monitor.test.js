const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MONITOR = path.join(__dirname, '..', 'context-monitor.cjs');
const STATUSLINE = path.join(__dirname, '..', 'statusline.cjs');
const SESSION = `test-ctx-monitor-${process.pid}`;

let dataDir;

/** Spawn a hook script with `input` on stdin; resolve { code, raw }. */
function run(script, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, CLAUDE_PLUGIN_DATA: dataDir },
    });
    let raw = '';
    child.stdout.on('data', (d) => (raw += d));
    child.on('close', (code) => resolve({ code, raw }));
    child.on('error', reject);
    child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  });
}

/** Run the monitor; resolve { code, message } where message is '' when silent. */
async function runMonitor(input = { session_id: SESSION }) {
  const { code, raw } = await run(MONITOR, input);
  if (!raw.trim()) return { code, message: '' };
  const out = JSON.parse(raw);
  assert.equal(out.hookSpecificOutput.hookEventName, 'PostToolUse');
  return { code, message: out.hookSpecificOutput.additionalContext };
}

function writeMetrics({ remaining_percentage, used_pct, timestamp }) {
  fs.writeFileSync(
    path.join(dataDir, `claude-ctx-${SESSION}.json`),
    JSON.stringify({
      session_id: SESSION,
      remaining_percentage,
      used_pct,
      timestamp: timestamp ?? Math.floor(Date.now() / 1000),
    })
  );
}

describe('context-monitor hook', () => {
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-monitor-test-'));
  });

  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // ───── Thresholds ─────

  it('is silent when remaining > 35%', async () => {
    writeMetrics({ remaining_percentage: 50, used_pct: 63 });
    const { code, message } = await runMonitor();
    assert.equal(code, 0);
    assert.equal(message, '');
  });

  it('warns when remaining is between 25% and 35%', async () => {
    writeMetrics({ remaining_percentage: 30, used_pct: 88 });
    const { code, message } = await runMonitor();
    assert.equal(code, 0);
    assert.match(message, /^CONTEXT MONITOR WARNING/);
    assert.match(message, /Usage at 88%/);
    assert.match(message, /Remaining: 30%/);
  });

  it('is critical when remaining <= 25%', async () => {
    writeMetrics({ remaining_percentage: 20, used_pct: 100 });
    const { message } = await runMonitor();
    assert.match(message, /^CONTEXT MONITOR CRITICAL/);
    assert.match(message, /Usage at 100%/);
    assert.match(message, /Remaining: 20%/);
  });

  it('does not mention any framework-specific command', async () => {
    writeMetrics({ remaining_percentage: 20, used_pct: 100 });
    const { message } = await runMonitor();
    assert.doesNotMatch(message, /ship|\/[a-z]+:/i);
  });

  // ───── Debounce ─────

  it('stays quiet for the next 4 tool uses, then warns again', async () => {
    writeMetrics({ remaining_percentage: 30, used_pct: 88 });
    assert.notEqual((await runMonitor()).message, '', 'first call warns');
    for (let i = 1; i <= 4; i++) {
      assert.equal((await runMonitor()).message, '', `call ${i} after the warning is debounced`);
    }
    assert.notEqual((await runMonitor()).message, '', 'fifth call after the warning warns again');
  });

  it('escalating WARNING -> CRITICAL bypasses the debounce', async () => {
    writeMetrics({ remaining_percentage: 30, used_pct: 88 });
    assert.match((await runMonitor()).message, /WARNING/);
    writeMetrics({ remaining_percentage: 20, used_pct: 100 });
    assert.match((await runMonitor()).message, /CRITICAL/);
  });

  it('a corrupt debounce file is treated as a first warning', async () => {
    writeMetrics({ remaining_percentage: 30, used_pct: 88 });
    fs.writeFileSync(path.join(dataDir, `claude-ctx-${SESSION}-warned.json`), '{not json');
    assert.match((await runMonitor()).message, /WARNING/);
  });

  // ───── Silent paths ─────

  it('ignores metrics older than 60s', async () => {
    writeMetrics({
      remaining_percentage: 10,
      used_pct: 100,
      timestamp: Math.floor(Date.now() / 1000) - 120,
    });
    assert.equal((await runMonitor()).message, '');
  });

  it('is silent when no metrics file exists', async () => {
    const { code, message } = await runMonitor();
    assert.equal(code, 0);
    assert.equal(message, '');
  });

  it('is silent when the metrics carry no remaining_percentage', async () => {
    writeMetrics({ remaining_percentage: undefined, used_pct: 90 });
    assert.equal((await runMonitor()).message, '');
  });

  it('is silent inside a subagent, and leaves the parent its first warning', async () => {
    writeMetrics({ remaining_percentage: 10, used_pct: 90 });
    const inSubagent = { session_id: SESSION, agent_id: 'a1b2c3', agent_type: 'general-purpose' };
    assert.deepEqual(await run(MONITOR, inSubagent), { code: 0, raw: '' });
    assert.match((await runMonitor()).message, /CRITICAL/);
  });

  it('still warns the main thread of a session started with --agent', async () => {
    writeMetrics({ remaining_percentage: 10, used_pct: 90 });
    const { message } = await runMonitor({ session_id: SESSION, agent_type: 'general-purpose' });
    assert.match(message, /CRITICAL/);
  });

  it('is silent on malformed stdin or a missing session id', async () => {
    writeMetrics({ remaining_percentage: 10, used_pct: 100 });
    assert.deepEqual(await run(MONITOR, '{not json'), { code: 0, raw: '' });
    assert.deepEqual(await run(MONITOR, {}), { code: 0, raw: '' });
  });

  it('does not let a session id escape the data directory', async () => {
    writeMetrics({ remaining_percentage: 10, used_pct: 100 });
    // '../' is stripped, so this resolves to the same sanitized session file.
    const { message } = await runMonitor({ session_id: `../${SESSION}` });
    assert.match(message, /CRITICAL/);
    assert.deepEqual(
      fs.readdirSync(path.dirname(dataDir)).filter((f) => f.startsWith(`claude-ctx-${SESSION}`)),
      [],
      'nothing written outside the data directory'
    );
  });

  // ───── End to end with the status line ─────

  it('reads the bridge file statusline.cjs writes', async () => {
    const render = await run(STATUSLINE, {
      session_id: SESSION,
      model: { display_name: 'TestModel' },
      cwd: dataDir,
      context_window: { used_percentage: 80, remaining_percentage: 20 },
    });
    assert.equal(render.code, 0);
    const { message } = await runMonitor();
    assert.match(message, /CRITICAL/);
    assert.match(message, /Usage at 80%/);
    assert.match(message, /Remaining: 20%/);
  });
});
