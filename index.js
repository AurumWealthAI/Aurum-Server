require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(cors());
// Bumped to 15mb for image uploads (typical phone photo is 2-5mb base64-encoded)
app.use(express.json({ limit: '15mb' }));

const ANTHROPIC_API_KEY = process.env.EXPO_PUBLIC_ANTHROPIC_API_KEY;
const GOOGLE_TTS_API_KEY = process.env.GOOGLE_TTS_API_KEY;
const PORT = process.env.PORT || 3001;

// ============================================================
// Spend tracker
// Per-day cost rollup written to spend.log + in-memory totals.
// If daily cost crosses DAILY_ALERT_THRESHOLD, logs a warning.
// Wire this to an email/SMS in prod.
// ============================================================
const SPEND_LOG = path.join(__dirname, 'spend.log');
const DAILY_ALERT_THRESHOLD = 25; // USD — warn if you cross $25/day in chat
const PRICING = {
  // Anthropic — Claude Haiku 4.5 (per million tokens)
  'claude-haiku-4-5-20251001': { in: 1.00, out: 5.00 },
  // Add other models here when you wire OpenRouter / Grok
};
const TTS_PER_M_CHARS = 16.00; // Google Neural2

let dailySpend = { date: '', chat: 0, tts: 0, calls: 0 };
const todayKey = () => new Date().toISOString().split('T')[0];

const trackSpend = (kind, usd, meta = {}) => {
  const today = todayKey();
  if (dailySpend.date !== today) {
    dailySpend = { date: today, chat: 0, tts: 0, calls: 0 };
  }
  dailySpend[kind] = (dailySpend[kind] || 0) + usd;
  dailySpend.calls += 1;
  const total = dailySpend.chat + dailySpend.tts;
  const line = `${new Date().toISOString()} | ${kind} | $${usd.toFixed(5)} | day-total $${total.toFixed(2)} | ${JSON.stringify(meta)}\n`;
  fs.appendFile(SPEND_LOG, line, () => {});
  if (total > DAILY_ALERT_THRESHOLD && !dailySpend.alerted) {
    dailySpend.alerted = true;
    console.warn(`🚨 SPEND ALERT — today's API cost crossed $${DAILY_ALERT_THRESHOLD} (now $${total.toFixed(2)})`);
  }
};

const calcChatCost = (model, usage) => {
  const price = PRICING[model];
  if (!price || !usage) return 0;
  const inCost = ((usage.input_tokens || 0) / 1_000_000) * price.in;
  const outCost = ((usage.output_tokens || 0) / 1_000_000) * price.out;
  return inCost + outCost;
};

