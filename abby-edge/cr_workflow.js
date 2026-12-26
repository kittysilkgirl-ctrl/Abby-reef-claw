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

function stripAndValidateQwenCode(rawOutput) {
  const raw = String(rawOutput || '');
  const openIdx = raw.toLowerCase().indexOf('<think>');
  const closeIdx = raw.toLowerCase().indexOf('</think>');
  if (openIdx !== -1 && closeIdx === -1) {
    throw new Error('qwen_truncated_inside_think_block');
  }
  const stripped = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (!stripped) {
    throw new Error('qwen_code_empty');
  }
  return stripped;
}

function buildStage1PrepassPrompt(crText, rawRequirement) {
  return [
    'You are Stage 1 (Functional Reviewer & Requirement Augmenter) in the Abby Reef gated software engineering pipeline.',
    'Review the Change Request (CR) and Raw Requirement below.',
    'Rules:',
    '1. Do not use Markdown tables, grids, or ASCII boxes anywhere.',
    '2. Identify missing functional edge cases, boundary validations, error states, and architectural invariants implied by the CR and requirement without inventing unrelated scope bloat.',
    '3. If the CR and Raw Requirement are fundamentally contradictory or impossible to implement without guessing critical missing facts, set prepassDecision to "BLOCKED" and populate blockingIssues.',
    '4. Otherwise set prepassDecision to "READY", write concise functionalReviewNotes, produce a clear, complete augmentedRequirement ready for an implementation engineer, and list 2 to 8 concrete, verifiable acceptanceCriteria (each prefixed AC-1, AC-2, etc.).',
    '5. Respond ONLY with a valid JSON object matching this exact schema:',
    '{',
    '  "prepassDecision": "READY" | "BLOCKED",',
    '  "functionalReviewNotes": ["string"],',
    '  "augmentedRequirement": "string",',
    '  "acceptanceCriteria": ["AC-1: ..."],',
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

function buildStage2QwenCodingPrompt(crText, augmentedRequirement, acceptanceCriteria) {
  return [
    'You are Stage 2 (Implementation Engineer) in the Abby Reef gated software engineering pipeline.',
    'Implement the requested change cleanly and completely so it satisfies the Change Request, the Augmented Requirement, and every Acceptance Criterion below.',
    'Rules:',
    '1. Write production-grade, clean, modular code with explicit error handling. Do not leave placeholder TODO stubs or fake sample fallbacks.',
    '2. Do not use Markdown tables or grids in any comments or notes.',
    '3. Keep any reasoning brief so your token budget goes into complete, runnable code.',
    '4. Return the complete implementation artifact(s) clearly labeled by file/section.',
    '',
    '=== CHANGE REQUEST (CR) ===',
    crText,
    '',
    '=== AUGMENTED REQUIREMENT ===',
    augmentedRequirement,
    '',
    '=== MANDATORY ACCEPTANCE CRITERIA ===',
    acceptanceCriteria.map(function (ac, idx) { return (idx + 1) + '. ' + ac; }).join('\n')
  ].join('\n');
}

function buildStage3GateReviewPrompt(crText, rawRequirement, augmentedRequirement, acceptanceCriteria, codeArtifact) {
  return [
    'You are Stage 3 (Adversarial Gate Auditor) in the Abby Reef software engineering pipeline.',
    'Audit the Candidate Implementation produced by Qwen against the Change Request, Raw Requirement, Augmented Requirement, and Mandatory Acceptance Criteria.',
    'Rules:',
    '1. Be candid, concrete, and strict. Do not rubber-stamp incomplete, buggy, insecure, or truncated code.',
    '2. Do not use Markdown tables or grids.',
    '3. Check every Acceptance Criterion one by one. If ANY criterion is unmet, partially stubbed, or broken, or if any concrete defect exists, set verdict to "FAIL".',
    '4. Set verdict to "PASS" ONLY when all acceptance criteria are genuinely satisfied and defects is empty.',
    '5. Respond ONLY with a valid JSON object matching this exact schema:',
    '{',
    '  "verdict": "PASS" | "FAIL",',
    '  "summary": "string",',
    '  "metCriteria": ["AC-1: ..."],',
    '  "unmetCriteria": ["AC-2: ..."],',
    '  "defects": ["exact defect description"],',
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
    augmentedRequirement,
    '',
    '=== MANDATORY ACCEPTANCE CRITERIA ===',
    acceptanceCriteria.join('\n'),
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
 * Executes the deterministic 3-stage CR workflow:
 *   Stage 1 (Gemini Pre-Pass) -> Stage 2 (Qwen Coding) -> Stage 3 (Gemini Gate)
 */
async function executeCrWorkflow(input, deps) {
  const nowFn = deps.nowFn || Date.now;
  const startedAt = nowFn();
  const correlationId = input.correlationId;
  const crText = input.crText;
  const rawRequirement = input.rawRequirement;
  const codingMaxTokens = input.codingMaxTokens;
  const stage1TimeoutMs = deps.stage1TimeoutMs || 35000;
  const stage2TimeoutMs = deps.stage2TimeoutMs || 90000;
  const stage3TimeoutMs = deps.stage3TimeoutMs || 40000;

  const stages = [];
  let prepass = null;
  let codeArtifact = '';
  let gateReview = null;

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
    const workflowStatus = ok ? 'PASSED' : 'STEP_FAILED';
    const augmentedFailureReport = ok ? '' : buildFailureDossier({
      failedStage: failedStage,
      failureReason: failureReason,
      prepass: prepass,
      gateReview: gateReview,
      codeArtifact: codeArtifact
    });
    const stitchedSummary = ok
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
          input.mediaPointers || [],
          input.subjects
        );
      } catch (re) {
        reef = { committed: false, error: String((re && re.message) || 'reef_commit_failed') };
      }
    }

    notifyStage('completed', workflowStatus, {
      failedStage: failedStage || null,
      reefCommitted: Boolean(reef && reef.committed)
    });

    return {
      ok: ok,
      workflowStatus: workflowStatus,
      failedStage: failedStage || null,
      failureReason: failureReason || null,
      correlationId: correlationId,
      totalDurationMs: nowFn() - startedAt,
      codingMaxTokens: codingMaxTokens,
      cr: crText,
      rawRequirement: rawRequirement,
      prepass: prepass,
      augmentedRequirement: prepass ? prepass.augmentedRequirement : '',
      acceptanceCriteria: prepass ? prepass.acceptanceCriteria : [],
      codeArtifact: codeArtifact,
      gateReview: gateReview,
      reply: ok ? codeArtifact : augmentedFailureReport,
      augmentedFailureReport: ok ? null : augmentedFailureReport,
      stages: stages,
      reef: reef
    };
  }

  // --- STAGE 1: Gemini Functional Review & Requirement Augmentation ---
  notifyStage('gemini_prepass', 'running');
  const t1 = nowFn();
  const s1Res = await deps.callGeminiJson({
    prompt: buildStage1PrepassPrompt(crText, rawRequirement),
    maxTokens: 2048,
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

  try {
    const pObj = parseStrictJsonObject(s1Res.text);
    const decision = String(pObj.prepassDecision || '').trim().toUpperCase();
    prepass = {
      prepassDecision: decision === 'READY' ? 'READY' : 'BLOCKED',
      functionalReviewNotes: cleanStringList(pObj.functionalReviewNotes, 12, 500),
      augmentedRequirement: String(pObj.augmentedRequirement || '').trim(),
      acceptanceCriteria: cleanStringList(pObj.acceptanceCriteria, 12, 500),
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
      preview: prepass.augmentedRequirement.slice(0, 360)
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

  // --- STAGE 2: Qwen Coding Pass (No Gemini coder fallback!) ---
  notifyStage('qwen_coding', 'running');
  const t2 = nowFn();
  const s2Res = await deps.callQwenCoder({
    prompt: buildStage2QwenCodingPrompt(crText, prepass.augmentedRequirement, prepass.acceptanceCriteria),
    maxTokens: codingMaxTokens,
    temperature: 0.2,
    timeoutMs: stage2TimeoutMs,
    correlationId: correlationId
  });
  if (!s2Res.ok) {
    stages.push({
      stage: 'qwen_coding',
      engine: 'qwen',
      ok: false,
      status: s2Res.status || 'error',
      durationMs: nowFn() - t2,
      timeoutMs: stage2TimeoutMs,
      error: s2Res.error || 'qwen_coding_failed',
      preview: ''
    });
    return await finalizeAndCommit(false, 'qwen_coding', s2Res.error || 'qwen_coding_failed');
  }

  try {
    codeArtifact = stripAndValidateQwenCode(s2Res.rawText !== undefined ? s2Res.rawText : s2Res.reply);
    stages.push({
      stage: 'qwen_coding',
      engine: 'qwen',
      ok: true,
      status: 'ok',
      durationMs: nowFn() - t2,
      timeoutMs: stage2TimeoutMs,
      error: '',
      preview: codeArtifact.slice(0, 360)
    });
  } catch (qErr) {
    const qMsg = String((qErr && qErr.message) || 'qwen_invalid_output');
    stages.push({
      stage: 'qwen_coding',
      engine: 'qwen',
      ok: false,
      status: 'invalid_output',
      durationMs: nowFn() - t2,
      timeoutMs: stage2TimeoutMs,
      error: qMsg,
      preview: ''
    });
    return await finalizeAndCommit(false, 'qwen_coding', qMsg);
  }

  // --- STAGE 3: Gemini Adversarial Post-Coding Gate Review ---
  notifyStage('gemini_gate_review', 'running');
  const t3 = nowFn();
  const s3Res = await deps.callGeminiJson({
    prompt: buildStage3GateReviewPrompt(
      crText,
      rawRequirement,
      prepass.augmentedRequirement,
      prepass.acceptanceCriteria,
      codeArtifact
    ),
    maxTokens: 2048,
    temperature: 0.1,
    timeoutMs: stage3TimeoutMs,
    correlationId: correlationId
  });
  if (!s3Res.ok) {
    stages.push({
      stage: 'gemini_gate_review',
      engine: 'gemini',
      ok: false,
      status: s3Res.status || 'error',
      durationMs: nowFn() - t3,
      timeoutMs: stage3TimeoutMs,
      error: s3Res.error || 'gemini_gate_failed',
      preview: ''
    });
    return await finalizeAndCommit(false, 'gemini_gate_review', s3Res.error || 'gemini_gate_failed');
  }

  try {
    const gObj = parseStrictJsonObject(s3Res.text);
    const rawVerdict = String(gObj.verdict || '').trim().toUpperCase();
    const metCriteria = cleanStringList(gObj.metCriteria, 16, 500);
    const unmetCriteria = cleanStringList(gObj.unmetCriteria, 16, 500);
    const defects = cleanStringList(gObj.defects, 16, 600);
    const remediationGuidance = cleanStringList(gObj.remediationGuidance, 16, 600);
    const summary = String(gObj.summary || '').trim().slice(0, 1200);

    // Fail-closed: PASS requires explicit PASS verdict AND zero unmet criteria AND zero defects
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
        stage: 'gemini_gate_review',
        engine: 'gemini',
        ok: false,
        status: 'rejected',
        durationMs: nowFn() - t3,
        timeoutMs: stage3TimeoutMs,
        error: failReason,
        preview: gateReview.summary.slice(0, 360)
      });
      return await finalizeAndCommit(false, 'gemini_gate_review', failReason);
    }

    stages.push({
      stage: 'gemini_gate_review',
      engine: 'gemini',
      ok: true,
      status: 'ok',
      durationMs: nowFn() - t3,
      timeoutMs: stage3TimeoutMs,
      error: '',
      preview: gateReview.summary.slice(0, 360)
    });

    return await finalizeAndCommit(true, null, null);
  } catch (gParseErr) {
    const gMsg = 'gemini_gate_schema_invalid: ' + String((gParseErr && gParseErr.message) || 'parse_error');
    stages.push({
      stage: 'gemini_gate_review',
      engine: 'gemini',
      ok: false,
      status: 'schema_error',
      durationMs: nowFn() - t3,
      timeoutMs: stage3TimeoutMs,
      error: gMsg,
      preview: ''
    });
    return await finalizeAndCommit(false, 'gemini_gate_review', gMsg);
  }
}

module.exports = {
  normalizeCrText: normalizeCrText,
  parseStrictJsonObject: parseStrictJsonObject,
  stripAndValidateQwenCode: stripAndValidateQwenCode,
  executeCrWorkflow: executeCrWorkflow
};
