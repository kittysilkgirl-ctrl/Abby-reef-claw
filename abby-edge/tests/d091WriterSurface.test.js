'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  buildConsoleHtml,
  writerStatusLabel,
  writerWriteButtonLabel,
  writerResultBadge,
  writerIntensityLevel,
  writerIsAwake,
  writerFriendlyError
} = require('../console_ui.js');
const { createWriterRoutes } = require('../writer_routes.js');
const { createHemmingwayWriter } = require('../hemmingway_writer.js');

describe('D-091 Writer surface strings and behaviour', function () {
  const html = buildConsoleHtml({ mountPrefix: '', manifestHref: '/ARC01/manifest.json' });

  it('records ADR D-091 and keeps D-051 constraints', function () {
    const log = fs.readFileSync(path.join(__dirname, '..', '..', '.okf', 'decision-log.md'), 'utf8');
    assert.ok(log.indexOf('### D-091 — `/ARC01` Writer surface redesign') !== -1);
    assert.ok(log.indexOf('Default is Medium') !== -1 || log.indexOf('console default is Medium') !== -1);
    assert.strictEqual(html.indexOf('<table'), -1);
    assert.strictEqual(html.indexOf('display:grid'), -1);
    assert.strictEqual(html.indexOf('inline-grid'), -1);
    assert.strictEqual(html.indexOf('|---'), -1);
    assert.strictEqual((html.match(/<hr/g) || []).length, 0);
  });

  it('uses the approved plain status lines and Write labels', function () {
    assert.strictEqual(
      writerStatusLabel({ activeMode: 'stopped', lifecycle_state: 'STOPPED' }),
      'Hemmingway is asleep. Your writing will use Gemini for now.'
    );
    assert.strictEqual(
      writerStatusLabel({ activeMode: 'switching', waking: true }),
      'Hemmingway is waking up…'
    );
    assert.strictEqual(
      writerStatusLabel({ activeMode: 'hemmingway', hemmingwayHealthy: true }),
      'Hemmingway is awake and ready.'
    );
    assert.strictEqual(
      writerStatusLabel({
        activeMode: 'stopped',
        lastWake: { ok: false, error: 'Colab sign-in needed' }
      }),
      "Couldn't wake Hemmingway: Colab sign-in needed. Using Gemini."
    );
    assert.strictEqual(writerWriteButtonLabel({ activeMode: 'stopped' }), 'Write (uses Gemini — G4 stays asleep)');
    assert.strictEqual(writerWriteButtonLabel({ activeMode: 'hemmingway', hemmingwayHealthy: true }), 'Write with Hemmingway');
    assert.strictEqual(writerIsAwake({ activeMode: 'qwen', lifecycle_state: 'ONLINE' }), false);
    assert.strictEqual(writerResultBadge({ fallbackUsed: true, fallbackProvider: 'gemini' }), 'Written by Gemini (Hemmingway asleep)');
    assert.strictEqual(writerResultBadge({ fallbackUsed: false, license: 'CC-BY-NC-4.0' }), 'Written by Hemmingway');
    assert.strictEqual(writerIntensityLevel('Light'), 'low');
    assert.strictEqual(writerIntensityLevel('Medium'), 'medium');
    assert.strictEqual(writerIntensityLevel('Strong'), 'xhigh');
    assert.strictEqual(writerIntensityLevel('off'), 'off');
  });

  it('keeps labelled Writer controls, dedicated Result, Advanced, and 412 px stacking', function () {
    assert.ok(html.indexOf('for="writerPrompt"') !== -1);
    assert.ok(html.indexOf('Your text or direction') !== -1);
    assert.ok(html.indexOf('Write something new from your direction.') !== -1);
    assert.ok(html.indexOf('Improve text you paste in.') !== -1);
    assert.ok(html.indexOf('Make text sound more natural.') !== -1);
    assert.ok(html.indexOf('Write a conversation.') !== -1);
    assert.ok(html.indexOf('id="writerOutputCard"') !== -1);
    assert.ok(html.indexOf('id="writerAuthorLabel"') !== -1);
    assert.ok(html.indexOf('id="btnWriterCopy"') !== -1);
    assert.ok(html.indexOf('id="writerAdvanced"') !== -1);
    assert.ok(html.indexOf('Hemmingway runs alongside Qwen. Wake takes a few minutes if the G4 is asleep.') !== -1);
    assert.ok(html.indexOf('pbOn || writerOn') !== -1);
    assert.ok(html.indexOf('max-width:412px') !== -1);
    assert.ok(html.indexOf('prefers-reduced-motion') !== -1);
    assert.ok(html.indexOf('allowGpuWake: false') !== -1);
    assert.ok(html.indexOf('writerThink: "medium"') !== -1);
    assert.ok(html.indexOf('.writerChoice[aria-pressed="true"]') !== -1);
    assert.strictEqual(writerFriendlyError({ error: 'gemini_fallback_failed', message: 'gemini_empty' }), 'Gemini could not write just now. Your text is still here.');
    assert.strictEqual(html.indexOf('No extra change'), -1);
    assert.strictEqual(html.indexOf('id="writerSaveToggle"'), -1);
    assert.strictEqual(html.indexOf('autoplay'), -1);
    const writerStart = html.indexOf('id="writerCard"');
    const writerEnd = html.indexOf('id="driveCard"');
    const writerHtml = html.slice(writerStart, writerEnd);
    assert.ok(writerHtml.indexOf('colab-qwen-g4') === -1);
    assert.ok(writerHtml.indexOf('comfy-render-1') === -1);
    const statusAt = writerHtml.indexOf('id="writerStatusLine"');
    const modeAt = writerHtml.indexOf('What do you want to do?');
    const changeAt = writerHtml.indexOf('How much should it change?');
    const promptAt = writerHtml.indexOf('Your text or direction');
    const writeAt = writerHtml.indexOf('id="btnWriterSend"');
    const resultAt = writerHtml.indexOf('id="writerOutputCard"');
    const wakeAt = writerHtml.indexOf('Wake Hemmingway on the G4');
    const advancedAt = writerHtml.indexOf('id="writerAdvanced"');
    assert.ok(statusAt < modeAt && modeAt < changeAt && changeAt < promptAt && promptAt < writeAt);
    assert.ok(writeAt < resultAt && resultAt < wakeAt && wakeAt < advancedAt);
  });

  it('does not wake or switch the G4 when allowGpuWake is false and Hemmingway is asleep', async function () {
    let ensureCalls = 0;
    const geminiCalls = [];
    const writer = createHemmingwayWriter({
      cfg: { hemmingwayApiKey: '' },
      fetchFn: async function () { throw new Error('vllm_should_not_run'); }
    });
    const routes = createWriterRoutes({
      cfg: {
        geminiKey: 'gem-k',
        geminiModel: 'gemini-test',
        maxBody: 65536
      },
      writer: writer,
      qwenLifecycle: {
        snapshot: function () {
          return { activeMode: 'stopped', state: 'STOPPED', healthy: false, hostname: 'colab-qwen-g4', waking: false };
        },
        refreshHealth: async function () {},
        ensureMode: async function () {
          ensureCalls += 1;
          throw new Error('ensureMode_should_not_run');
        }
      },
      authoriseRequest: function () { return { ok: true }; },
      sendJson: function (res, status, body) { res.status = status; res.body = body; },
      readJsonBody: async function (req) { return { ok: true, parsed: req.parsed }; },
      commitD028Reef: async function () { return { committed: true }; },
      invokeGeminiCall: async function (opts) {
        geminiCalls.push(opts);
        return { ok: true, text: 'Gemini kept the G4 asleep.', model: 'gemini-test', finishReason: 'STOP' };
      }
    });
    const res = { headers: {} };
    await routes.handle({
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-correlation-id': 'd091-nowake-1' },
      parsed: { mode: 'draft', prompt: 'Write about the harbour.', allowGpuWake: false }
    }, res, '/v1/writer/hemmingway', Date.now());
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.fallbackUsed, true);
    assert.strictEqual(res.body.fallbackProvider, 'gemini');
    assert.strictEqual(res.body.text, 'Gemini kept the G4 asleep.');
    assert.strictEqual(ensureCalls, 0);
    assert.strictEqual(geminiCalls.length, 1);
  });

  it('still wakes through ensureMode when allowGpuWake is omitted', async function () {
    let ensureCalls = 0;
    const writer = {
      isConfigured: function () { return true; },
      probeHealth: async function () { return { ok: true }; },
      write: async function () {
        return {
          text: 'Hemmingway prose.',
          thinking: '',
          license: 'CC-BY-NC-4.0',
          modelTarget: 'hemmingway-1.5',
          model: 'hemmingway-1.5',
          mode: 'draft',
          thinkingLevel: 'medium',
          temperature: 1,
          fallbackUsed: false
        };
      }
    };
    const routes = createWriterRoutes({
      cfg: { maxBody: 65536 },
      writer: writer,
      qwenLifecycle: {
        snapshot: function () {
          return { activeMode: 'hemmingway', state: 'ONLINE', healthy: true, hostname: 'colab-qwen-g4', activeIp: '100.64.0.9' };
        },
        ensureMode: async function () {
          ensureCalls += 1;
          return { activeMode: 'hemmingway', hostname: 'colab-qwen-g4', activeIp: '100.64.0.9' };
        }
      },
      authoriseRequest: function () { return { ok: true }; },
      sendJson: function (res, status, body) { res.status = status; res.body = body; },
      readJsonBody: async function (req) { return { ok: true, parsed: req.parsed }; },
      commitD028Reef: async function () { return { committed: true }; }
    });
    const res = { headers: {} };
    await routes.handle({
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-correlation-id': 'd091-wake-default-1' },
      parsed: { mode: 'draft', prompt: 'Write about the harbour.' }
    }, res, '/v1/writer/hemmingway', Date.now());
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(ensureCalls, 1);
    assert.strictEqual(res.body.fallbackUsed, false);
  });
});
