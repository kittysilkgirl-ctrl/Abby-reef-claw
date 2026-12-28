'use strict';

function normalizeCrText(crInput) {
  if (typeof crInput === 'string') {
    return crInput.trim();
  }
  if (crInput && typeof crInput === 'object' && !Array.isArray(crInput)) {
    const lines = [];
    if (crInput.id) lines.push('CR ID: ' + String(crInput.id).trim());
    if (crInput.title) lines.push('Title: ' + String(crInput.title).trim());
    if (Array.isArray(crInput.targetFiles) && crInput.targetFiles.length) {
      lines.push('Target Files: ' + crInput.targetFiles.map(function (f) { return String(f).trim(); }).filter(Boolean).join(', '));
    } else if (typeof crInput.targetFiles === 'string' && crInput.targetFiles.trim()) {
      lines.push('Target Files: ' + crInput.targetFiles.trim());
    }
    if (crInput.description) lines.push('Description:\n' + String(crInput.description).trim());
    if (crInput.context) lines.push('Context:\n' + String(crInput.context).trim());
    if (!lines.length) {
      return JSON.stringify(crInput, null, 2).trim();
    }
    return lines.join('\n').trim();
  }
  return '';
}

function cleanStringList(arr, maxItems, maxItemChars) {
  if (!Array.isArray(arr)) return [];
  return arr
    .map(function (x) { return String(x === undefined || x === null ? '' : x).trim(); })
    .filter(Boolean)
    .slice(0, maxItems || 16)
    .map(function (s) { return s.slice(0, maxItemChars || 600); });
}

function parseStrictJsonObject(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) {
    throw new Error('empty_json_response');
  }
  let candidate = trimmed;
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced && fenced[1]) {
    candidate = fenced[1].trim();
  } else {
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      candidate = trimmed.slice(firstBrace, lastBrace + 1);
    }
  }
  const parsed = JSON.parse(candidate);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('json_root_not_object');
  }
  return parsed;
}

function extractCleanCodeArtifact(rawOutput, deliverableMode) {
  const raw = String(rawOutput || '');
  const low = raw.toLowerCase();
  const openIdx = low.indexOf('<think>');
  const closeIdx = low.indexOf('</think>');
  if (openIdx !== -1 && closeIdx === -1) {
    throw new Error('qwen_truncated_inside_think_block');
  }
  const stripped = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (!stripped) {
    throw new Error('qwen_code_empty');
  }

  if (deliverableMode === 'SINGLE_FILE_CODE') {
    const blocks = [];
    const fenceRe = /```(?:[A-Za-z0-9_+-]+)?[ \t]*\n([\s\S]*?)```/g;
    let m;
    while ((m = fenceRe.exec(stripped)) !== null) {
      if (m[1] && m[1].trim()) {
        blocks.push(m[1].trim());
      }
    }
    if (blocks.length === 1) {
      return blocks[0];
    }
    const wholeFence = stripped.match(/^```(?:[A-Za-z0-9_+-]+)?\s*([\s\S]*?)\s*```$/);
    if (wholeFence && wholeFence[1] && wholeFence[1].trim()) {
      return wholeFence[1].trim();
    }
  }
  return stripped;
}

function buildStage1PrepassPrompt(crText, rawRequirement) {
  return [
    'You are Stage 1 (Functional Reviewer & Requirement Augmenter) in the Abby Reef gated software engineering pipeline.',
    'Review the Change Request (CR) and Raw Requirement below.',
    'Rules:',
    '1. Do not use Markdown tables, grids, or ASCII boxes anywhere.',
    '2. Identify missing functional edge cases, type/shape invariants, boundary validations, and error states implied by the CR and requirement without adding unrequested files or scope bloat.',
    '3. Determine deliverableMode:',
    '   - Use "SINGLE_FILE_CODE" whenever the user asks for a script, function, module, class, or single file (unless they explicitly ask for a separate test file or multi-file patch).',
    '   - Use "MULTI_FILE_CODE" ONLY when the CR or requirement explicitly requests multiple distinct files.',
    '4. Populate implementationTraps with 2 to 5 concrete pitfalls the coder must avoid (for example: exact matrix/tensor shapes at every step, native return types vs library wrappers, off-by-one/transpose traps, resource cleanup, or forbidden extra files).',
    '5. If the CR and Raw Requirement are fundamentally contradictory or impossible to implement without guessing critical missing facts, set prepassDecision to "BLOCKED" and populate blockingIssues.',
    '6. Otherwise set prepassDecision to "READY", write concise functionalReviewNotes, produce a clear augmentedRequirement, and list 2 to 8 concrete acceptanceCriteria (each prefixed AC-1, AC-2, etc.).',
    '7. Keep JSON strings concise and properly escaped. Respond ONLY with a valid JSON object matching this exact schema:',
    '{',
    '  "prepassDecision": "READY" | "BLOCKED",',
    '  "deliverableMode": "SINGLE_FILE_CODE" | "MULTI_FILE_CODE",',
    '  "functionalReviewNotes": ["string"],',
    '  "augmentedRequirement": "string",',
    '  "acceptanceCriteria": ["AC-1: ..."],',
    '  "implementationTraps": ["TRAP-1: ..."],',
    '  "blockingIssues": ["string"]',
    '}',
    '',
    '=== CHANGE REQUEST (CR) ===',
    crText,
    '',
    '=== RAW REQUIREMENT ===',
    rawRequirement
  ].join('\n');
}

