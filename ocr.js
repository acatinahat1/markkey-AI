/**
 * ocr.js — Claude Vision OCR module
 * Sends uploaded file to the Claude Vision API and extracts text.
 */

'use strict';

const Anthropic = require('@anthropic-ai/sdk');
const fs = require('fs');

/**
 * Performs OCR on a file using Claude Vision API.
 *
 * @param {string}  filePath  - Absolute path to the uploaded file on disk
 * @param {string}  mimeType  - MIME type of the file (e.g. 'image/jpeg', 'image/png')
 * @returns {Promise<string>} - Extracted text from the document
 */
async function extractTextViaOCR(filePath, mimeType) {
  const apiKey = process.env.ANTHROPIC_API_KEY;

  if (!apiKey || apiKey === 'API_KEYS') {
    console.error('[OCR] ANTHROPIC_API_KEY is not set in .env');
    throw new Error('OCR FAILED');
  }

  // Read file from disk and convert to base64
  let base64Data;
  try {
    const fileBuffer = fs.readFileSync(filePath);
    base64Data = fileBuffer.toString('base64');
  } catch (readErr) {
    console.error('[OCR] Failed to read file from disk:', readErr.message);
    throw new Error('OCR FAILED');
  }

  const anthropic = new Anthropic.default({ apiKey });

  let response;
  try {
    response = await anthropic.messages.create({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 1000,
      system: 'You are an OCR system. Extract ALL visible text exactly as written. Do not summarize.',
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: mimeType,
                data: base64Data
              }
            },
            {
              type: 'text',
              text: 'Extract all text from this exam paper.'
            }
          ]
        }
      ]
    });
  } catch (err) {
    console.error('[OCR] Claude Vision API request failed:', err.message);
    throw new Error('OCR FAILED');
  }

  // Extract text from Claude response
  try {
    const text = response.content[0].text;
    if (!text || !text.trim()) throw new Error('Extracted text is empty');
    return text.trim();
  } catch (parseErr) {
    console.error('[OCR] Failed to parse Claude response:', parseErr.message);
    throw new Error('OCR FAILED');
  }
}

module.exports = { extractTextViaOCR };
