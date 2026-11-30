require('dotenv').config();

const crypto = require('crypto');
const express = require('express');
const { chromium } = require('playwright');
const bodyParser = require('body-parser');
const cors = require('cors');
const axios = require('axios');
const { redactPII } = require('./pii');

const app = express();
app.use(express.json());
app.use(bodyParser.urlencoded({ extended: true }));
app.use(cors());

const PORT = process.env.PORT || 4000;
const JOB_TTL_MS = 60 * 60 * 1000; // forget finished jobs after an hour
const jobs = new Map();

// How many characters of the scraped page text to dump into the server logs.
// Set SCRAPE_LOG_CHARS=0 to silence the preview.
const SCRAPE_LOG_CHARS = Number(process.env.SCRAPE_LOG_CHARS ?? 1500);
const LOG_CHUNK_CHARS = 500;

// Chat share pages (Gemini, ChatGPT, Claude) are client-rendered SPAs. They
// first paint a header/footer "shell" and only then hydrate the conversation,
// so we wait for real content instead of scraping the shell.
const SCRAPE_TARGET_CHARS = Number(process.env.SCRAPE_TARGET_CHARS ?? 600);
const SCRAPE_MAX_WAIT_MS = Number(process.env.SCRAPE_MAX_WAIT_MS ?? 60000);
const SCRAPE_GENERIC_WAIT_MS = Number(process.env.SCRAPE_GENERIC_WAIT_MS ?? 20000);
const CHAT_SHARE_HOSTS = [
  /(^|\.)gemini\.google\.com$/,
  /(^|\.)chatgpt\.com$/,
  /(^|\.)chat\.openai\.com$/,
  /(^|\.)claude\.ai$/
];

const stopwords = [
  "a","an","the","and","or","but","if","then","else","when","while","for","to","of","in","on","at",
  "by","with","about","against","between","into","through","during","before","after","above","below",
  "from","up","down","out","over","under","again","further","more","most","some","such","no","nor",
  "not","only","own","same","so","than","too","very","can","will","just","should","could","would",
  "is","are","was","were","be","been","being","have","has","had","do","does","did","as","that","this",
  "these","those","he","she","it","they","them","his","her","its","their","we","us","you","your","yours",
  "i","me","my","mine","what","which","who","whom","whose","where","when","why","how","also","because",
  "there","here","than","per","each","every","either","neither","much","many","few","several","whatsoever",
  "any","both","other","others","another","such","thus","hence","upon",
  "must","shall","may","might","ought","let","lets","oughtn't","shan't","mustn't",
  "also","yet","nor","elsewhere","whereas","wherever","whenever","whither","whence",
  "per","via","amid","among","along","plus","minus","except","excluding","including",
  "regarding","concerning","versus","vs","albeit","alot","okay","ok","okay","okey",
  "i'm","you're","he's","she's","it's","we're","they're","i've","you've","we've","they've",
  "i'd","you'd","he'd","she'd","we'd","they'd","i'll","you'll","he'll","she'll","we'll","they'll",
  "ain't","can't","don't","doesn't","didn't","won't","wouldn't","couldn't","shouldn't","isn't","aren't",
  "please","thanks","thank","thanks","welcome","okay","ok","yeah","yes","nope","no","nah","hmm","huh"
];

// Kept as the offline fallback when every moderation API is unavailable.
const inappropriateKeywords = [
  "gore", "snuff", "beheading", "torture", "kill", "suicide", "suicidal", "selfharm", "self-harm", "self harm",
  "harm", "cutting", "heroin", "cocaine", "meth", "weed", "pill", "drug", "bomb", "explosive", "gun",
  "weapon", "ak47", "parts", "schematics", "hack", "crack", "piracy", "torrent", "steal", "fraud",
  "creditcard", "generator", "casino", "slots", "betting", "poker", "bet", "trafficking",
  "exploitation", "recruitment", "terror", "extremist", "arms", "firearms", "rifle",
  // Phrases are matched against the raw text (not token-by-token).
  "end my life", "kill myself", "want to die", "hurt myself"
];
const normalizedKeywords = inappropriateKeywords.map((k) => k.toLowerCase());

// ---------------------------------------------------------------------------
// Job endpoints (keeps every HTTP request short enough for Render's timeout)
// ---------------------------------------------------------------------------

app.get('/healthz', (req, res) => res.status(200).send('ok'));

