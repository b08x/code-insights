// LLM response parsing utilities.
// Extracted from prompts.ts — handles JSON extraction, repair, and validation.

import { jsonrepair } from 'jsonrepair';
import { writeFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import type {
  AnalysisResponse,
  ParseError,
  ParseResult,
  PromptQualityResponse,
  PromptQualityDimensionScores,
  SemanticStep,
  FcaDriver,
  FcaTarget,
  FcaState,
} from './prompt-types.js';

function buildResponsePreview(text: string, head = 500, tail = 500): string {
  if (text.length <= head + tail + 20) return text;
  return `${text.slice(0, head)}\n...[${text.length - head - tail} chars omitted]...\n${text.slice(-tail)}`;
}

export function extractJsonPayload(response: string): string | null {
  // 1. Tagged content (preferred)
  const tagged = response.match(/<json>\s*([\s\S]*?)\s*<\/json>/i);
  if (tagged?.[1]) return tagged[1].trim();

  const trimmed = response.trimStart();

  // 2. Markdown code blocks when the response is wrapped in a fence (not raw JSON).
  // Skip when the response already starts with '{' so embedded ``` snippets inside
  // JSON string values (e.g. better_prompt examples) never hijack extraction.
  if (!trimmed.startsWith('{')) {
    const codeBlock = response.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    if (codeBlock?.[1] && codeBlock[1].trimStart().startsWith('{')) {
      return codeBlock[1].trim();
    }
  }

  // 3. Look for the largest balanced { ... } block.
  let bestBlock: string | null = null;
  let firstBrace = response.indexOf('{');

  while (firstBrace !== -1) {
    let depth = 0;
    let inQuote = false;
    let escaped = false;

    for (let i = firstBrace; i < response.length; i++) {
      const char = response[i];
      if (escaped) { escaped = false; continue; }
      if (char === '\\') { escaped = true; continue; }
      if (char === '"') { inQuote = !inQuote; continue; }

      if (!inQuote) {
        if (char === '{') {
          depth++;
        } else if (char === '}') {
          depth--;
          if (depth === 0) {
            const block = response.slice(firstBrace, i + 1);
            if (!bestBlock || block.length > bestBlock.length) {
              bestBlock = block;
            }
            break;
          }
        }
      }
    }
    firstBrace = response.indexOf('{', firstBrace + 1);
  }

  if (bestBlock) return bestBlock;

  // 4. Truncated fallback: find the first { and return everything from there.
  const startIdx = response.indexOf('{');
  if (startIdx !== -1) {
    return response.slice(startIdx);
  }

  return null;
}

/**
 * Pre-process JSON string from LLM before parsing.
 * Handles common LLM errors:
 * 1. Unescaped double quotes inside string values (especially in code blocks).
 * 2. Literal newlines in strings (invalid in JSON).
 * 3. Escaped backslashes misidentifying following characters.
 */
export function preProcessJson(json: string): string {
  let result = '';
  let inString = false;
  let escaped = false;
  let lastSignificantChar = '';

  // Helper to check if a quote at a given position is likely an end-delimiter
  // based on what follows it in the JSON structure.
  const isLikelyEndQuote = (pos: number): boolean => {
    let nextIdx = -1;
    let nextChar = '';
    for (let j = pos + 1; j < json.length; j++) {
      if (!/\s/.test(json[j])) {
        nextIdx = j;
        nextChar = json[j];
        break;
      }
    }

    if (nextIdx === -1) return true; // End of input

    if (nextChar === ':') {
      // If followed by a colon, this is an end quote ONLY if we are defining a key.
      // We are defining a key if the last significant char was { or ,
      return ['{', ','].includes(lastSignificantChar);
    }

    if (nextChar === '}') {
      // If we see a }, it's only an end quote if we were finishing an object value.
      if (lastSignificantChar !== ':') return false;

      // Verify by checking what follows the }.
      let afterBraceIdx = -1;
      let afterBraceChar = '';
      for (let m = nextIdx + 1; m < json.length; m++) {
        if (!/\s/.test(json[m])) {
          afterBraceIdx = m;
          afterBraceChar = json[m];
          break;
        }
      }
      // Valid structural chars after a closing object brace: , } ] or end of input
      return afterBraceIdx === -1 || [',', '}', ']'].includes(afterBraceChar);
    }

    if (nextChar === ']') {
      // If we see a ], it's only an end quote if we were in an array.
      if (!['[', ','].includes(lastSignificantChar)) return false;

      // Verify by checking what follows the ].
      let afterBracketIdx = -1;
      let afterBracketChar = '';
      for (let m = nextIdx + 1; m < json.length; m++) {
        if (!/\s/.test(json[m])) {
          afterBracketIdx = m;
          afterBracketChar = json[m];
          break;
        }
      }
      return afterBracketIdx === -1 || [',', '}', ']'].includes(afterBracketChar);
    }

    if (nextChar === ',') {
      // If followed by a comma, it's only an end quote if the NEXT non-whitespace
      // thing after the comma looks like the start of a new key or structural element.
      let afterCommaIdx = -1;
      let afterCommaChar = '';
      for (let m = nextIdx + 1; m < json.length; m++) {
        if (!/\s/.test(json[m])) {
          afterCommaIdx = m;
          afterCommaChar = json[m];
          break;
        }
      }

      if (afterCommaIdx === -1) return true; // Trailing comma

      if (lastSignificantChar === ':') {
        // We are currently in a property value. A comma here MUST be followed by a new key.
        if (afterCommaChar === '"') {
          // Find the end of this next string and see if a colon follows it.
          let k = afterCommaIdx + 1;
          let subEscaped = false;
          while (k < json.length) {
            const c = json[k];
            if (subEscaped) {
              subEscaped = false;
            } else if (c === '\\') {
              subEscaped = true;
            } else if (c === '"') {
              break;
            }
            k++;
          }
          if (k >= json.length) return true; // Truncated but likely a key
          // Check for colon after the string
          let afterKeyIdx = -1;
          for (let n = k + 1; n < json.length; n++) {
            if (!/\s/.test(json[n])) {
              afterKeyIdx = n;
              break;
            }
          }
          // If it's a key, it MUST be followed by a colon.
          return afterKeyIdx !== -1 && json[afterKeyIdx] === ':';
        }
        // Other valid starts after a property value: } or ] (though usually preceded by comma is invalid JSON, we allow it)
        return ['}', ']'].includes(afterCommaChar);
      }

      // We are in an array. Comma is always a valid delimiter between elements.
      if (['[', ','].includes(lastSignificantChar)) return true;

      return false;
    }

    return false;
  };

  for (let i = 0; i < json.length; i++) {
    const char = json[i];

    if (escaped) {
      if ((char === '\n' || char === '\r') && inString) {
        result += '\\n';
      } else {
        result += char;
      }
      escaped = false;
      continue;
    }

    if (char === '\\') {
      result += char;
      escaped = true;
      continue;
    }

    // Handle literal newlines in strings
    if ((char === '\n' || char === '\r') && inString) {
      result += '\\n';
      if (char === '\r' && json[i + 1] === '\n') {
        i++;
      }
      continue;
    }

    if (char === '"') {
      if (inString) {
        if (isLikelyEndQuote(i)) {
          inString = false;
          result += char;
          lastSignificantChar = '"';
        } else {
          // Nested quote! Escape it.
          result += '\\"';
        }
      } else {
        inString = true;
        result += char;
      }
    } else {
      result += char;
      if (!inString && !/\s/.test(char)) {
        lastSignificantChar = char;
      }
    }
  }

  return result;
}

/**
 * Log context around an error position and save full failed payload to a debug folder.
 */
function logParseErrorWithContext(json: string, err: unknown, contextName: string, rawResponse: string): void {
  const msg = err instanceof Error ? err.message : String(err);
  const position = (err as any)?.position;

  // Save to debug folder
  try {
    const debugDir = join(homedir(), '.code-insights', 'debug');
    mkdirSync(debugDir, { recursive: true });
    const filename = `failed-${contextName}-${Date.now()}.json.txt`;
    const fullPath = join(debugDir, filename);
    writeFileSync(fullPath, `--- ERROR ---\n${msg}\n\n--- PRE-PROCESSED JSON ---\n${json}\n\n--- RAW RESPONSE ---\n${rawResponse}`);
    console.error(`[debug] Full failed payload saved to ${fullPath}`);
  } catch (saveErr) {
    console.warn('[debug] Failed to save debug payload:', saveErr);
  }

  if (typeof position === 'number') {
    const start = Math.max(0, position - 50);
    const end = Math.min(json.length, position + 50);
    const context = json.slice(start, end);
    const pointer = ' '.repeat(Math.min(position, 50)) + '^';
    console.error(`Failed to parse ${contextName} response (after jsonrepair): ${msg}`);
    console.error(`Context around position ${position}:`);
    console.error(context);
    console.error(pointer);
  } else {
    console.error(`Failed to parse ${contextName} response (after jsonrepair):`, err);
  }
}

/**
 * Parse the LLM response into structured insights.
 */
export function parseAnalysisResponse(response: string): ParseResult<AnalysisResponse> {
  const response_length = response.length;
  const preview = buildResponsePreview(response);

  const jsonPayload = extractJsonPayload(response);
  if (!jsonPayload) {
    console.error('No JSON found in analysis response');
    return {
      success: false,
      error: { error_type: 'no_json_found', error_message: 'No JSON found in analysis response', response_length, response_preview: preview },
    };
  }

  const preProcessed = preProcessJson(jsonPayload);

  let parsed: AnalysisResponse;
  try {
    parsed = JSON.parse(preProcessed) as AnalysisResponse;
  } catch {
    // Attempt repair — handles trailing commas, unclosed braces, truncated output
    try {
      const repaired = jsonrepair(preProcessed);
      parsed = JSON.parse(repaired) as AnalysisResponse;
    } catch (err) {
      logParseErrorWithContext(preProcessed, err, 'analysis', response);
      const msg = err instanceof Error ? err.message : String(err);

      return {
        success: false,
        error: { error_type: 'json_parse_error', error_message: msg, response_length, response_preview: preview },
      };
    }
  }

  if (parsed.summary && !parsed.summary.title && parsed.summary.outcome === 'abandoned') {
    parsed.summary.title = 'Session abandoned (no interaction)';
  }

  if (!parsed.summary || typeof parsed.summary.title !== 'string') {
    console.error('Invalid analysis response structure');
    logParseErrorWithContext(preProcessed, new Error('Missing or invalid summary field'), 'analysis-structure', response);
    return {
      success: false,
      error: { error_type: 'invalid_structure', error_message: 'Missing or invalid summary field', response_length, response_preview: preview },
    };
  }

  // Guard against LLM returning non-array values (e.g. "decisions": "none").
  // || [] alone won't catch truthy non-arrays — Array.isArray is required.
  parsed.decisions = Array.isArray(parsed.decisions) ? parsed.decisions : [];
  parsed.learnings = Array.isArray(parsed.learnings) ? parsed.learnings : [];

  // Normalize decisions: ensure decided_by attribution, trim intent and branch_point
  const VALID_DECIDED_BY = new Set(['user', 'agent', 'collaborative']);
  for (const decision of parsed.decisions) {
    if (typeof decision === 'object' && decision !== null) {
      const rawDecidedBy = typeof decision.decided_by === 'string' ? decision.decided_by.toLowerCase().trim() : '';
      if (rawDecidedBy && VALID_DECIDED_BY.has(rawDecidedBy)) {
        decision.decided_by = rawDecidedBy as 'user' | 'agent' | 'collaborative';
      } else {
        decision.decided_by = 'collaborative';
      }
      if (typeof decision.intent === 'string' && decision.intent.trim()) {
        decision.intent = decision.intent.trim();
      } else {
        delete decision.intent;
      }
      if (typeof decision.branch_point === 'string' && decision.branch_point.trim()) {
        decision.branch_point = decision.branch_point.trim();
      } else {
        delete decision.branch_point;
      }
    }
  }

  // Parse and validate step_matrix
  if (Array.isArray(parsed.step_matrix)) {
    const canonicalSteps: SemanticStep[] = [];
    for (let i = 0; i < parsed.step_matrix.length; i++) {
      const s = parsed.step_matrix[i];
      if (!s || typeof s !== 'object') continue;

      const stepName = typeof s.step === 'string' && s.step.trim() ? s.step.trim() : `Step ${i + 1}`;
      const turnRef = typeof s.turn_ref === 'string' && s.turn_ref.trim() ? s.turn_ref.trim() : `Turn#${i + 1}`;

      // Canonicalize driver: 'LLM_Decide' | 'User_Decide' | 'Collab_Decide'
      let driver: FcaDriver = 'Collab_Decide';
      const dStr = String(s.driver || '').trim().toLowerCase();
      if (dStr.includes('llm') || dStr.includes('agent') || dStr.includes('ai')) {
        driver = 'LLM_Decide';
      } else if (dStr.includes('user') || dStr.includes('human')) {
        driver = 'User_Decide';
      } else if (dStr.includes('collab')) {
        driver = 'Collab_Decide';
      }

      // Canonicalize target: 'Target_Config' | 'Target_SrcCode' | 'Target_Test' | 'Target_Docs'
      const canonicalizeTarget = (raw: unknown): FcaTarget => {
        const tStr = String(raw || '').trim().toLowerCase();
        if (tStr.includes('config') || tStr.includes('env') || tStr.includes('setting') || tStr.includes('infra')) {
          return 'Target_Config';
        } else if (tStr.includes('test') || tStr.includes('spec') || tStr.includes('verify')) {
          return 'Target_Test';
        } else if (tStr.includes('doc') || tStr.includes('readme') || tStr.includes('wiki') || tStr.includes('text')) {
          return 'Target_Docs';
        }
        return 'Target_SrcCode';
      };

      let targets: FcaTarget[] | undefined;
      if (Array.isArray(s.targets)) {
        const parsedTargets = s.targets.map(canonicalizeTarget);
        targets = Array.from(new Set(parsedTargets));
        if (targets.length === 0) targets = undefined;
      }

      const target: FcaTarget = s.target
        ? canonicalizeTarget(s.target)
        : (targets && targets.length > 0 ? targets[0] : 'Target_SrcCode');

      // Canonicalize state: 'State_Success' | 'State_Error' | 'State_Blocked'
      let state: FcaState = 'State_Success';
      const stStr = String(s.state || '').trim().toLowerCase();
      if (stStr.includes('err') || stStr.includes('fail')) {
        state = 'State_Error';
      } else if (stStr.includes('block') || stStr.includes('stuck') || stStr.includes('wait')) {
        state = 'State_Blocked';
      } else if (stStr.includes('succ') || stStr.includes('ok') || stStr.includes('pass')) {
        state = 'State_Success';
      }

      const stepEntry: SemanticStep = {
        step: stepName,
        turn_ref: turnRef,
        driver,
        target,
        state,
      };
      if (targets && targets.length > 0) stepEntry.targets = targets;
      if (s.has_course_correction !== undefined) stepEntry.has_course_correction = Boolean(s.has_course_correction);
      if (s.ran_tests !== undefined) stepEntry.ran_tests = Boolean(s.ran_tests);
      if (s.used_tools !== undefined) stepEntry.used_tools = Boolean(s.used_tools);

      canonicalSteps.push(stepEntry);
    }
    parsed.step_matrix = canonicalSteps;
  } else {
    parsed.step_matrix = undefined;
  }

  // Normalize facet arrays before monitors access .some() — a non-array truthy value
  // (e.g. LLM returns "friction_points": "none") would throw a TypeError on .some().
  if (parsed.facets) {
    // Required field for DB: outcome_satisfaction (TEXT NOT NULL)
    if (!parsed.facets.outcome_satisfaction) {
      console.warn('[analysis-parser] Missing outcome_satisfaction in facets, defaulting to "medium"');
      parsed.facets.outcome_satisfaction = 'medium';
    }

    parsed.facets.friction_points = Array.isArray(parsed.facets.friction_points)
      ? parsed.facets.friction_points.flatMap((fp: unknown) => {
          if (typeof fp === 'object' && fp !== null && !Array.isArray(fp)) return [fp as NonNullable<AnalysisResponse['facets']>['friction_points'][number]];
          if (typeof fp === 'string' && fp.trim().length > 0) {
            return [{ category: 'uncategorized', severity: 'medium', description: fp.trim(), resolution: '' }];
          }
          return [];
        })
      : [];
    parsed.facets.effective_patterns = Array.isArray(parsed.facets.effective_patterns)
      ? parsed.facets.effective_patterns.flatMap((ep: unknown) => {
          if (typeof ep === 'object' && ep !== null && !Array.isArray(ep)) return [ep as NonNullable<AnalysisResponse['facets']>['effective_patterns'][number]];
          if (typeof ep === 'string' && ep.trim().length > 0) {
            return [{ category: 'uncategorized', description: ep.trim(), confidence: 50 }];
          }
          return [];
        })
      : [];
    
    // Ensure numeric fields have defaults to avoid NULLs in DB
    parsed.facets.iteration_count = typeof parsed.facets.iteration_count === 'number' 
      ? parsed.facets.iteration_count 
      : 0;
    
    parsed.facets.had_course_correction = !!parsed.facets.had_course_correction;
  }

  // Observability: two-tier tooling-limitation monitor.
  // Tier 1: _reasoning contains misclassification signals NOT in a negation context → likely wrong category.
  // Tier 2: no conflicting signals (or signal was negated) → generic reminder to verify.
  // Re-evaluate after ~30 sessions with improved FRICTION_CLASSIFICATION_GUIDANCE.
  if (parsed.facets?.friction_points?.some(fp => fp.category === 'tooling-limitation')) {
    // Expanded regex covers both literal terms and GPT-4o paraphrasing patterns
    const MISCLASS_SIGNALS = /rate.?limit|throttl|quota.?exceed|crash|fail.{0,10}unexpect|lost.?state|context.{0,10}(?:drop|lost|unavail)|wrong.?tool|different.?(?:approach|method)|(?:didn.t|did not|unaware).{0,10}(?:know|capabil)|(?:older|previous).?version|used to (?:work|be)|behavio.?r.?change/i;
    const NEGATION_CONTEXT = /\bnot\b|\bnor\b|\bisn.t\b|\bwasn.t\b|\brule[d]? out\b|\brejected?\b|\beliminated?\b|\breclassif/i;
    const toolingFps = parsed.facets.friction_points.filter(fp => fp.category === 'tooling-limitation');
    for (const fp of toolingFps) {
      if (!fp._reasoning) {
        console.warn('[friction-monitor] LLM classified friction as "tooling-limitation" without _reasoning — cannot verify');
        continue;
      }
      const matchResult = fp._reasoning.match(MISCLASS_SIGNALS);
      if (matchResult) {
        // Check if the signal appears in a negation context (model correctly eliminating the alternative)
        const matchIdx = fp._reasoning.search(MISCLASS_SIGNALS);
        const preceding = fp._reasoning.slice(Math.max(0, matchIdx - 40), matchIdx);
        if (!NEGATION_CONTEXT.test(preceding)) {
          console.warn(`[friction-monitor] Likely misclassification: "tooling-limitation" with reasoning mentioning "${matchResult[0]}" — review category`);
        }
        // If negated, the model correctly considered and rejected the alternative — no warning
      } else {
        console.warn('[friction-monitor] LLM classified friction as "tooling-limitation" — verify genuine tool limitation');
      }
    }
  }

  // Observability: warn when LLM returns effective_pattern without category or driver field,
  // or with an unrecognized driver value.
  // Catches models that ignore the classification instructions (especially smaller Ollama models).
  // Remove after confirming classification quality over ~20 new sessions.
  if (parsed.facets?.effective_patterns?.some(ep => !ep.category)) {
    console.warn('[pattern-monitor] LLM returned effective_pattern without category field');
  }
  if (parsed.facets?.effective_patterns?.some(ep => !ep.driver)) {
    console.warn('[pattern-monitor] LLM returned effective_pattern without driver field — driver classification may be incomplete');
  }
  const VALID_DRIVERS = new Set(['user-driven', 'ai-driven', 'collaborative']);
  if (parsed.facets?.effective_patterns?.some(ep => ep.driver && !VALID_DRIVERS.has(ep.driver))) {
    console.warn('[pattern-monitor] LLM returned unexpected driver value — check classification quality');
  }

  // Validation: check for missing _reasoning CoT scratchpad fields.
  // These fields ensure the model walks through the attribution/driver decision trees
  // before committing to classification values.
  // (Monitoring period complete — warn calls removed after confirming CoT compliance)
  if (parsed.facets?.friction_points?.some(fp => !fp._reasoning)) {
    // Missing _reasoning: classification may lack decision-tree rigor
  }
  if (parsed.facets?.effective_patterns?.some(ep => !ep._reasoning)) {
    // Missing _reasoning: classification may lack decision-tree rigor
  }

  return { success: true, data: parsed };
}

export function parsePromptQualityResponse(response: string): ParseResult<PromptQualityResponse> {
  const response_length = response.length;
  const preview = buildResponsePreview(response);

  const jsonPayload = extractJsonPayload(response);
  if (!jsonPayload) {
    console.error('No JSON found in prompt quality response');
    return {
      success: false,
      error: { error_type: 'no_json_found', error_message: 'No JSON found in prompt quality response', response_length, response_preview: preview },
    };
  }

  const preProcessed = preProcessJson(jsonPayload);

  let parsed: PromptQualityResponse;
  try {
    parsed = JSON.parse(preProcessed) as PromptQualityResponse;
  } catch {
    try {
      const repaired = jsonrepair(preProcessed);
      parsed = JSON.parse(repaired) as PromptQualityResponse;
    } catch (err) {
      logParseErrorWithContext(preProcessed, err, 'prompt quality', response);
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        error: { error_type: 'json_parse_error', error_message: msg, response_length, response_preview: preview },
      };
    }
  }

  if (typeof parsed.efficiency_score !== 'number') {
    console.error('Invalid prompt quality response: missing efficiency_score');
    logParseErrorWithContext(preProcessed, new Error('Missing or invalid efficiency_score field'), 'prompt-quality-structure', response);
    return {
      success: false,
      error: { error_type: 'invalid_structure', error_message: 'Missing or invalid efficiency_score field', response_length, response_preview: preview },
    };
  }

  // Clamp and default
  parsed.efficiency_score = Math.max(0, Math.min(100, Math.round(parsed.efficiency_score)));
  parsed.message_overhead = parsed.message_overhead ?? 0;
  parsed.assessment = parsed.assessment || '';
  // Guard against LLM returning non-array values (e.g. "findings": "none") —
  // || [] alone won't catch truthy non-arrays, and .some() on line 166 would throw.
  parsed.takeaways = Array.isArray(parsed.takeaways) ? parsed.takeaways : [];
  parsed.findings = Array.isArray(parsed.findings) ? parsed.findings : [];
  parsed.dimension_scores = parsed.dimension_scores || {
    context_provision: 50,
    request_specificity: 50,
    scope_management: 50,
    information_timing: 50,
    correction_quality: 50,
  };

  // Clamp dimension scores
  for (const key of Object.keys(parsed.dimension_scores) as Array<keyof PromptQualityDimensionScores>) {
    parsed.dimension_scores[key] = Math.max(0, Math.min(100, Math.round(parsed.dimension_scores[key] ?? 50)));
  }

  // Validation: check for missing category or unexpected type values in findings.
  // (Monitoring period complete — warn calls removed after confirming classification quality)
  if (parsed.findings.some(f => !f.category)) {
    // Finding missing category field
  }

  if (parsed.findings.some(f => f.type && f.type !== 'deficit' && f.type !== 'strength')) {
    // Finding has unexpected type value — expected deficit or strength
  }

  return { success: true, data: parsed };
}
