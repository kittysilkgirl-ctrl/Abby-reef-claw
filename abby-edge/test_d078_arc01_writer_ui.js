'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { describe, it } = require('node:test');
const { buildConsoleHtml } = require('./console_ui.js');

describe('D-079 /ARC01 Writer surface', function () {
  const html = buildConsoleHtml({ mountPrefix: '/abby-edge', manifestHref: '/ARC01/manifest.json' });

  it('renders the Writer panel with British English controls and zero tables or grids', function () {
    assert.ok(html.indexOf('Writer (Hemmingway-1.5)') !== -1);
    assert.ok(html.indexOf('id="writerCard"') !== -1);
    assert.ok(html.indexOf('Hemmingway-1.5 • Personal / Non-Commercial (CC BY-NC 4.0)') !== -1);
    assert.ok(html.indexOf('Gemma 4 31B') !== -1);
    assert.ok(html.indexOf('Draft') !== -1);
    assert.ok(html.indexOf('Rewrite') !== -1);
    assert.ok(html.indexOf('Humanize') !== -1);
    assert.ok(html.indexOf('Dialogue') !== -1);
    assert.ok(html.indexOf('Extra High (Default)') !== -1);
    assert.ok(html.indexOf('1.0 recommended for natural prose') !== -1);
    assert.ok(html.indexOf('id="writerSource"') !== -1);
    assert.ok(html.indexOf('id="writerPrompt"') !== -1);
    assert.ok(html.indexOf('id="btnWriterVoice"') !== -1);
    assert.ok(html.indexOf('Save to Drive') !== -1);
    assert.ok(html.indexOf('Switch colab-qwen-g4 mode (Qwen / Hemmingway)') !== -1);
    assert.ok(html.indexOf('colab-qwen-g4') !== -1);
    assert.ok(html.indexOf('ComfyUI only') !== -1);
    assert.ok(html.indexOf('Thinking Trace') !== -1);
    assert.ok(html.indexOf('Copy Prose') !== -1);
    assert.ok(html.indexOf('Send Back to Rewrite') !== -1);
    assert.ok(html.indexOf('lang="en-GB"') !== -1);
    assert.strictEqual(html.indexOf('<table'), -1);
    assert.strictEqual(html.indexOf('display:grid'), -1);
    assert.strictEqual(html.indexOf('display: grid'), -1);
    assert.strictEqual(html.indexOf('inline-grid'), -1);
    assert.strictEqual(html.indexOf('|---'), -1);
  });

  it('wires Writer controls to /v1/writer/hemmingway and handles 409 plus SSE wake states', function () {
    assert.ok(html.indexOf('/v1/writer/hemmingway') !== -1);
    assert.ok(html.indexOf('/v1/writer/status') !== -1);
    assert.ok(html.indexOf('/v1/gpu/mode') !== -1);
    assert.ok(html.indexOf('qwen.mode.switching') !== -1);
    assert.ok(html.indexOf('Switching to Hemmingway...') !== -1);
    assert.ok(html.indexOf('Hemmingway Ready') !== -1);
    assert.ok(html.indexOf('Your draft is still here') !== -1);
    assert.ok(html.indexOf('Writer falls back to Gemini until the card is free.') !== -1);
    assert.ok(html.indexOf('shouldShowWriterSwitchingBanner') !== -1);
    assert.ok(html.indexOf('writerThinkingWrap").open = false') !== -1);
    assert.ok(html.indexOf('colab-qwen-g4 mode:') !== -1);
    assert.ok(html.indexOf('ComfyUI only') !== -1);
    assert.ok(html.indexOf('idle watchdog:') !== -1);
    assert.strictEqual(html.indexOf('Switch GPU Mode (Hemmingway / ComfyUI)'), -1);
  });

  it('keeps the OpenClaw skill on the non-commercial boundary and D-051', function () {
    const skill = fs.readFileSync(path.join(__dirname, '..', 'infra', 'claw-vm', 'skills', 'hemmingway-writer', 'SKILL.md'), 'utf8');
    assert.ok(skill.indexOf('POST') !== -1 || skill.indexOf('curl') !== -1);
    assert.ok(skill.indexOf('http://127.0.0.1:8790/v1/writer/hemmingway') !== -1);
    assert.ok(skill.indexOf('CC BY-NC 4.0') !== -1);
    assert.ok(skill.indexOf('zero HTML tables') !== -1);
    assert.strictEqual(skill.indexOf('|---'), -1);
    const reqGpu = fs.readFileSync(path.join(__dirname, '..', '.okf', 'requirements', 'd078-hemmingway-gpu-box.yaml'), 'utf8');
    const reqEdge = fs.readFileSync(path.join(__dirname, '..', '.okf', 'requirements', 'd078-hemmingway-claw-edge.yaml'), 'utf8');
    assert.ok(reqGpu.indexOf('id: "d078-hemmingway-gpu-box"') !== -1);
    assert.ok(reqEdge.indexOf('id: "d078-hemmingway-claw-edge"') !== -1);
  });
});