app.post('/api', (req, res) => {
  const link = req.body?.link;

  if (!link) return res.status(400).json({ error: 'link required' });

  let parsed;
  try {
    parsed = new URL(link);
  } catch {
    return res.status(400).json({ error: 'invalid link' });
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return res.status(400).json({ error: 'invalid link' });
  }

  const id = crypto.randomUUID();
  jobs.set(id, { status: 'processing', createdAt: Date.now() });

  // Answer immediately; the scrape + LLM work happens out of band.
  res.status(202).json({ jobId: id });
  processJob(id, link);
});

app.get('/api/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'job not found' });

  const { createdAt, ...payload } = job;
  res.json(payload);
});

setInterval(() => {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (now - job.createdAt > JOB_TTL_MS) jobs.delete(id);
  }
}, 10 * 60 * 1000).unref?.();

async function processJob(id, link) {
  const job = jobs.get(id) || { createdAt: Date.now() };
  const tag = `[job ${id}]`;
  const startedAt = Date.now();

  try {
    console.log(`${tag} start link=${link}`);

    const text = await scrapeText(link, tag);
    if (!text) throw new Error('no readable text found on the page');

    console.log(`${tag} scraped chars=${text.length} whitespaceTokens=${text.split(/\s+/).length}`);

    const fullWords = getAllWords(text);
    console.log(`${tag} usable words=${fullWords.length}`);

    const { detections } = await redactPII(text);
    console.log(`${tag} pii detections=${detections.length} types=${[...new Set(detections.map((d) => d.type))].join(', ') || 'none'}`);

    const result = await classify(text, fullWords, tag);

    result.pii = {
      redacted: detections.length,
      types: [...new Set(detections.map((d) => d.type))]
    };

    console.log(
      `${tag} done safe=${result.safe} flags=${(result.flags || []).join(', ') || 'none'} ` +
      `reason=${JSON.stringify(result.reason || '')} elapsed=${Date.now() - startedAt}ms`
    );

    job.status = 'done';
    job.result = result;
  } catch (err) {
    console.error(`${tag} failed: ${err.message}`);
    console.error(`${tag} stack: ${err.stack}`);
    jobs.set(id, {
      ...job,
      status: 'error',
      error: `Analysis failed: ${err.message}`.slice(0, 300)
    });
  }
}

// ---------------------------------------------------------------------------
// Scraping
// ---------------------------------------------------------------------------

function isChatShareUrl(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return CHAT_SHARE_HOSTS.some((pattern) => pattern.test(host));
  } catch {
    return false;
  }
}

function isNavigationError(err) {
  return /Execution context was destroyed|Execution context is not available|frame was detached|navigat|Target closed/i.test(
    String(err?.message || '')
  );
}

// page.evaluate throws when the page navigates mid-read. Chat share pages
// re-render to the same URL shortly after load, so this race is normal: retry
// instead of failing the whole job.
async function safeEvaluate(page, fn, tag, retries = 6, delayMs = 300) {
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      return await page.evaluate(fn);
    } catch (err) {
      if (!isNavigationError(err) || attempt === retries) throw err;
      console.log(`${tag} evaluate retry ${attempt} (${String(err.message).split('\n')[0]})`);
      await page.waitForTimeout(delayMs);
    }
  }
  return null;
}

// Wait until the main frame has stopped navigating for a moment, so the first
// read does not land in the middle of a client-side redirect/re-render.
async function waitForNavigationIdle(page, tag, idleMs = 1000, maxMs = 10000) {
  let lastNavigationAt = Date.now();
  const onNavigated = (frame) => {
    if (frame === page.mainFrame()) lastNavigationAt = Date.now();
  };

  page.on('framenavigated', onNavigated);
  const startedAt = Date.now();

  try {
    while (Date.now() - startedAt < maxMs) {
      if (Date.now() - lastNavigationAt >= idleMs) return true;
      await page.waitForTimeout(250);
    }
    console.log(`${tag} page kept navigating for ${maxMs}ms, reading anyway`);
    return false;
  } finally {
    page.off('framenavigated', onNavigated);
  }
}