function buildStage2QwenCodingPrompt(crText, prepass, repairContext) {
  const isSingle = prepass.deliverableMode === 'SINGLE_FILE_CODE';
  const scopeRules = isSingle
    ? [
        '1. DELIVERABLE SCOPE (STRICT SINGLE FILE): Output ONLY the single requested code file inside one fenced code block. Do NOT generate a separate test file, do NOT add "## File:" headers, and do NOT add trailing "**Notes**" or prose commentary outside the code.',
        '2. If self-verification is helpful, include lightweight assertions or clean CLI execution inside the single module entry point only if consistent with the requirement.'
      ]
    : [
        '1. DELIVERABLE SCOPE (MULTI-FILE): Output ONLY the specific files requested by the CR and Augmented Requirement, each labeled "## File: <path>" followed by its fenced code block. Do NOT invent unrequested bonus files or trailing "**Notes**" prose.'
      ];

  const lines = [
    'You are Stage 2 (Principal Implementation Engineer) in the Abby Reef gated software engineering pipeline.',
    'Implement the requested change so it satisfies the Change Request, Augmented Requirement, every Mandatory Acceptance Criterion, and avoids every Implementation Trap.',
    'Rules:'
  ].concat(scopeRules, [
    '3. REASONING CHECKLIST: Inside your <think> block, trace concrete example inputs, intermediate data/matrix shapes, return types, and error paths step-by-step against every AC-* and TRAP-* before emitting final code.',
    '4. Write production-grade, clean, modular code with explicit error handling. Do not leave TODO stubs or sample fallbacks, and do not use Markdown tables or grids.',
    '',
    '=== CHANGE REQUEST (CR) ===',
    crText,
    '',
    '=== AUGMENTED REQUIREMENT ===',
    prepass.augmentedRequirement,
    '',
    '=== MANDATORY ACCEPTANCE CRITERIA ===',
    prepass.acceptanceCriteria.map(function (ac, idx) { return (idx + 1) + '. ' + ac; }).join('\n')
  ]);

  if (prepass.implementationTraps && prepass.implementationTraps.length) {
    lines.push(
      '',
      '=== IMPLEMENTATION TRAPS TO AVOID ===',
      prepass.implementationTraps.map(function (t, idx) { return (idx + 1) + '. ' + t; }).join('\n')
    );
  }

  if (repairContext) {
    lines.push(
      '',
      '=== PRIOR GATE REVIEW REJECTION (FIX ALL DEFECTS BELOW IN THIS REPAIR PASS) ===',
      'Gate Summary: ' + (repairContext.summary || ''),
      'Unmet Criteria:\n' + (repairContext.unmetCriteria || []).map(function (u) { return '- ' + u; }).join('\n'),
      'Defects:\n' + (repairContext.defects || []).map(function (d) { return '- ' + d; }).join('\n'),
      'Remediation Guidance:\n' + (repairContext.remediationGuidance || []).map(function (g) { return '- ' + g; }).join('\n'),
      '',
      '=== PREVIOUS CANDIDATE CODE TO FIX ===',
      repairContext.priorCode || ''
    );
  }

  return lines.join('\n');
}

