/**
 * grader.js — Claude AI grading module
 * Sends rubric + answers to Claude claude-sonnet-4-20250514 and returns structured JSON.
 */

'use strict';

const Anthropic = require('@anthropic-ai/sdk');

/**
 * Grades student answers against a rubric using Claude.
 *
 * @param {Object} rubric   - Parsed rubric object
 * @param {string} answers  - Student's answers as text
 * @param {string} apiKey   - Anthropic API key
 * @returns {Promise<string>} - Raw JSON string from Claude
 */
async function gradeWithClaude(rubric, answers, apiKey) {
  const anthropic = new Anthropic.default({ apiKey });

  const systemPrompt = `You are an exam grading assistant. Grade strictly using the rubric. Return ONLY valid JSON. Do not include explanations outside JSON.

The JSON must follow this exact schema:
{
  "roll": "",
  "total_score": 0,
  "max_score": 0,
  "grade": "",
  "feedback": "",
  "questions": [
    { "q": 1, "score": 0, "max_score": 0, "topic": "", "feedback": "" }
  ]
}

Grading rules:
- Evaluate each question in the rubric and award score out of max_score.
- "grade" must be one of: A+, A, B, C, D, F (based on percentage).
- "feedback" is overall feedback (1-3 sentences).
- Per-question "feedback" is concise (1-2 sentences).
- "total_score" is the sum of all question scores.
- "max_score" is the sum of all question max_scores from the rubric.
- If a question answer is missing or blank, award 0 and note it.
- Do NOT include any text outside the JSON object.`;

  const userMessage = `Rubric: ${JSON.stringify(rubric, null, 2)}\n\nStudent Answers:\n${answers}`;

  const response = await anthropic.messages.create({
    model: 'claude-sonnet-4-20250514',
    max_tokens: 2048,
    system: systemPrompt,
    messages: [
      {
        role: 'user',
        content: userMessage
      }
    ]
  });

  // Extract the text content from Claude's response
  const content = response.content;
  if (!content || content.length === 0) {
    throw new Error('Claude returned empty response');
  }

  const textBlock = content.find(block => block.type === 'text');
  if (!textBlock || !textBlock.text) {
    throw new Error('No text block in Claude response');
  }

  return textBlock.text.trim();
}

module.exports = { gradeWithClaude };