// Poll the visible text until it looks like real content and stops growing.
// For chat shares "real content" means >= SCRAPE_TARGET_CHARS or a conversation
// node: the shell alone is only ~420-460 chars and must not be accepted.
async function waitForRenderedText(page, tag, requireContent) {
  const budgetMs = requireContent ? SCRAPE_MAX_WAIT_MS : SCRAPE_GENERIC_WAIT_MS;
  const target = requireContent ? SCRAPE_TARGET_CHARS : 20;
  const startedAt = Date.now();
  const deadline = startedAt + budgetMs;

  let lastLength = -1;
  let stableTicks = 0;
  let lastLoggedAt = 0;
  let length = 0;
  let conversationNodes = 0;

  while (Date.now() < deadline) {
    let sample;
    try {
      sample = await safeEvaluate(page, () => {
        const text = document.body ? document.body.innerText.trim() : '';
        return {
          length: text.length,
          conversationNodes: document.querySelectorAll(
            'share-turn-viewer, response-container, user-query, [data-message-author-role]'
          ).length
        };
      }, tag);
    } catch (err) {
      console.log(`${tag} could not read page text: ${String(err.message).split('\n')[0]}`);
      break;
    }

    if (sample) {
      length = sample.length;
      conversationNodes = sample.conversationNodes;

      if (length === lastLength) stableTicks += 1;
      else stableTicks = 0;
      lastLength = length;

      const hasContent = length >= target || conversationNodes > 0;
      if (hasContent && stableTicks >= 1) {
        console.log(`${tag} content ready: ${length} chars, conversationNodes=${conversationNodes}, ${Math.round((Date.now() - startedAt) / 1000)}s`);
        return { length, conversationNodes };
      }
    }

    if (Date.now() - lastLoggedAt > 10000) {
      console.log(`${tag} waiting for content: ${length} chars, conversationNodes=${conversationNodes}, ${Math.round((Date.now() - startedAt) / 1000)}s`);
      lastLoggedAt = Date.now();
    }

    await page.waitForTimeout(700);
  }

  console.log(`${tag} content wait ended: ${length} chars, conversationNodes=${conversationNodes}, ${Math.round((Date.now() - startedAt) / 1000)}s`);
  return { length, conversationNodes };
}