app.post('/api/chat', async (req, res) => {
  try {
    const { model, max_tokens, system, messages, tools } = req.body;

    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({ model, max_tokens, system, messages, ...(tools && { tools }) }),
    });

    const data = await response.json();

    if (!response.ok) {
      console.error('Anthropic API error:', data);
      return res.status(response.status).json(data);
    }

    const cost = calcChatCost(model, data.usage);
    if (cost > 0) trackSpend('chat', cost, { model, in: data.usage?.input_tokens, out: data.usage?.output_tokens });

    res.json(data);
  } catch (err) {
    console.error('Proxy error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tts', async (req, res) => {
  try {
    const { text, voiceName = 'en-US-Neural2-F', speakingRate = 1.0, pitch = 0 } = req.body;
    if (!text) return res.status(400).json({ error: 'text required' });

    const url = `https://texttospeech.googleapis.com/v1/text:synthesize?key=${GOOGLE_TTS_API_KEY}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        input: { text },
        voice: { languageCode: 'en-US', name: voiceName },
        audioConfig: { audioEncoding: 'MP3', speakingRate, pitch },
      }),
    });

    const data = await response.json();
    if (!response.ok) {
      console.error('Google TTS error:', data);
      return res.status(response.status).json(data);
    }
    const ttsCost = (text.length / 1_000_000) * TTS_PER_M_CHARS;
    if (ttsCost > 0) trackSpend('tts', ttsCost, { chars: text.length, voice: voiceName });
    res.json({ audio: data.audioContent });
  } catch (err) {
    console.error('TTS error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/tts/voices', async (req, res) => {
  try {
    const url = `https://texttospeech.googleapis.com/v1/voices?languageCode=en-US&key=${GOOGLE_TTS_API_KEY}`;
    const response = await fetch(url);
    const data = await response.json();
    const neural = (data.voices || []).filter(v => v.name.includes('Neural2') || v.name.includes('Wavenet'));
    res.json({ voices: neural });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// Vision endpoint — parse uploaded financial documents
// Image goes in, structured data comes out. Original image is NEVER
// stored (privacy). Only the extracted data is returned to client.
// ============================================================
app.post('/api/vision/parse', async (req, res) => {
  try {
    // Accept either:
    //   - imageBase64 + mediaType (single file, legacy)
    //   - files: [{ base64, mediaType }] (multi-file or multi-page)
    let { imageBase64, mediaType, documentType, files } = req.body;
    if (!files && imageBase64) {
      files = [{ base64: imageBase64, mediaType: mediaType || 'image/jpeg' }];
    }
    if (!files || files.length === 0) {
      return res.status(400).json({ error: 'files array or imageBase64 required' });
    }
    if (files.length > 20) {
      return res.status(400).json({ error: 'Maximum 20 files per upload' });
    }

    // Document-specific extraction prompts. Each tells the AI exactly what to look for.
    const multiPageNote = files.length > 1
      ? `\n\nIMPORTANT: You are receiving ${files.length} pages/images that together make up a single statement. Extract ALL transactions from ALL pages. Do not duplicate transactions that appear at the bottom of one page and the top of the next (common in multi-page statements — same date, same amount, same description means same transaction).`
      : '';

    const prompts = {
      'bank_statement': `Analyze this bank statement and extract ALL transactions you can clearly see.${multiPageNote}

Return ONLY valid JSON in this exact shape — no markdown, no commentary:
{
  "documentType": "bank_statement",
  "accountName": "string or null",
  "statementPeriod": "string or null (e.g. 'May 1-31, 2025')",
  "transactions": [
    {
      "date": "YYYY-MM-DD or null if unclear",
      "description": "merchant or description as shown",
      "amount": positive_number,
      "type": "income" or "expense",
      "category": "groceries|dining|transport|bills|entertainment|shopping|health|housing|salary|freelance|investment|other",
      "isRecurring": boolean (true if looks like a subscription, utility, insurance, loan, or regular bill),
      "recurringConfidence": "high|low" (high = same merchant+amount appears multiple times OR is a known biller like T-Mobile/Netflix/utilities; low = guessed),
      "suggestedFrequency": "weekly|biweekly|monthly|quarterly|yearly|null" (best guess based on merchant type),
      "confidence": "high|medium|low"
    }
  ],
  "summary": {
    "totalIncome": number,
    "totalExpense": number,
    "transactionCount": number
  }
}

If you can't read parts of the image, set confidence to "low" for those transactions. Skip transactions you can't parse at all. If this isn't actually a bank statement, return {"documentType": "unknown", "error": "not a bank statement"}.`,

      'bill': `Analyze this bill/invoice image and extract the key information.

Return ONLY valid JSON, no markdown:
{
  "documentType": "bill",
  "vendor": "company name",
  "amount": number,
  "dueDate": "YYYY-MM-DD or null",
  "billingPeriod": "string or null",
  "category": "bills|utilities|insurance|phone|internet|subscription|other",
  "accountNumber": "string or null (last 4 digits only)",
  "isRecurring": boolean,
  "frequency": "monthly|yearly|quarterly|one-time"
}

If this isn't a bill, return {"documentType": "unknown"}.`,

      'receipt': `Analyze this receipt image and extract the purchase information.

Return ONLY valid JSON, no markdown:
{
  "documentType": "receipt",
  "vendor": "store name",
  "amount": number,
  "date": "YYYY-MM-DD or null",
  "category": "groceries|dining|gas|shopping|entertainment|health|other",
  "items": ["item 1", "item 2"] or null
}

If this isn't a receipt, return {"documentType": "unknown"}.`,

      'pay_stub': `Analyze this pay stub and extract income information.

Return ONLY valid JSON, no markdown:
{
  "documentType": "pay_stub",
  "employer": "company name or null",
  "grossPay": number,
  "netPay": number,
  "payPeriod": "string or null",
  "frequency": "weekly|biweekly|monthly|semi-monthly",
  "deductions": {
    "federalTax": number or null,
    "stateTax": number or null,
    "socialSecurity": number or null,
    "medicare": number or null,
    "retirement401k": number or null,
    "healthInsurance": number or null
  }
}

If not a pay stub, return {"documentType": "unknown"}.`,

      'mortgage_statement': `You are a financial data extractor. Analyze this mortgage or loan statement and extract the key numbers.

Return ONLY valid JSON, no markdown:
{
  "documentType": "mortgage_statement",
  "lender": "lender name or null",
  "loanType": "mortgage|home_equity|car_loan|student_loan|personal_loan|other",
  "balance": number (remaining balance owed),
  "originalAmount": number or null,
  "interestRate": number (annual % as a number, e.g. 6.5),
  "monthlyPayment": number or null (total monthly payment including escrow if shown),
  "principalAndInterest": number or null (P&I portion only, excluding escrow),
  "escrow": number or null (monthly escrow amount for taxes/insurance),
  "nextPaymentDate": "YYYY-MM-DD or null",
  "maturityDate": "YYYY-MM-DD or null"
}

If this isn't a loan or mortgage statement, return {"documentType": "unknown", "error": "not a loan statement"}.`,

      'investment_statement': `You are a financial data extractor. Analyze this investment or brokerage statement.

Return ONLY valid JSON, no markdown:
{
  "documentType": "investment_statement",
  "institution": "brokerage/institution name or null",
  "statementDate": "YYYY-MM-DD or null",
  "totalValue": number (total portfolio value),
  "accounts": [
    {
      "accountName": "string (e.g. 'Roth IRA', 'Individual Brokerage', '401k')",
      "accountType": "401k|ira|roth_ira|brokerage|other",
      "accountNumber": "last 4 digits or null",
      "totalValue": number,
      "holdings": [
        { "symbol": "string or null", "name": "string", "value": number, "shares": number or null }
      ]
    }
  ]
}

If multiple accounts exist, list each separately. If this isn't an investment statement, return {"documentType": "unknown", "error": "not an investment statement"}.`,

      'credit_report': `You are a professional credit analyst. Analyze this credit report and extract key information.

Return ONLY valid JSON, no markdown:
{
  "documentType": "credit_report",
  "creditScore": number or null,
  "scoreRange": "300-850",
  "bureau": "Equifax|Experian|TransUnion|unknown",
  "utilization": number or null (overall credit utilization % as a number, e.g. 34),
  "totalDebt": number or null,
  "totalCreditLimit": number or null,
  "negativeMarks": ["late payment on X", "collection from Y"] or [],
  "accounts": [
    { "name": "string", "type": "credit_card|loan|mortgage", "balance": number, "limit": number or null, "status": "current|late|collection|closed" }
  ],
  "summary": "2-3 sentence plain English summary of credit health",
  "advice": "Specific, prioritized action plan to improve the score. List the top 3-5 concrete steps in order of impact. Be specific with numbers (e.g. 'Pay Discover card from $2,400 to under $600 to get utilization below 30%')."
}

If this isn't a credit report, return {"documentType": "unknown", "error": "not a credit report"}.`,

      'auto': `Look at this image and figure out what kind of financial document it is. Then extract the relevant information.

Determine the document type first, then extract based on type. Return ONLY valid JSON, no markdown.

Possible types and shapes:
- bank_statement: array of transactions
- bill: vendor, amount, dueDate
- receipt: vendor, amount, items
- pay_stub: gross, net, deductions
- investment_statement: holdings, total value
- credit_card_statement: array of transactions

Return:
{
  "documentType": "one of the above",
  "data": { ... shape depends on type ... }
}

If you can't identify the document type or it's not financial, return {"documentType": "unknown", "error": "description"}.`,
    };

    const prompt = prompts[documentType] || prompts['auto'];

    // Build content blocks — PDFs go as `document`, images as `image`.
    // Claude reads multi-page PDFs natively up to 100 pages.
    const contentBlocks = files.map(f => {
      const mt = f.mediaType || 'image/jpeg';
      if (mt === 'application/pdf') {
        return {
          type: 'document',
          source: { type: 'base64', media_type: 'application/pdf', data: f.base64 },
        };
      }
      return {
        type: 'image',
        source: { type: 'base64', media_type: mt, data: f.base64 },
      };
    });
    contentBlocks.push({ type: 'text', text: prompt });

    // More max_tokens for multi-page — bank statements can have 50-200 transactions.
    const maxTokens = files.length > 1 ? 8192 : 4096;

    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: maxTokens,
        messages: [{
          role: 'user',
          content: contentBlocks,
        }],
      }),
    });

    const data = await response.json();
    if (!response.ok) {
      console.error('Vision API error:', data);
      return res.status(response.status).json(data);
    }

    // Extract the JSON from the response and parse it
    const textBlocks = (data.content || []).filter(c => c.type === 'text');
    const rawText = textBlocks.map(b => b.text).join('').trim();

    // Strip markdown code fences if model added them despite instructions
    const cleaned = rawText.replace(/^```json\s*/i, '').replace(/^```\s*/, '').replace(/\s*```$/, '');

    let parsed;
    try {
      parsed = JSON.parse(cleaned);
    } catch (err) {
      console.error('Failed to parse vision JSON:', cleaned);
      return res.status(500).json({ error: 'AI returned invalid JSON', rawText: cleaned });
    }

    // Track cost (vision is more expensive than text)
    const cost = calcChatCost('claude-haiku-4-5-20251001', data.usage);
    if (cost > 0) trackSpend('chat', cost, { type: 'vision', docType: documentType });

    res.json({ success: true, parsed, usage: data.usage });
  } catch (err) {
    console.error('Vision parse error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get('/health', (req, res) => res.json({ status: 'ok' }));

app.get('/api/spend', (req, res) => {
  res.json({
    date: dailySpend.date || todayKey(),
    chat: +dailySpend.chat.toFixed(4),
    tts: +dailySpend.tts.toFixed(4),
    total: +(dailySpend.chat + dailySpend.tts).toFixed(4),
    calls: dailySpend.calls,
    threshold: DAILY_ALERT_THRESHOLD,
  });
});

app.listen(PORT, () => {
  console.log(`✅ CoAIch Wealth proxy running at http://localhost:${PORT}`);
  console.log(`   Anthropic key: ${ANTHROPIC_API_KEY ? 'YES' : 'NO ❌'}`);
  console.log(`   Google TTS key: ${GOOGLE_TTS_API_KEY ? 'YES' : 'NO ❌'}`);
});
