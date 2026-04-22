/**
 * server.js — The Access Key AI Exam Grader
 * Express backend with /grade endpoint integrating OCR + Claude AI.
 * Supports both single-student (legacy) and batch multi-student grading.
 */

'use strict';

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const { extractTextViaOCR } = require('./ocr');
const { gradeWithClaude } = require('./grader');
const { parseGradeResponse } = require('./parser');

/* ─────────────────────────────────────────
   CONFIGURATION
───────────────────────────────────────── */
const PORT = process.env.PORT || 3000;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;

// Ensure uploads directory exists
const UPLOADS_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

/* ─────────────────────────────────────────
   EXPRESS APP
───────────────────────────────────────── */
const app = express();

// CORS — allow frontend (any origin in dev; tighten for production)
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

// Parse JSON bodies (for non-file requests)
app.use(express.json({ limit: '10mb' }));

// Serve the frontend HTML statically
app.use(express.static(__dirname));

/* ─────────────────────────────────────────
   MULTER — FILE UPLOAD CONFIG
   Uses .any() to accept dynamic field names like file_0, file_1 …
───────────────────────────────────────── */
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
  filename: (_req, file, cb) => {
    const ts = Date.now();
    const rand = Math.floor(Math.random() * 10000);
    const ext = path.extname(file.originalname);
    cb(null, `upload_${ts}_${rand}${ext}`);
  }
});

const fileFilter = (_req, file, cb) => {
  const allowed = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
  if (allowed.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(new Error('Unsupported file type. Allowed: PDF, PNG, JPG, WEBP'), false);
  }
};

const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: 10 * 1024 * 1024 } // 10 MB per file
});

/* ─────────────────────────────────────────
   HELPER — Delete uploaded file safely
───────────────────────────────────────── */
function deleteUploadedFile(filePath) {
  if (filePath && fs.existsSync(filePath)) {
    try {
      fs.unlinkSync(filePath);
      console.log(`[SERVER] Deleted temp file: ${filePath}`);
    } catch (e) {
      console.warn(`[SERVER] Could not delete file: ${filePath}`, e.message);
    }
  }
}

/* ─────────────────────────────────────────
   HELPER — Grade a single student
───────────────────────────────────────── */
async function gradeOneStudent({ rubric, name, roll, answerText, filePath, mimeType }) {
  let answers = answerText || '';
  const hasFile = !!filePath;
  const hasText = answers.length > 0;

  // If file uploaded → OCR
  if (hasFile) {
    console.log(`[SERVER] OCR for student "${name}" (${roll})`);
    try {
      answers = await extractTextViaOCR(filePath, mimeType);
      console.log(`[SERVER] OCR extracted ${answers.length} chars for "${roll}"`);
    } catch (ocrErr) {
      deleteUploadedFile(filePath);
      if (hasText) {
        console.warn('[SERVER] OCR failed, falling back to text answers');
        answers = answerText;
      } else {
        throw new Error('OCR FAILED — no fallback text available');
      }
    }
  }

  // Grade with Claude
  console.log(`[SERVER] Sending to Claude → roll: ${roll}`);
  const rawClaudeResponse = await gradeWithClaude(rubric, answers, ANTHROPIC_API_KEY);

  // Parse JSON response
  const result = parseGradeResponse(rawClaudeResponse);

  // Attach student identity
  result.name = name;
  result.roll = roll;

  // Clean up file
  deleteUploadedFile(filePath);

  return result;
}

/* ─────────────────────────────────────────
   HEALTH CHECK
───────────────────────────────────────── */
app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'The Access Key – AI Exam Grader',
    timestamp: new Date().toISOString()
  });
});