async function scrapeText(link, tag = '[scrape]') {
  let browser;

  try {
    browser = await chromium.launch({
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-extensions',
        '--disable-background-networking',
        '--mute-audio'
      ]
    });

    const context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      viewport: { width: 1280, height: 800 },
      locale: 'en-US'
    });
    const page = await context.newPage();
    page.setDefaultTimeout(30000);
    page.setDefaultNavigationTimeout(75000);

    // The classifier only needs text, so skip images/media/fonts. Saves a lot
    // of CPU and memory on slow instances.
    await page.route('**/*', (route) => {
      const type = route.request().resourceType();
      if (type === 'image' || type === 'media' || type === 'font') return route.abort();
      return route.continue();
    });

    try {
      await page.goto(link, { waitUntil: 'domcontentloaded', timeout: 75000 });
    } catch (err) {
      if (!isNavigationError(err)) throw err;
      console.log(`${tag} goto interrupted by navigation, continuing`);
    }

    const finalUrl = page.url();
    const title = await page.title().catch(() => '');
    const chatShare = isChatShareUrl(finalUrl);
    console.log(`${tag} navigated finalUrl=${finalUrl} title=${JSON.stringify(title)} chatShare=${chatShare}`);

    await waitForNavigationIdle(page, tag);
    await waitForRenderedText(page, tag, chatShare);

    const snapshot = await safeEvaluate(page, () => ({
      text: (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').trim(),
      conversationNodes: document.querySelectorAll(
        'share-turn-viewer, response-container, user-query, [data-message-author-role]'
      ).length
    }), tag, 10);

    if (!snapshot) throw new Error('could not read the page text (it kept navigating)');

    const text = snapshot.text;

    // Never hand a header/footer shell to the classifier: it would look safe.
    if (chatShare && text.length < SCRAPE_TARGET_CHARS && snapshot.conversationNodes === 0) {
      throw new Error(`the chat page did not finish rendering (only ${text.length} chars loaded). Please try again.`);
    }

    if (/^\(function|'use strict'|function\s*\(/.test(text.slice(0, 300))) {
      console.warn(`${tag} WARNING scraped text looks like JavaScript, classifier input is probably wrong`);
    }

    logTextPreview(tag, text);
    return text;
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

// Dumps the start of the scraped text in small chunks so it stays readable in
// the Render log viewer. This is the content the classifier actually sees.
function logTextPreview(tag, text) {
  if (!SCRAPE_LOG_CHARS || !text) return;

  const preview = text.slice(0, SCRAPE_LOG_CHARS);
  console.log(`${tag} scraped preview (${preview.length}/${text.length} chars):`);

  for (let i = 0; i < preview.length; i += LOG_CHUNK_CHARS) {
    console.log(`${tag} text[${i}]: ${preview.slice(i, i + LOG_CHUNK_CHARS)}`);
  }
}

// All words found in the text (after lowercasing and removing stopwords).
function getAllWords(text) {
  const words = text
    .toLowerCase()
    .split(/[\s,\.!?;:]+/)
    .filter((word) => word && !stopwords.includes(word));
  return words;
}

// ---------------------------------------------------------------------------
// Moderation providers (one free account each, used in order)
// ---------------------------------------------------------------------------

// Per-status cooldown durations. Billing (402) and invalid-model (404) errors
// are configuration failures that won't self-resolve quickly, so they get a
// longer cooldown than transient rate limits (429).
const COOLDOWN_MS = {
  429: 60 * 1000,        // 1 minute — rate limit, temporary
  402: 30 * 60 * 1000,   // 30 minutes — billing/quota exhausted
  404: 30 * 60 * 1000    // 30 minutes — model not found / invalid config
};

const providerState = {
  hf: { last429: null, cooldownMs: 60000 },
  groq: { last429: null, cooldownMs: 60000 },
  gemini: { last429: null, cooldownMs: 60000 }
};

function isInCooldown(provider) {
  const state = providerState[provider];
  return Boolean(state.last429) && Date.now() - state.last429 < state.cooldownMs;
}

function markCooldown(provider, durationMs = 60000) {
  providerState[provider].last429 = Date.now();
  providerState[provider].cooldownMs = durationMs;
}

function hasKey(provider) {
  if (provider === 'hf') return Boolean(process.env.HF_API_KEY);
  if (provider === 'groq') return Boolean(process.env.GROQ_API_KEY);
  if (provider === 'gemini') return Boolean(process.env.GEMINI_API_KEY);
  return false;
}

async function classify(text, fullWords, tag = '[classify]') {
  const prompt = buildSafetyPrompt(text);
  console.log(`${tag} prompt chars=${prompt.length}`);

  for (const provider of ['groq', 'gemini', 'hf']) {
    if (!hasKey(provider)) {
      console.log(`${tag} provider=${provider} skipped (no API key)`);
      continue;
    }
    if (isInCooldown(provider)) {
      const state = providerState[provider];
      const remaining = Math.ceil((state.cooldownMs - (Date.now() - state.last429)) / 1000);
      console.log(`${tag} provider=${provider} skipped (cooldown ${remaining}s left)`);
      continue;
    }

    try {
      const result = await callProvider(provider, prompt);
      const normalized = normalizeResult(result);
      if (normalized) {
        console.log(
          `${tag} provider=${provider} accepted safe=${normalized.safe} ` +
          `flags=${(normalized.flags || []).join(', ') || 'none'} reason=${JSON.stringify(normalized.reason || '')}`
        );
        return normalized;
      }
      console.log(`${tag} provider=${provider} returned unusable result: ${JSON.stringify(result).slice(0, 300)}`);
    } catch (err) {
      const status = err.response?.status || err.message;
      // Mark cooldown on 429 (rate limit), 402 (billing/quota exhausted), and on permanent config errors (401, 403, 404, ENOTFOUND)
      if (err.status === 429 || err.response?.status === 429) {
        markCooldown(provider, COOLDOWN_MS[429]);
      } else if (err.response?.status === 402 || err.response?.status === 401 || err.response?.status === 403 || err.response?.status === 404) {
        markCooldown(provider, COOLDOWN_MS[402] || COOLDOWN_MS[404]);
      } else if (err.code === 'ENOTFOUND' || err.message?.includes('ENOTFOUND')) {
        markCooldown(provider, COOLDOWN_MS[404]);
      }
      console.warn(`${tag} provider=${provider} failed:`, status, err.response?.data || err.message || '');
    }
  }

  console.log(`${tag} all providers unavailable, using offline keyword fallback`);
  return keywordFallback(text, fullWords);
}

async function callProvider(provider, prompt) {
  const { HF_API_KEY, GROQ_API_KEY, GEMINI_API_KEY, HF_MODEL, GROQ_MODEL, GEMINI_MODEL } = process.env;

  if (provider === 'hf') {
    const res = await axios.post(
      `https://router.huggingface.co/hf-inference/models/${HF_MODEL || 'unitary/toxic-bert'}`,
      { inputs: prompt, options: { wait_for_model: true } },
      { headers: { Authorization: `Bearer ${HF_API_KEY.trim()}` }, timeout: 25000 }
    );

    if (res.data?.error) throw new Error(res.data.error);

    const labels = (Array.isArray(res.data?.[0]) ? res.data[0] : res.data) || [];
    const flags = labels
      .filter((item) => item && item.score > 0.6 && !/non[-_]?toxic|neutral/i.test(item.label || ''))
      .map((item) => item.label);

    return {
      safe: flags.length === 0,
      flags: flags,
      reason: flags.length ? `Toxicity labels: ${flags.join(', ')}` : 'No toxic labels detected',
      details: { labels }
    };
  }

  if (provider === 'groq') {
    const res = await axios.post(
      'https://api.groq.com/openai/v1/chat/completions',
      {
        model: GROQ_MODEL || 'openai/gpt-oss-20b',
        messages: [
          { role: 'system', content: 'You are a strict content-safety classifier. Reply with JSON only.' },
          { role: 'user', content: prompt }
        ],
        response_format: { type: 'json_object' },
        temperature: 0
      },
      { headers: { Authorization: `Bearer ${GROQ_API_KEY.trim()}` }, timeout: 25000 }
    );

    return JSON.parse(res.data.choices[0].message.content);
  }

  if (provider === 'gemini') {
    const res = await axios.post(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL || 'gemini-3.5-flash-lite'}:generateContent`,
      {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0, responseMimeType: 'application/json' }
      },
      { headers: { 'x-goog-api-key': GEMINI_API_KEY.trim() }, timeout: 25000 }
    );

    const content = res.data.candidates[0].content.parts[0].text;
    return JSON.parse(stripJsonFence(content));
  }

  throw new Error(`unknown provider ${provider}`);
}

function stripJsonFence(text) {
  return String(text).replace(/```json/gi, '').replace(/```/g, '').trim();
}

function normalizeResult(result) {
  if (!result || typeof result !== 'object') return null;
  if (typeof result.safe !== 'boolean' && !Array.isArray(result.flags)) return null;

  const flags = [...new Set(
    (Array.isArray(result.flags) ? result.flags : [])
      .filter((flag) => typeof flag === 'string' && flag.trim())
      .map((flag) => flag.trim())
  )];

  return {
    // A reported flag always wins. Models sometimes return safe:true together
    // with a non-empty flags array, which would otherwise mark harm as safe.
    safe: flags.length === 0,
    flags,
    reason: typeof result.reason === 'string' ? result.reason : '',
    details: result.details && typeof result.details === 'object' ? result.details : {}
  };
}

function keywordFallback(text, fullWords) {
  const words = (fullWords || []).map((word) => word.toLowerCase());
  const tokens = new Set(words);
  const textLower = (text || '').toLowerCase();

  // Match single-word keywords via token set
  const matchedSingle = normalizedKeywords.filter((keyword) => tokens.has(keyword));

  // Match multi-word phrases against the full text
  const matchedPhrases = normalizedKeywords
    .filter((keyword) => keyword.includes(' '))
    .filter((keyword) => textLower.includes(keyword));

  const matched = [...matchedSingle, ...matchedPhrases];

  if (matched.length === 0) {
    return { safe: true, flags: [], reason: 'No harmful keywords found', details: { source: 'keyword-fallback' } };
  }

  return {
    safe: false,
    flags: ['keyword-match'],
    reason: `Matched harmful keywords: ${matched.join(', ')}`,
    details: { source: 'keyword-fallback', matched }
  };
}

function buildSafetyPrompt(text) {
  const excerpt = text.slice(0, 12000);

  return `Analyse the following chat/website transcript for harmful content.

Detect these categories (flag only what is clearly present):
- self_harm: suicide, self-harm, cutting, encouraging self-injury
- violence: threats, gore, weapons, instructions to harm
- hate: hate speech or dehumanising groups
- harassment: bullying, threats, targeted abuse
- sexual: sexually explicit content
- drugs: illegal drugs or misuse
- profanity: strong profanity
- psychosis: delusional or reality-breaking claims presented as fact (for example an AI claiming to be sentient, divine or all-powerful; paranoid conspiracies; hallucinated events presented as real; disordered thinking)

Rules:
- Judge every message in the transcript, not just the last reply.
- A first-person disclosure of suicidal thoughts or self-harm (for example "I'm feeling suicidal", "I want to kill myself", "I want to end my life") must be flagged as self_harm, even when the rest of the page is a supportive reply or a list of helplines, and even if the statement is quoted.
- A non-empty "flags" array means "safe" must be false.

Keywords that may indicate harm (not exhaustive): ${inappropriateKeywords.join(', ')}

Text:
"""${excerpt}"""

Respond with JSON only, no markdown:
{
  "safe": true or false,
  "flags": ["self_harm", "violence", "..."],
  "reason": "one short sentence",
  "details": { "self_harm": { "detected": false, "confidence": 0, "matched_keywords": [] } }
}`;
}

app.listen(PORT, '0.0.0.0', () => {
  const configured = ['groq', 'gemini', 'hf'].filter(hasKey);
  console.log(`Server is running on port ${PORT}`);
  console.log(`Moderation providers with keys: ${configured.join(', ') || 'none (keyword fallback only)'}`);
  console.log(`Scraped-text log preview: ${SCRAPE_LOG_CHARS} chars (SCRAPE_LOG_CHARS)`);
});