function buildStage3GateReviewPrompt(crText, rawRequirement, prepass, codeArtifact) {
  return [
    'You are Stage 3 (Adversarial Gate Auditor) in the Abby Reef software engineering pipeline.',
    'Audit the Candidate Implementation produced by Qwen against the Change Request, Raw Requirement, Augmented Requirement, Deliverable Mode (' + prepass.deliverableMode + '), Mandatory Acceptance Criteria, and Implementation Traps.',
    'Rules:',
    '1. Be candid, concrete, and strict. Do not rubber-stamp incomplete, buggy, dimension-mismatched, insecure, or truncated code.',
    '2. If deliverableMode is "SINGLE_FILE_CODE", verify the candidate is a clean single-file implementation without broken extra files.',
    '3. Do not use Markdown tables or grids.',
    '4. Check every Acceptance Criterion one by one. If ANY criterion is unmet or any concrete bug exists anywhere in the candidate output, set verdict to "FAIL".',
    '5. Set verdict to "PASS" ONLY when all acceptance criteria are genuinely satisfied and defects is empty.',
    '6. Keep JSON array strings concise (under 220 chars per item) and properly escaped so the JSON object closes cleanly. Respond ONLY with a valid JSON object matching this exact schema:',
    '{',
    '  "verdict": "PASS" | "FAIL",',
    '  "summary": "concise 1-3 sentence verdict summary",',
    '  "metCriteria": ["AC-1"],',
    '  "unmetCriteria": ["AC-2: exact reason"],',
    '  "defects": ["exact defect location and cause"],',
    '  "remediationGuidance": ["concrete fix step"]',
    '}',
    '',
    '=== CHANGE REQUEST (CR) ===',
    crText,
    '',
    '=== ORIGINAL RAW REQUIREMENT ===',
    rawRequirement,
    '',
    '=== AUGMENTED REQUIREMENT ===',
    prepass.augmentedRequirement,
    '',
    '=== MANDATORY ACCEPTANCE CRITERIA ===',
    prepass.acceptanceCriteria.join('\n'),
    '',
    '=== IMPLEMENTATION TRAPS CHECKLIST ===',
    (prepass.implementationTraps || []).join('\n'),
    '',
    '=== CANDIDATE IMPLEMENTATION (FROM QWEN) ===',
    codeArtifact
  ].join('\n');
}

function buildFailureDossier(state) {
  const lines = [
    'WORKFLOW STATUS: STEP_FAILED',
    'FAILED STAGE: ' + state.failedStage,
    'FAILURE REASON: ' + state.failureReason
  ];
  if (state.prepass && state.prepass.deliverableMode) {
    lines.push('DELIVERABLE MODE: ' + state.prepass.deliverableMode);
  }
  if (state.prepass && state.prepass.functionalReviewNotes && state.prepass.functionalReviewNotes.length) {
    lines.push('', 'STAGE 1 FUNCTIONAL REVIEW NOTES:');
    state.prepass.functionalReviewNotes.forEach(function (n) { lines.push('* ' + n); });
  }
  if (state.prepass && state.prepass.blockingIssues && state.prepass.blockingIssues.length) {
    lines.push('', 'STAGE 1 BLOCKING ISSUES:');
    state.prepass.blockingIssues.forEach(function (b) { lines.push('* ' + b); });
  }
  if (state.prepass && state.prepass.augmentedRequirement) {
    lines.push('', 'AUGMENTED REQUIREMENT:', state.prepass.augmentedRequirement);
  }
  if (state.prepass && state.prepass.acceptanceCriteria && state.prepass.acceptanceCriteria.length) {
    lines.push('', 'ACCEPTANCE CRITERIA:');
    state.prepass.acceptanceCriteria.forEach(function (ac) { lines.push('* ' + ac); });
  }
  if (state.prepass && state.prepass.implementationTraps && state.prepass.implementationTraps.length) {
    lines.push('', 'IMPLEMENTATION TRAPS:');
    state.prepass.implementationTraps.forEach(function (t) { lines.push('* ' + t); });
  }
  if (state.gateReview) {
    if (state.gateReview.summary) {
      lines.push('', 'STAGE 3 GATE SUMMARY:', state.gateReview.summary);
    }
    if (state.gateReview.unmetCriteria && state.gateReview.unmetCriteria.length) {
      lines.push('', 'UNMET ACCEPTANCE CRITERIA:');
      state.gateReview.unmetCriteria.forEach(function (u) { lines.push('* ' + u); });
    }
    if (state.gateReview.defects && state.gateReview.defects.length) {
      lines.push('', 'DEFECTS FLAGGED:');
      state.gateReview.defects.forEach(function (d) { lines.push('* ' + d); });
    }
    if (state.gateReview.remediationGuidance && state.gateReview.remediationGuidance.length) {
      lines.push('', 'REMEDIATION GUIDANCE:');
      state.gateReview.remediationGuidance.forEach(function (g) { lines.push('* ' + g); });
    }
  }
  if (state.codeArtifact) {
    lines.push('', 'CANDIDATE CODE ARTIFACT (FAILED GATE):', state.codeArtifact);
  }
  return lines.join('\n');
}

