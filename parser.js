/**
 * parser.js — Safe JSON response parser
 * Handles Claude response parsing with robust error handling.
 */

'use strict';

/**
 * Tries to parse raw text from Claude into a structured grading result.
 *
 * @param {string} rawText - Raw text from Claude
 * @returns {Object}       - Parsed grading result
 * @throws {string}        - "JSON_PARSE_FAILED" if parsing is not possible
 */
function parseGradeResponse(rawText) {
  if (!rawText || typeof rawText !== 'string') {
    throw 'JSON_PARSE_FAILED';
  }

  let text = rawText.trim();

  // Strip markdown code fences if Claude accidentally adds them
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');

  // Try direct JSON parse first
  try {
    const parsed = JSON.parse(text);
    return validateAndNormalize(parsed);
  } catch (_) {
    // try to extract JSON object from within the text
  }

  // Try to find a JSON object anywhere in the text
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      return validateAndNormalize(parsed);
    } catch (_) {
      // still failed
    }
  }

  console.error('[PARSER] Could not parse Claude response:\n', rawText.slice(0, 500));
  throw 'JSON_PARSE_FAILED';
}

/**
 * Validates and normalizes the parsed object to ensure required fields exist.
 *
 * @param {Object} obj - Parsed JSON object
 * @returns {Object}   - Normalized grading result
 */
function validateAndNormalize(obj) {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    throw 'JSON_PARSE_FAILED';
  }

  // Normalize questions array
  const questions = Array.isArray(obj.questions) ? obj.questions.map((q, i) => ({
    q: q.q ?? (i + 1),
    score: typeof q.score === 'number' ? q.score : 0,
    max_score: typeof q.max_score === 'number' ? q.max_score : 10,
    topic: q.topic || `Question ${q.q ?? (i + 1)}`,
    feedback: q.feedback || ''
  })) : [];

  // Derive totals if missing
  const total_score = typeof obj.total_score === 'number'
    ? obj.total_score
    : questions.reduce((s, q) => s + q.score, 0);

  const max_score = typeof obj.max_score === 'number'
    ? obj.max_score
    : questions.reduce((s, q) => s + q.max_score, 0);

  // Derive grade if missing
  let grade = obj.grade || '';
  if (!grade && max_score > 0) {
    const pct = total_score / max_score;
    if (pct >= 0.90) grade = 'A+';
    else if (pct >= 0.80) grade = 'A';
    else if (pct >= 0.70) grade = 'B';
    else if (pct >= 0.60) grade = 'C';
    else if (pct >= 0.50) grade = 'D';
    else grade = 'F';
  }

  return {
    roll: obj.roll || '',
    total_score,
    max_score,
    grade,
    feedback: obj.feedback || '',
    questions
  };
}

module.exports = { parseGradeResponse };
