/**
 * server.js — The Access Key AI Exam Grader
 * Express backend with /grade endpoint integrating OCR + Claude AI.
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
───────────────────────────────────────── */
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
  filename: (_req, file, cb) => {
    const ts = Date.now();
    const ext = path.extname(file.originalname);
    cb(null, `upload_${ts}${ext}`);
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
  limits: { fileSize: 10 * 1024 * 1024 } // 10 MB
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
───────────────────────────────────────── */
app.post('/grade', upload.single('file'), async (req, res) => {
  const uploadedFilePath = req.file ? req.file.path : null;

  try {
    /* ── 1. EXTRACT FIELDS ── */
    const rubricRaw = (req.body.rubric || '').trim();
    const rollNumber = (req.body.rollNumber || '').trim();
    const answerText = (req.body.answers || '').trim();
    const hasFile = !!req.file;
    const hasText = answerText.length > 0;

    /* ── 2. VALIDATE ── */
    const errors = [];

    if (!rubricRaw) {
      errors.push('rubric is required');
    }

    if (!rollNumber) {
      errors.push('rollNumber is required');
    }

    if (!hasFile && !hasText) {
      errors.push('Either "answers" text or a file upload is required');
    }

    if (errors.length > 0) {
      deleteUploadedFile(uploadedFilePath);
      return res.status(400).json({
        success: false,
        error: 'Validation failed',
        details: errors
      });
    }

    /* ── 3. PARSE RUBRIC ── */
    let rubric;
    try {
      rubric = JSON.parse(rubricRaw);
    } catch (_) {
      deleteUploadedFile(uploadedFilePath);
      return res.status(400).json({
        success: false,
        error: 'Invalid rubric JSON. Please ensure it is valid JSON format.'
      });
    }

    /* ── 4. GET STUDENT ANSWERS (OCR or text) ── */
    let answers = answerText;

    if (hasFile) {
      // File takes priority over text (as spec requires)
      console.log(`[SERVER] Running OCR on: ${req.file.originalname} (${req.file.mimetype})`);

      try {
        answers = await extractTextViaOCR(uploadedFilePath, req.file.mimetype);
        console.log(`[SERVER] OCR extracted ${answers.length} characters`);
      } catch (ocrErr) {
        deleteUploadedFile(uploadedFilePath);

        // If OCR fails but text answers were also provided, fall back gracefully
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

    /* ── 5. GRADE WITH CLAUDE ── */
    console.log(`[SERVER] Sending to Claude for grading (roll: ${rollNumber})`);

    let rawClaudeResponse;
    try {
      rawClaudeResponse = await gradeWithClaude(rubric, answers, ANTHROPIC_API_KEY);
    } catch (claudeErr) {
      deleteUploadedFile(uploadedFilePath);
      console.error('[SERVER] Claude API error:', claudeErr.message);
      return res.status(502).json({
        success: false,
        error: 'AI grading failed',
        message: 'Claude API returned an error. Please check your API key and try again.'
      });
    }

    /* ── 6. PARSE RESPONSE ── */
    let result;
    try {
      result = parseGradeResponse(rawClaudeResponse);
    } catch (parseErr) {
      deleteUploadedFile(uploadedFilePath);
      console.error('[SERVER] Parse error:', parseErr);
      return res.status(500).json({
        success: false,
        error: 'JSON_PARSE_FAILED',
        message: 'AI returned an unexpected response format. Please try again.'
      });
    }

    /* ── 7. ATTACH ROLL NUMBER ── */
    result.roll = rollNumber;

    /* ── 8. CLEAN UP FILE ── */
    deleteUploadedFile(uploadedFilePath);

    /* ── 9. RETURN SUCCESS ── */
    console.log(`[SERVER] ✅ Graded roll ${rollNumber}: ${result.total_score}/${result.max_score} (${result.grade})`);

    return res.status(200).json({
      success: true,
      data: result
    });

  } catch (unexpectedErr) {
    // Catch-all for unexpected errors
    deleteUploadedFile(uploadedFilePath);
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
