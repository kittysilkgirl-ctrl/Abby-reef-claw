'use strict';

const {
  isFallbackEligible,
  geminiConfigured,
  gemmaConfigured,
  structuredWriterError,
  writeWithGeminiFallback,
  fallbackUnconfiguredError
} = require('./writer_fallback.js');
const { normaliseModelTarget } = require('./hemmingway_writer.js');

function matchWriterPath(cleanPath) {
  const p = String(cleanPath || '');
  if (p === '/v1/writer/status') return { kind: 'status' };
  if (p === '/v1/writer/hemmingway') return { kind: 'write' };
  if (p === '/v1/gpu/mode') return { kind: 'gpu_mode' };
  if (p === '/v1/qwen/mode') return { kind: 'gpu_mode' };
  return null;
}

function createWriterRoutes(deps) {
  const d = deps || {};
  const cfg = d.cfg || {};
  const writer = d.writer;
  const qwenLifecycle = d.qwenLifecycle;
  const gpuLifecycle = d.gpuLifecycle;
  const driveSink = d.driveSink;
  const authoriseRequest = d.authoriseRequest;
  const sendJson = d.sendJson;
  const readJsonBody = d.readJsonBody;
  const commitD028Reef = d.commitD028Reef;
  const emitSseEvent = typeof d.emitSseEvent === 'function' ? d.emitSseEvent : function () {};
  const nowFn = typeof d.nowFn === 'function' ? d.nowFn : Date.now;
  const invokeGeminiCall = d.invokeGeminiCall;

  function qwenSnap() {
    return qwenLifecycle && typeof qwenLifecycle.snapshot === 'function'
      ? qwenLifecycle.snapshot()
      : { activeMode: 'stopped', state: 'STOPPED', healthy: false, hostname: 'colab-qwen-g4', activeIp: '' };
  }

  async function statusPayload() {
    if (qwenLifecycle && typeof qwenLifecycle.refreshHealth === 'function') {
      try { await qwenLifecycle.refreshHealth(); } catch (e) {}
    }
    const snap = qwenSnap();
    const gpu = gpuLifecycle && typeof gpuLifecycle.snapshot === 'function' ? gpuLifecycle.snapshot() : {};
    const health = writer && typeof writer.probeHealth === 'function'
      ? await writer.probeHealth()
      : { ok: false };
    const configured = writer && typeof writer.isConfigured === 'function' ? writer.isConfigured() : false;
    const activeMode = snap.activeMode || 'stopped';
    const layout = snap.layout || String(cfg.qwenG4Layout || 'coresident');
    const hemmingwayHealthy = Boolean(
      health.ok
      || snap.hemmingwayHealthy
      || activeMode === 'hemmingway'
      || (layout === 'coresident' && snap.hemmingwayHealthy)
    );
    return {
      ok: true,
      activeMode: activeMode,
      gpuMode: activeMode,
      layout: layout,
      hostname: snap.hostname || 'colab-qwen-g4',
      backend: snap.backend || String(cfg.qwenBackend || 'colab'),
      hemmingwayConfigured: Boolean(configured),
      hemmingwayHealthy: hemmingwayHealthy,
      qwenHealthy: Boolean(snap.qwenHealthy || (activeMode === 'qwen' && snap.healthy)),
      license: 'CC-BY-NC-4.0',
      modelTarget: 'hemmingway-1.5',
      commercialSafeSeam: 'gemma-4-31b',
      thinkingLevels: ['off', 'low', 'medium', 'xhigh'],
      defaultThinkingLevel: 'xhigh',
      defaultTemperature: 1.0,
      modes: ['draft', 'rewrite', 'humanize', 'dialogue'],
      lifecycle_state: snap.state || 'STOPPED',
      waking: Boolean(snap.waking),
      lastError: snap.lastError || '',
      lastWake: snap.lastWake || null,
      activeIp: snap.activeIp || '',
      comfyHost: 'comfy-render-1',
      comfyRole: 'comfyui-only',
      activeZone: gpu.activeZone || '',
      activeInstanceName: gpu.activeInstanceName || '',
      billingTier: gpu.billingTier || ''
    };
  }

  async function ensureWriterHost(modelTarget, correlationId) {
    if (modelTarget === 'gemma-4-31b') {
      return { activeMode: 'gemma', gpuMode: 'gemma', hostname: 'gemma' };
    }
    if (!qwenLifecycle || typeof qwenLifecycle.ensureMode !== 'function') {
      const err = new Error('qwen_lifecycle_missing');
      err.status = 503;
      err.fallbackEligible = true;
      throw err;
    }
    emitSseEvent('qwen.mode.switching', {
      correlationId: correlationId,
      to: 'hemmingway',
      hostname: 'colab-qwen-g4'
    });
    const snap = await qwenLifecycle.ensureMode('hemmingway', { correlationId: correlationId });
    return {
      activeMode: (snap && snap.activeMode) || 'hemmingway',
      gpuMode: (snap && snap.activeMode) || 'hemmingway',
      activeIp: snap && snap.activeIp,
      hostname: (snap && snap.hostname) || 'colab-qwen-g4',
      backend: snap && snap.backend
    };
  }

  function sendStructuredError(res, err, correlationId, startedAt, route) {
    const status = (err && err.status) || 502;
    sendJson(res, status, structuredWriterError(err, route + '_failed'), correlationId, startedAt, { route: route });
  }

  function allowGpuWake(parsed) {
    return !(parsed && (parsed.allowGpuWake === false || parsed.allowGpuWake === 'false'));
  }

  async function hemmingwayReadyWithoutWake() {
    if (qwenLifecycle && typeof qwenLifecycle.refreshHealth === 'function') {
      try { await qwenLifecycle.refreshHealth(); } catch (e) {}
    }
    const snap = qwenSnap();
    const layout = String(snap.layout || cfg.qwenG4Layout || 'coresident');
    const health = writer && typeof writer.probeHealth === 'function'
      ? await writer.probeHealth()
      : { ok: false };
    if (layout === 'coresident') {
      if (!(health && health.ok) && !snap.hemmingwayHealthy) return null;
      return {
        activeMode: 'coresident',
        gpuMode: 'coresident',
        layout: 'coresident',
        hostname: snap.hostname || 'colab-qwen-g4',
        activeIp: snap.activeIp || '',
        backend: snap.backend
      };
    }
    if (String(snap.activeMode || '') !== 'hemmingway') return null;
    if (!(health && health.ok) && !snap.healthy) return null;
    return {
      activeMode: 'hemmingway',
      gpuMode: 'hemmingway',
      layout: 'exclusive',
      hostname: snap.hostname || 'colab-qwen-g4',
      activeIp: snap.activeIp || '',
      backend: snap.backend
    };
  }

  async function writePrimaryOrFallback(parsed, correlationId) {
    const modelTarget = normaliseModelTarget(parsed.modelTarget || 'hemmingway-1.5');
    const spec = Object.assign({}, parsed, { correlationId: correlationId, modelTarget: modelTarget });
    try {
      if (modelTarget === 'gemma-4-31b' && !gemmaConfigured(cfg)) {
        const err = new Error('writer_primary_unavailable');
        err.status = 503;
        err.fallbackEligible = true;
        throw err;
      }
      if (modelTarget !== 'gemma-4-31b' && !allowGpuWake(parsed)) {
        const readyHost = await hemmingwayReadyWithoutWake();
        if (!readyHost) {
          const err = new Error('writer_primary_unavailable');
          err.status = 503;
          err.fallbackEligible = true;
          throw err;
        }
        const written = await writer.write(spec);
        return { host: readyHost, written: written };
      }
      const host = await ensureWriterHost(modelTarget, correlationId);
      const written = await writer.write(spec);
      return { host: host, written: written };
    } catch (err) {
      if (!isFallbackEligible(err, modelTarget)) throw err;
      if (!geminiConfigured(cfg, invokeGeminiCall)) {
        if (modelTarget === 'gemma-4-31b' && !gemmaConfigured(cfg)) {
          throw fallbackUnconfiguredError();
        }
        if (!gemmaConfigured(cfg) && !geminiConfigured(cfg, invokeGeminiCall)) {
          throw fallbackUnconfiguredError();
        }
        throw err;
      }
      const written = await writeWithGeminiFallback(spec, {
        cfg: cfg,
        invokeGeminiCall: invokeGeminiCall,
        nowFn: nowFn
      });
      return {
        host: {
          activeMode: 'gemini-fallback',
          gpuMode: 'gemini-fallback',
          hostname: 'gemini',
          activeIp: ''
        },
        written: written
      };
    }
  }

  async function handle(req, res, cleanPath, startedAt) {
    const matched = matchWriterPath(cleanPath);
    if (!matched) return false;

    if (matched.kind === 'status' && req.method === 'GET') {
      const gate = authoriseRequest(req, false);
      if (!gate.ok) {
        sendJson(res, gate.status, { error: gate.error }, '', startedAt);
        return true;
      }
      try {
        const body = await statusPayload();
        sendJson(res, 200, body, '', startedAt, { route: 'writer_status' });
      } catch (err) {
        sendStructuredError(res, err, '', startedAt, 'writer_status');
      }
      return true;
    }

    if ((matched.kind === 'write' || matched.kind === 'gpu_mode') && req.method === 'POST') {
      const gate = authoriseRequest(req, true);
      if (!gate.ok) {
        sendJson(res, gate.status, { error: gate.error }, '', startedAt);
        return true;
      }
      if ((req.headers['content-type'] || '').indexOf('application/json') === -1) {
        sendJson(res, 415, { error: 'json_only' }, '', startedAt);
        return true;
      }
      const bodyRes = await readJsonBody(req, cfg.maxBody || 65536);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.status, { error: bodyRes.error, maxBytes: bodyRes.maxBytes }, '', startedAt);
        return true;
      }
      const parsed = bodyRes.parsed || {};
      const hdrCid = req.headers['x-correlation-id'];
      const correlationId = (typeof hdrCid === 'string' && hdrCid.trim())
        ? hdrCid.trim()
        : ((typeof parsed.correlationId === 'string' && parsed.correlationId) ? parsed.correlationId : ('writer-' + nowFn()));
      if (typeof correlationId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(correlationId)) {
        sendJson(res, 400, { error: 'correlationId_invalid' }, '', startedAt);
        return true;
      }

      if (matched.kind === 'gpu_mode') {
        const mode = String(parsed.mode || '').trim().toLowerCase();
        if (mode !== 'hemmingway' && mode !== 'qwen') {
          sendJson(res, 400, { ok: false, error: 'invalid_mode' }, correlationId, startedAt, { route: 'gpu_mode' });
          return true;
        }
        try {
          if (!qwenLifecycle || typeof qwenLifecycle.ensureMode !== 'function') {
            const err = new Error('qwen_lifecycle_missing');
            err.status = 503;
            throw err;
          }
          const result = await qwenLifecycle.ensureMode(mode, { correlationId: correlationId });
          sendJson(res, 200, Object.assign({ ok: true, correlationId: correlationId, gpuMode: result.activeMode }, result), correlationId, startedAt, { route: 'gpu_mode' });
        } catch (err) {
          sendStructuredError(res, err, correlationId, startedAt, 'gpu_mode');
        } finally {
          if (qwenLifecycle && typeof qwenLifecycle.snapshot === 'function') {
            const snap = qwenLifecycle.snapshot();
            if (snap && snap.activeMode === 'switching' && typeof qwenLifecycle.refreshHealth === 'function') {
              try { await qwenLifecycle.refreshHealth(); } catch (e) {}
            }
          }
        }
        return true;
      }

      try {
        const outcome = await writePrimaryOrFallback(parsed, correlationId);
        const host = outcome.host;
        const written = outcome.written;
        if (qwenLifecycle && typeof qwenLifecycle.noteActivity === 'function' && !written.fallbackUsed) {
          qwenLifecycle.noteActivity();
        }

        let drive = null;
        const saveSpec = parsed.saveToDrive;
        if (saveSpec && driveSink && typeof driveSink.saveAsset === 'function') {
          const relativePath = typeof saveSpec === 'object'
            ? String(saveSpec.relativePath || saveSpec.path || '').trim()
            : String(saveSpec || '').trim();
          if (relativePath) {
            drive = await driveSink.saveAsset({
              correlationId: correlationId,
              relativePath: relativePath,
              mimeType: 'text/markdown',
              content: written.text,
              sourceRoute: 'writer_hemmingway'
            });
          }
        }

        const mediaPointers = drive && drive.sha256 ? [{
          sha256: drive.sha256,
          driveUri: drive.driveUri,
          fileId: drive.fileId,
          relativePath: drive.relativePath,
          mimeType: drive.mimeType,
          sourceRoute: 'writer_hemmingway'
        }] : [];

        const branchWrap = [{
          leg: written.fallbackUsed ? 'gemini' : 'hemmingway',
          ok: true,
          status: 'ok',
          durationMs: written.durationMs,
          timeoutMs: cfg.hemmingwayTimeoutMs || 180000,
          reply: written.text,
          model: written.model
        }];

        let reef;
        try {
          reef = await commitD028Reef(
            correlationId,
            'writer_hemmingway',
            String(parsed.prompt || parsed.sourceText || '').slice(0, 2000),
            branchWrap,
            written.text,
            mediaPointers,
            parsed.subjects
          );
        } catch (re) {
          reef = {
            committed: false,
            historyCommitted: Boolean(re && re.historyCommitted),
            historyId: (re && re.historyId) || '',
            error: String((re && re.message) || 'reef_commit_failed')
          };
        }

        emitSseEvent('writer.hemmingway.completed', {
          correlationId: correlationId,
          gpuMode: host.gpuMode || 'hemmingway',
          activeMode: host.activeMode || 'hemmingway',
          hostname: host.hostname || 'colab-qwen-g4',
          license: written.license,
          fallbackUsed: Boolean(written.fallbackUsed),
          fallbackProvider: written.fallbackProvider || ''
        });

        sendJson(res, 200, {
          ok: true,
          correlationId: correlationId,
          text: written.text,
          thinking: written.thinking,
          license: written.license,
          gpuMode: host.gpuMode || 'hemmingway',
          activeMode: host.activeMode || 'hemmingway',
          hostname: host.hostname || 'colab-qwen-g4',
          activeIp: host.activeIp || '',
          modelTarget: written.modelTarget,
          mode: written.mode,
          thinkingLevel: written.thinkingLevel,
          temperature: written.temperature,
          fallbackUsed: Boolean(written.fallbackUsed),
          fallbackProvider: written.fallbackProvider || '',
          drive: drive,
          reef: reef
        }, correlationId, startedAt, { route: 'writer_hemmingway' });
      } catch (err) {
        sendStructuredError(res, err, correlationId, startedAt, 'writer_hemmingway');
      } finally {
        if (qwenLifecycle && typeof qwenLifecycle.snapshot === 'function') {
          const snap = qwenLifecycle.snapshot();
          if (snap && snap.activeMode === 'switching' && typeof qwenLifecycle.refreshHealth === 'function') {
            try { await qwenLifecycle.refreshHealth(); } catch (e) {}
          }
        }
      }
      return true;
    }

    if (matched.kind === 'status' || matched.kind === 'write' || matched.kind === 'gpu_mode') {
      sendJson(res, 405, { error: 'method_not_allowed' }, '', startedAt, { route: 'writer' });
      return true;
    }
    return false;
  }

  return {
    handle: handle,
    matchWriterPath: matchWriterPath,
    statusPayload: statusPayload
  };
}

module.exports = {
  createWriterRoutes: createWriterRoutes,
  matchWriterPath: matchWriterPath
};