/**
 * Executes the deterministic CR workflow:
 *   Stage 1 (Gemini Pre-Pass, 8192 maxOutputTokens)
 *   -> Stage 2 (Unleashed Local Qwen Coding, max_tokens omitted unless explicitly overridden, temp=0.6, top_p=0.95)
 *   -> Stage 3 (Gemini Gate Review, 8192 maxOutputTokens)
 *   -> Optional Post-Gate Drive Sink (D-058: runs strictly when Stage 3 === PASSED)
 */
async function executeCrWorkflow(input, deps) {
  const nowFn = deps.nowFn || Date.now;
  const startedAt = nowFn();
  const correlationId = input.correlationId;
  const crText = input.crText;
  const rawRequirement = input.rawRequirement;
  const qwenMaxTokens = input.qwenMaxTokens !== undefined ? input.qwenMaxTokens : null;
  const allowRepair = Boolean(input.repair);
  const saveToDriveSpec = input.saveToDrive || null;
  const geminiReviewMaxTokens = deps.geminiReviewMaxTokens || 8192;
  const stage1TimeoutMs = deps.stage1TimeoutMs || 60000;
  const stage2TimeoutMs = deps.stage2TimeoutMs || 180000;
  const stage3TimeoutMs = deps.stage3TimeoutMs || 60000;

  const stages = [];
  let prepass = null;
  let codeArtifact = '';
  let gateReview = null;
  let repairUsed = false;
  let driveAsset = null;
  let codingFallbackUsed = false;
  let codingFallbackProvider = '';
  let codingFallbackModel = '';
  let codingEngine = 'qwen';

  function isQwenOfflineCodingFailure(res) {
    if (!res || res.ok) return false;
    const status = String(res.status || '').toLowerCase();
    const err = String(res.error || '').toLowerCase();
    if (status === 'circuit_open' || status === 'unreachable' || status === 'timeout') return true;
    return err.indexOf('qwen_circuit_open') !== -1 ||
      err.indexOf('qwen_dns_unresolved') !== -1 ||
      err.indexOf('eai_again') !== -1 ||
      err.indexOf('enotfound') !== -1 ||
      err.indexOf('econnrefused') !== -1 ||
      err.indexOf('qwen_health_') !== -1 ||
      err.indexOf('timeout') !== -1 ||
      err.indexOf('unreachable') !== -1 ||
      err.indexOf('vllm_key_missing') !== -1;
  }

  function notifyStage(stageName, status, extra) {
    if (typeof deps.emitSseEvent === 'function') {
      deps.emitSseEvent('workflow.cr.stage', Object.assign({
        correlationId: correlationId,
        stage: stageName,
        status: status,
        ts: new Date(nowFn()).toISOString()
      }, extra || {}));
    }
  }

  async function finalizeAndCommit(ok, failedStage, failureReason) {
    let finalOk = ok;
    let finalFailedStage = failedStage;
    let finalFailureReason = failureReason;
    const mediaPointers = Array.isArray(input.mediaPointers) ? input.mediaPointers.slice() : [];
    let uploadedForRollback = null;

    // D-058 Gate Rule: Drive upload executes STRICTLY when Stage 3 passed!
    if (finalOk && saveToDriveSpec && deps.driveSink) {
      notifyStage('drive_asset_sink', 'running');
      const td = nowFn();
      try {
        const saved = await deps.driveSink.saveAsset({
          correlationId: correlationId,
          relativePath: saveToDriveSpec.relativePath,
          mimeType: saveToDriveSpec.mimeType,
          content: codeArtifact,
          sourceRoute: 'workflow_cr_verified'
        });
        uploadedForRollback = saved;
        driveAsset = saved;
        mediaPointers.push({
          sha256: saved.sha256,
          driveUri: saved.driveUri,
          fileId: saved.fileId,
          relativePath: saved.relativePath,
          mimeType: saved.mimeType,
          sourceRoute: 'workflow_cr_verified'
        });
        stages.push({
          stage: 'drive_asset_sink',
          engine: 'drive_file_rest',
          ok: true,
          status: saved.deduplicated ? 'deduplicated' : 'ok',
          durationMs: nowFn() - td,
          timeoutMs: 30000,
          error: '',
          preview: saved.driveUri
        });
      } catch (dErr) {
        const dReason = dErr && dErr.errorCode
          ? (dErr.rule ? (dErr.errorCode + ':' + dErr.rule) : dErr.errorCode)
          : String((dErr && dErr.message) || 'drive_upload_failed');
        finalOk = false;
        finalFailedStage = 'drive_asset_sink';
        finalFailureReason = dReason;
        driveAsset = {
          ok: false,
          error: (dErr && dErr.errorCode) || 'drive_upload_failed',
          rule: (dErr && dErr.rule) || null
        };
        stages.push({
          stage: 'drive_asset_sink',
          engine: 'drive_file_rest',
          ok: false,
          status: 'error',
          durationMs: nowFn() - td,
          timeoutMs: 30000,
          error: dReason,
          preview: ''
        });
      }
    }

    const workflowStatus = finalOk ? 'PASSED' : 'STEP_FAILED';
    const augmentedFailureReport = finalOk ? '' : buildFailureDossier({
      failedStage: finalFailedStage,
      failureReason: finalFailureReason,
      prepass: prepass,
      gateReview: gateReview,
      codeArtifact: codeArtifact
    });
    const stitchedSummary = finalOk
      ? ('[WORKFLOW:PASSED] ' + (gateReview ? gateReview.summary : '') + '\n' + codeArtifact)
      : augmentedFailureReport;

    const branchRecords = stages.map(function (s) {
      return {
        leg: s.stage + ':' + s.engine,
        ok: s.ok,
        status: s.status,
        durationMs: s.durationMs,
        timeoutMs: s.timeoutMs,
        reply: s.ok ? s.preview : '',
        error: s.ok ? '' : s.error
      };
    });

    let reef = { committed: false };
    if (typeof deps.commitD028Reef === 'function') {
      try {
        const reefQueryText = 'CR WORKFLOW [' + workflowStatus + ']\nCR: ' + crText.slice(0, 800) + '\nREQ: ' + rawRequirement.slice(0, 800);
        reef = await deps.commitD028Reef(
          correlationId,
          'workflow_cr',
          reefQueryText,
          branchRecords,
          stitchedSummary,
          mediaPointers,
          input.subjects
        );
        if (uploadedForRollback && reef.committed && typeof deps.emitSseEvent === 'function') {
          deps.emitSseEvent('drive.asset.saved', {
            correlationId: correlationId,
            sourceRoute: 'workflow_cr_verified',
            relativePath: uploadedForRollback.relativePath,
            fileId: uploadedForRollback.fileId,
            sha256: uploadedForRollback.sha256,
            driveUri: uploadedForRollback.driveUri,
            deduplicated: uploadedForRollback.deduplicated,
            historyId: reef.historyId || ''
          });
        }
      } catch (re) {
        let orphanCleaned = false;
        if (uploadedForRollback && !re.historyCommitted && deps.driveSink) {
          orphanCleaned = await deps.driveSink.rollbackUnindexedAsset(uploadedForRollback);
          finalOk = false;
          finalFailedStage = 'reef_history_commit';
          finalFailureReason = 'reef_history_commit_failed_drive_rolled_back';
          driveAsset = { ok: false, error: 'reef_history_commit_failed_drive_rolled_back', orphanCleaned: orphanCleaned };
        }
        reef = {
          committed: false,
          historyCommitted: Boolean(re && re.historyCommitted),
          orphanCleaned: orphanCleaned,
          error: String((re && re.message) || 'reef_commit_failed')
        };
      }
    }

    const finalWorkflowStatus = finalOk ? 'PASSED' : 'STEP_FAILED';
    const finalReport = finalOk ? null : (augmentedFailureReport || buildFailureDossier({
      failedStage: finalFailedStage,
      failureReason: finalFailureReason,
      prepass: prepass,
      gateReview: gateReview,
      codeArtifact: codeArtifact
    }));

    notifyStage('completed', finalWorkflowStatus, {
      failedStage: finalFailedStage || null,
      repairUsed: repairUsed,
      driveSaved: Boolean(driveAsset && driveAsset.ok),
      reefCommitted: Boolean(reef && reef.committed)
    });

    return {
      ok: finalOk,
      workflowStatus: finalWorkflowStatus,
      failedStage: finalFailedStage || null,
      failureReason: finalFailureReason || null,
      repairUsed: repairUsed,
      correlationId: correlationId,
      totalDurationMs: nowFn() - startedAt,
      qwenMaxTokens: qwenMaxTokens === null ? 'unconstrained_vllm_context' : qwenMaxTokens,
      geminiReviewMaxTokens: geminiReviewMaxTokens,
      cr: crText,
      rawRequirement: rawRequirement,
      deliverableMode: prepass ? prepass.deliverableMode : 'SINGLE_FILE_CODE',
      prepass: prepass,
      augmentedRequirement: prepass ? prepass.augmentedRequirement : '',
      acceptanceCriteria: prepass ? prepass.acceptanceCriteria : [],
      implementationTraps: prepass ? prepass.implementationTraps : [],
      codeArtifact: codeArtifact,
      gateReview: gateReview,
      driveAsset: driveAsset,
      reply: finalOk ? codeArtifact : finalReport,
      augmentedFailureReport: finalReport,
      stages: stages,
      reef: reef,
      codingFallbackUsed: codingFallbackUsed,
      codingFallbackProvider: codingFallbackProvider || null,
      codingFallbackModel: codingFallbackModel || null,
      codingEngine: codingEngine
    };
  }

  // --- STAGE 1: Gemini Functional Review & Requirement Augmentation ---
  notifyStage('gemini_prepass', 'running');
  const t1 = nowFn();
  const s1Res = await deps.callGeminiJson({
    prompt: buildStage1PrepassPrompt(crText, rawRequirement),
    maxTokens: geminiReviewMaxTokens,
    temperature: 0.2,
    timeoutMs: stage1TimeoutMs,
    correlationId: correlationId
  });
  if (!s1Res.ok) {
    stages.push({
      stage: 'gemini_prepass',
      engine: 'gemini',
      ok: false,
      status: s1Res.status || 'error',
      durationMs: nowFn() - t1,
      timeoutMs: stage1TimeoutMs,
      error: s1Res.error || 'gemini_prepass_failed',
      preview: ''
    });
    return await finalizeAndCommit(false, 'gemini_prepass', s1Res.error || 'gemini_prepass_failed');
  }
  if (s1Res.finishReason === 'MAX_TOKENS') {
    const truncErr = 'gemini_prepass_truncated_max_tokens_' + geminiReviewMaxTokens;
    stages.push({
      stage: 'gemini_prepass',
      engine: 'gemini',
      ok: false,
      status: 'truncated',
      durationMs: nowFn() - t1,
      timeoutMs: stage1TimeoutMs,
      error: truncErr,
      preview: ''
    });
    return await finalizeAndCommit(false, 'gemini_prepass', truncErr);
  }

  try {
    const pObj = parseStrictJsonObject(s1Res.text);
    const decision = String(pObj.prepassDecision || '').trim().toUpperCase();
    const rawMode = String(pObj.deliverableMode || '').trim().toUpperCase();
    prepass = {
      prepassDecision: decision === 'READY' ? 'READY' : 'BLOCKED',
      deliverableMode: rawMode === 'MULTI_FILE_CODE' ? 'MULTI_FILE_CODE' : 'SINGLE_FILE_CODE',
      functionalReviewNotes: cleanStringList(pObj.functionalReviewNotes, 12, 500),
      augmentedRequirement: String(pObj.augmentedRequirement || '').trim(),
      acceptanceCriteria: cleanStringList(pObj.acceptanceCriteria, 12, 500),
      implementationTraps: cleanStringList(pObj.implementationTraps, 8, 500),
      blockingIssues: cleanStringList(pObj.blockingIssues, 10, 500)
    };

    if (prepass.prepassDecision !== 'READY') {
      const blockReason = prepass.blockingIssues.length
        ? ('prepass_blocked: ' + prepass.blockingIssues.join('; '))
        : 'prepass_blocked_by_reviewer';
      stages.push({
        stage: 'gemini_prepass',
        engine: 'gemini',
        ok: false,
        status: 'blocked',
        durationMs: nowFn() - t1,
        timeoutMs: stage1TimeoutMs,
        error: blockReason,
        preview: ''
      });
      return await finalizeAndCommit(false, 'gemini_prepass', blockReason);
    }

    if (!prepass.augmentedRequirement || !prepass.acceptanceCriteria.length) {
      throw new Error('prepass_missing_augmented_requirement_or_criteria');
    }

    stages.push({
      stage: 'gemini_prepass',
      engine: 'gemini',
      ok: true,
      status: 'ok',
      durationMs: nowFn() - t1,
      timeoutMs: stage1TimeoutMs,
      error: '',
      preview: ('[' + prepass.deliverableMode + '] ' + prepass.augmentedRequirement).slice(0, 360)
    });
  } catch (parseErr) {
    const errMsg = 'gemini_prepass_schema_invalid: ' + String((parseErr && parseErr.message) || 'parse_error');
    stages.push({
      stage: 'gemini_prepass',
      engine: 'gemini',
      ok: false,
      status: 'schema_error',
      durationMs: nowFn() - t1,
      timeoutMs: stage1TimeoutMs,
      error: errMsg,
      preview: ''
    });
    return await finalizeAndCommit(false, 'gemini_prepass', errMsg);
  }

  async function runCodingAndGateAttempt(stageSuffix, repairCtx) {
    const codeStageName = stageSuffix ? ('qwen_coding_' + stageSuffix) : 'qwen_coding';
    const gateStageName = stageSuffix ? ('gemini_gate_review_' + stageSuffix) : 'gemini_gate_review';

    notifyStage(codeStageName, 'running');
    const t2 = nowFn();
    let s2Res = await deps.callQwenCoder({
      prompt: buildStage2QwenCodingPrompt(crText, prepass, repairCtx),
      maxTokens: qwenMaxTokens,
      temperature: 0.6,
      topP: 0.95,
      timeoutMs: stage2TimeoutMs,
      correlationId: correlationId
    });
    if (!s2Res.ok && isQwenOfflineCodingFailure(s2Res) && typeof deps.callFallbackCoder === 'function') {
      stages.push({
        stage: codeStageName,
        engine: 'qwen',
        ok: false,
        status: s2Res.status || 'error',
        durationMs: nowFn() - t2,
        timeoutMs: stage2TimeoutMs,
        error: s2Res.error || 'qwen_coding_failed',
        preview: 'Qwen offline; attempting configured coding fallback.'
      });
      const fb = await deps.callFallbackCoder({
        prompt: buildStage2QwenCodingPrompt(crText, prepass, repairCtx),
        timeoutMs: stage2TimeoutMs,
        correlationId: correlationId
      });
      if (fb && fb.ok && (fb.rawText || fb.reply)) {
        codingFallbackUsed = true;
        codingFallbackProvider = String(fb.provider || 'fallback');
        codingFallbackModel = String(fb.model || '');
        codingEngine = codingFallbackProvider;
        s2Res = {
          ok: true,
          rawText: fb.rawText || fb.reply,
          reply: fb.reply || fb.rawText,
          finishReason: fb.finishReason || 'stop'
        };
      }
    }
    if (!s2Res.ok) {
      stages.push({
        stage: codeStageName,
        engine: 'qwen',
        ok: false,
        status: s2Res.status || 'error',
        durationMs: nowFn() - t2,
        timeoutMs: stage2TimeoutMs,
        error: s2Res.error || 'qwen_coding_failed',
        preview: ''
      });
      return { done: true, result: await finalizeAndCommit(false, codeStageName, s2Res.error || 'qwen_coding_failed') };
    }
    if (s2Res.finishReason === 'length') {
      const lenErr = 'qwen_context_limit_reached';
      stages.push({
        stage: codeStageName,
        engine: 'qwen',
        ok: false,
        status: 'truncated',
        durationMs: nowFn() - t2,
        timeoutMs: stage2TimeoutMs,
        error: lenErr,
        preview: ''
      });
      return { done: true, result: await finalizeAndCommit(false, codeStageName, lenErr) };
    }

    try {
      codeArtifact = extractCleanCodeArtifact(
        s2Res.rawText !== undefined ? s2Res.rawText : s2Res.reply,
        prepass.deliverableMode
      );
      stages.push({
        stage: codeStageName,
        engine: codingFallbackUsed ? codingFallbackProvider : 'qwen',
        ok: true,
        status: 'ok',
        durationMs: nowFn() - t2,
        timeoutMs: stage2TimeoutMs,
        error: '',
        preview: codeArtifact.slice(0, 360),
        codingFallbackUsed: codingFallbackUsed,
        codingFallbackProvider: codingFallbackProvider || null,
        codingFallbackModel: codingFallbackModel || null
      });
    } catch (qErr) {
      const qMsg = String((qErr && qErr.message) || 'qwen_invalid_output');
      stages.push({
        stage: codeStageName,
        engine: 'qwen',
        ok: false,
        status: 'invalid_output',
        durationMs: nowFn() - t2,
        timeoutMs: stage2TimeoutMs,
        error: qMsg,
        preview: ''
      });
      return { done: true, result: await finalizeAndCommit(false, codeStageName, qMsg) };
    }

    notifyStage(gateStageName, 'running');
    const t3 = nowFn();
    const s3Res = await deps.callGeminiJson({
      prompt: buildStage3GateReviewPrompt(crText, rawRequirement, prepass, codeArtifact),
      maxTokens: geminiReviewMaxTokens,
      temperature: 0.1,
      timeoutMs: stage3TimeoutMs,
      correlationId: correlationId
    });
    if (!s3Res.ok) {
      stages.push({
        stage: gateStageName,
        engine: 'gemini',
        ok: false,
        status: s3Res.status || 'error',
        durationMs: nowFn() - t3,
        timeoutMs: stage3TimeoutMs,
        error: s3Res.error || 'gemini_gate_failed',
        preview: ''
      });
      return { done: true, result: await finalizeAndCommit(false, gateStageName, s3Res.error || 'gemini_gate_failed') };
    }
    if (s3Res.finishReason === 'MAX_TOKENS') {
      const gTruncErr = 'gemini_gate_truncated_max_tokens_' + geminiReviewMaxTokens;
      stages.push({
        stage: gateStageName,
        engine: 'gemini',
        ok: false,
        status: 'truncated',
        durationMs: nowFn() - t3,
        timeoutMs: stage3TimeoutMs,
        error: gTruncErr,
        preview: ''
      });
      return { done: true, result: await finalizeAndCommit(false, gateStageName, gTruncErr) };
    }

    try {
      const gObj = parseStrictJsonObject(s3Res.text);
      const rawVerdict = String(gObj.verdict || '').trim().toUpperCase();
      const metCriteria = cleanStringList(gObj.metCriteria, 16, 500);
      const unmetCriteria = cleanStringList(gObj.unmetCriteria, 16, 500);
      const defects = cleanStringList(gObj.defects, 16, 600);
      const remediationGuidance = cleanStringList(gObj.remediationGuidance, 16, 600);
      const summary = String(gObj.summary || '').trim().slice(0, 1200);

      const passed = rawVerdict === 'PASS' && unmetCriteria.length === 0 && defects.length === 0;
      const downgraded = rawVerdict === 'PASS' && !passed;

      gateReview = {
        verdict: passed ? 'PASS' : 'FAIL',
        downgradedFromPass: downgraded,
        summary: summary || (passed ? 'All acceptance criteria satisfied.' : 'Candidate implementation failed gate review.'),
        metCriteria: metCriteria,
        unmetCriteria: unmetCriteria,
        defects: defects,
        remediationGuidance: remediationGuidance
      };

      if (!passed) {
        const failReason = downgraded
          ? 'gate_downgraded_pass_with_unmet_criteria_or_defects'
          : ('gate_rejected: ' + (defects[0] || unmetCriteria[0] || gateReview.summary));
        stages.push({
          stage: gateStageName,
          engine: 'gemini',
          ok: false,
          status: 'rejected',
          durationMs: nowFn() - t3,
          timeoutMs: stage3TimeoutMs,
          error: failReason,
          preview: gateReview.summary.slice(0, 360)
        });
        return { done: false, gateStageName: gateStageName, failReason: failReason };
      }

      stages.push({
        stage: gateStageName,
        engine: 'gemini',
        ok: true,
        status: 'ok',
        durationMs: nowFn() - t3,
        timeoutMs: stage3TimeoutMs,
        error: '',
        preview: gateReview.summary.slice(0, 360)
      });

      return { done: true, result: await finalizeAndCommit(true, null, null) };
    } catch (gParseErr) {
      const gMsg = 'gemini_gate_schema_invalid: ' + String((gParseErr && gParseErr.message) || 'parse_error');
      stages.push({
        stage: gateStageName,
        engine: 'gemini',
        ok: false,
        status: 'schema_error',
        durationMs: nowFn() - t3,
        timeoutMs: stage3TimeoutMs,
        error: gMsg,
        preview: ''
      });
      return { done: true, result: await finalizeAndCommit(false, gateStageName, gMsg) };
    }
  }

  const firstAttempt = await runCodingAndGateAttempt('', null);
  if (firstAttempt.done) {
    return firstAttempt.result;
  }

  if (!allowRepair) {
    return await finalizeAndCommit(false, firstAttempt.gateStageName, firstAttempt.failReason);
  }

  repairUsed = true;
  const repairAttempt = await runCodingAndGateAttempt('repair1', {
    summary: gateReview.summary,
    unmetCriteria: gateReview.unmetCriteria,
    defects: gateReview.defects,
    remediationGuidance: gateReview.remediationGuidance,
    priorCode: codeArtifact
  });
  if (repairAttempt.done) {
    return repairAttempt.result;
  }
  return await finalizeAndCommit(false, repairAttempt.gateStageName, repairAttempt.failReason);
}

module.exports = {
  normalizeCrText: normalizeCrText,
  parseStrictJsonObject: parseStrictJsonObject,
  extractCleanCodeArtifact: extractCleanCodeArtifact,
  executeCrWorkflow: executeCrWorkflow
};
