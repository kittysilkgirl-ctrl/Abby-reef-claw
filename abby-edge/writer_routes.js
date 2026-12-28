'use strict';

function matchWriterPath(cleanPath) {
  const p = String(cleanPath || '');
  if (p === '/v1/writer/status') return { kind: 'status' };
  if (p === '/v1/writer/hemmingway') return { kind: 'write' };
  if (p === '/v1/gpu/mode') return { kind: 'gpu_mode' };
  return null;
}

function createWriterRoutes(deps) {
  const d = deps || {};
  const cfg = d.cfg || {};
  const writer = d.writer;
  const gpuLifecycle = d.gpuLifecycle;
  const driveSink = d.driveSink;
  const authoriseRequest = d.authoriseRequest;
  const sendJson = d.sendJson;
  const readJsonBody = d.readJsonBody;
  const commitD028Reef = d.commitD028Reef;
  const emitSseEvent = typeof d.emitSseEvent === 'function' ? d.emitSseEvent : function () {};
  const nowFn = typeof d.nowFn === 'function' ? d.nowFn : Date.now;

  async function statusPayload() {
    const gpu = gpuLifecycle && typeof gpuLifecycle.getGpuModeSnapshot === 'function'
      ? await gpuLifecycle.getGpuModeSnapshot()
      : { gpuMode: 'unknown', hemmingwayHealthy: false };
    const health = writer && typeof writer.probeHealth === 'function'
      ? await writer.probeHealth()
      : { ok: false };
    const configured = writer && typeof writer.isConfigured === 'function' ? writer.isConfigured() : false;
    return {
      ok: true,
      gpuMode: gpu.gpuMode || 'unknown',
      hemmingwayConfigured: Boolean(configured),
      hemmingwayHealthy: Boolean(health.ok || gpu.hemmingwayHealthy),
      license: 'CC-BY-NC-4.0',
      modelTarget: 'hemmingway-1.5',
      commercialSafeSeam: 'gemma-4-31b',
      thinkingLevels: ['off', 'low', 'medium', 'xhigh'],
      defaultThinkingLevel: 'xhigh',
      defaultTemperature: 1.0,
      modes: ['draft', 'rewrite', 'humanize', 'dialogue'],
      lifecycle_state: gpu.lifecycle_state,
      gcp_status: gpu.gcp_status,
      activeZone: gpu.activeZone,
      activeInstanceName: gpu.activeInstanceName,
      activeIp: gpu.activeIp,
      billingTier: gpu.billingTier
    };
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
        sendJson(res, 503, { ok: false, error: String((err && err.message) || 'writer_status_failed') }, '', startedAt, { route: 'writer_status' });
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
        if (mode !== 'hemmingway' && mode !== 'comfyui') {
          sendJson(res, 400, { ok: false, error: 'invalid_mode' }, correlationId, startedAt, { route: 'gpu_mode' });
          return true;
        }
        try {
          const result = await gpuLifecycle.ensureGpuMode(mode, {
            forceModeSwitch: Boolean(parsed.force || parsed.forceModeSwitch),
            correlationId: correlationId
          });
          sendJson(res, 200, Object.assign({ ok: true, correlationId: correlationId }, result), correlationId, startedAt, { route: 'gpu_mode' });
        } catch (err) {
          const status = (err && err.status) || 502;
          sendJson(res, status, {
            ok: false,
            error: String((err && err.message) || 'gpu_mode_failed'),
            message: err && err.status === 409
              ? 'ComfyUI is rendering. The GPU mode was left unchanged.'
              : undefined,
            queue_running: err && err.queue_running
          }, correlationId, startedAt, { route: 'gpu_mode' });
        }
        return true;
      }

      try {
        const modelTarget = String(parsed.modelTarget || 'hemmingway-1.5');
        const targetMode = 'hemmingway';
        const gpu = await gpuLifecycle.ensureGpuMode(targetMode, {
          forceModeSwitch: Boolean(parsed.forceModeSwitch || parsed.force),
          correlationId: correlationId
        });
        const written = await writer.write(parsed);
        if (gpuLifecycle && typeof gpuLifecycle.noteActivity === 'function') {
          gpuLifecycle.noteActivity();
        }
        if (gpuLifecycle && typeof gpuLifecycle.noteHemmingwayActivity === 'function') {
          await gpuLifecycle.noteHemmingwayActivity();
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
          leg: 'hemmingway',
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
          gpuMode: gpu.gpuMode || 'hemmingway',
          license: written.license
        });

        sendJson(res, 200, {
          ok: true,
          correlationId: correlationId,
          text: written.text,
          thinking: written.thinking,
          license: written.license,
          gpuMode: gpu.gpuMode || 'hemmingway',
          modelTarget: written.modelTarget,
          mode: written.mode,
          thinkingLevel: written.thinkingLevel,
          temperature: written.temperature,
          drive: drive,
          reef: reef
        }, correlationId, startedAt, { route: 'writer_hemmingway' });
      } catch (err) {
        const status = (err && err.status) || 502;
        sendJson(res, status, {
          ok: false,
          error: String((err && err.message) || 'writer_failed'),
          message: err && err.status === 409
            ? 'ComfyUI is rendering. The draft was left unchanged.'
            : undefined,
          queue_running: err && err.queue_running
        }, correlationId, startedAt, { route: 'writer_hemmingway' });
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