/* ─────────────────────────────────────────
   POST /grade — Main grading endpoint
   Handles BOTH:
     • Legacy single student: { rubric, rollNumber, answers?, file? }
     • Batch students:        { rubric, students[i][name/roll/answers/file] }
───────────────────────────────────────── */
app.post('/grade', upload.any(), async (req, res) => {
  // Build a map of fieldname → uploaded file for easy lookup
  const uploadedFiles = {};
  if (req.files && req.files.length > 0) {
    req.files.forEach(f => {
      uploadedFiles[f.fieldname] = f;
    });
  }

  try {
    /* ── 1. VALIDATE RUBRIC ── */
    const rubricRaw = (req.body.rubric || '').trim();
    if (!rubricRaw) {
      // Clean up any uploaded files
      Object.values(uploadedFiles).forEach(f => deleteUploadedFile(f.path));
      return res.status(400).json({ success: false, error: 'rubric is required' });
    }

    let rubric;
    try {
      rubric = JSON.parse(rubricRaw);
    } catch (_) {
      Object.values(uploadedFiles).forEach(f => deleteUploadedFile(f.path));
      return res.status(400).json({
        success: false,
        error: 'Invalid rubric JSON. Please ensure it is valid JSON format.'
      });
    }

    /* ── 2. DETECT BATCH vs LEGACY MODE ── */

    // Check if any students[i][...] fields exist
    const isBatchMode = Object.keys(req.body).some(k => k.startsWith('students['));

    /* ────────────────────────────────────────
       BATCH MODE — multiple students
    ──────────────────────────────────────── */
    if (isBatchMode) {
      // Parse students from flat FormData keys like students[0][name], students[0][file]
      const studentsMap = {};

      // Parse body fields
      for (const [key, value] of Object.entries(req.body)) {
        const match = key.match(/^students\[(\d+)\]\[(\w+)\]$/);
        if (match) {
          const idx = parseInt(match[1], 10);
          const field = match[2];
          if (!studentsMap[idx]) studentsMap[idx] = {};
          studentsMap[idx][field] = value;
        }
      }

      // Parse file fields (students[i][file])
      for (const [fieldname, fileObj] of Object.entries(uploadedFiles)) {
        const match = fieldname.match(/^students\[(\d+)\]\[file\]$/);
        if (match) {
          const idx = parseInt(match[1], 10);
          if (!studentsMap[idx]) studentsMap[idx] = {};
          studentsMap[idx]._file = fileObj;
        }
      }

      const studentIndices = Object.keys(studentsMap).map(Number).sort((a, b) => a - b);

      if (studentIndices.length === 0) {
        return res.status(400).json({ success: false, error: 'No student data found in request.' });
      }

      const results = [];

      // Process each student SEQUENTIALLY (one at a time)
      for (let i = 0; i < studentIndices.length; i++) {
        const idx = studentIndices[i];
        const student = studentsMap[idx];

        const name = (student.name || '').trim();
        const roll = (student.roll || '').trim();
        const answerText = (student.answers || '').trim();
        const fileObj = student._file || null;

        console.log(`[SERVER] Processing student ${i + 1}/${studentIndices.length}: ${name} (${roll})`);

        // Per-student validation
        if (!name || !roll) {
          if (fileObj) deleteUploadedFile(fileObj.path);
          results.push({
            name: name || `Student ${idx + 1}`,
            roll: roll || '—',
            total_score: 0,
            max_score: 0,
            grade: 'N/A',
            feedback: 'Validation failed: name and roll number are both required.',
            questions: [],
            error: true
          });
          continue;
        }

        if (!answerText && !fileObj) {
          results.push({
            name,
            roll,
            total_score: 0,
            max_score: 0,
            grade: 'N/A',
            feedback: 'Validation failed: either answers or a file upload is required.',
            questions: [],
            error: true
          });
          continue;
        }

        try {
          const result = await gradeOneStudent({
            rubric,
            name,
            roll,
            answerText,
            filePath: fileObj ? fileObj.path : null,
            mimeType: fileObj ? fileObj.mimetype : null
          });
          results.push(result);
          console.log(`[SERVER] ✅ Graded ${roll}: ${result.total_score}/${result.max_score} (${result.grade})`);
        } catch (err) {
          if (fileObj) deleteUploadedFile(fileObj.path);
          console.error(`[SERVER] ❌ Failed grading ${roll}:`, err.message);
          results.push({
            name,
            roll,
            total_score: 0,
            max_score: 0,
            grade: 'N/A',
            feedback: `Grading failed: ${err.message}`,
            questions: [],
            error: true
          });
        }
      }

      return res.status(200).json({ success: true, results });
    }

    /* ────────────────────────────────────────
       LEGACY SINGLE-STUDENT MODE (unchanged)
    ──────────────────────────────────────── */
    const rollNumber = (req.body.rollNumber || '').trim();
    const answerText = (req.body.answers || '').trim();
    const legacyFile = uploadedFiles['file'] || null;
    const hasFile = !!legacyFile;
    const hasText = answerText.length > 0;

    const errors = [];
    if (!rollNumber) errors.push('rollNumber is required');
    if (!hasFile && !hasText) errors.push('Either "answers" text or a file upload is required');

    if (errors.length > 0) {
      if (legacyFile) deleteUploadedFile(legacyFile.path);
      return res.status(400).json({ success: false, error: 'Validation failed', details: errors });
    }

    let answers = answerText;

    if (hasFile) {
      console.log(`[SERVER] Running OCR on: ${legacyFile.originalname} (${legacyFile.mimetype})`);
      try {
        answers = await extractTextViaOCR(legacyFile.path, legacyFile.mimetype);
        console.log(`[SERVER] OCR extracted ${answers.length} characters`);
      } catch (ocrErr) {
        deleteUploadedFile(legacyFile.path);
        if (hasText) {
          console.warn('[SERVER] OCR failed, falling back to text answers');
          answers = answerText;
        } else {
          return res.status(422).json({
            success: false,
            error: 'OCR FAILED',
            message: 'Could not extract text from the uploaded file. Please try a clearer image or paste answers as text.'
          });
        }
      }
    }

    console.log(`[SERVER] Sending to Claude for grading (roll: ${rollNumber})`);
    let rawClaudeResponse;
    try {
      rawClaudeResponse = await gradeWithClaude(rubric, answers, ANTHROPIC_API_KEY);
    } catch (claudeErr) {
      if (legacyFile) deleteUploadedFile(legacyFile.path);
      console.error('[SERVER] Claude API error:', claudeErr.message);
      return res.status(502).json({
        success: false,
        error: 'AI grading failed',
        message: 'Claude API returned an error. Please check your API key and try again.'
      });
    }

    let result;
    try {
      result = parseGradeResponse(rawClaudeResponse);
    } catch (parseErr) {
      if (legacyFile) deleteUploadedFile(legacyFile.path);
      console.error('[SERVER] Parse error:', parseErr);
      return res.status(500).json({
        success: false,
        error: 'JSON_PARSE_FAILED',
        message: 'AI returned an unexpected response format. Please try again.'
      });
    }

    result.roll = rollNumber;
    if (legacyFile) deleteUploadedFile(legacyFile.path);

    console.log(`[SERVER] ✅ Graded roll ${rollNumber}: ${result.total_score}/${result.max_score} (${result.grade})`);
    return res.status(200).json({ success: true, data: result });

  } catch (unexpectedErr) {
    // Clean up all remaining files
    Object.values(uploadedFiles).forEach(f => deleteUploadedFile(f.path));
    console.error('[SERVER] Unexpected error:', unexpectedErr);
    return res.status(500).json({
      success: false,
      error: 'Internal server error',
      message: unexpectedErr.message || 'An unexpected error occurred.'
    });
  }
});

/* ─────────────────────────────────────────
   MULTER ERROR HANDLER
───────────────────────────────────────── */
app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({
        success: false,
        error: 'File too large',
        message: 'Maximum file size is 10 MB.'
      });
    }
    return res.status(400).json({
      success: false,
      error: 'File upload error',
      message: err.message
    });
  }

  if (err) {
    return res.status(400).json({
      success: false,
      error: 'Bad request',
      message: err.message
    });
  }
});

/* ─────────────────────────────────────────
   START SERVER
───────────────────────────────────────── */
app.listen(PORT, () => {
  console.log(`\n╔════════════════════════════════════════════╗`);
  console.log(`║   🔑 The Access Key – AI Exam Grader       ║`);
  console.log(`║   Server running at http://localhost:${PORT}  ║`);
  console.log(`╚════════════════════════════════════════════╝\n`);

  if (!ANTHROPIC_API_KEY || ANTHROPIC_API_KEY === 'API_KEYS') {
    console.warn('⚠️  WARNING: ANTHROPIC_API_KEY is not set in .env');
  }
});

module.exports = app;
// test change
