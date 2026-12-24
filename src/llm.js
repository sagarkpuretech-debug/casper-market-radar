'use strict';
/**
 * Optional second pass. Scores the uncertain band: impact 0-100, direction,
 * the security actually affected, and the one-line sentence the bot speaks.
 * Rules-only is the fallback everywhere — a missing or broken key degrades
 * quality, never function.
 */
const https = require('https');

function postJson(host, pathname, headers, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = https.request(
      {
        host,
        path: pathname,
        method: 'POST',
        timeout: 45000,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          ...headers
        }
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 300)}`));
          try {
            resolve(JSON.parse(text));
          } catch (e) {
            reject(new Error('bad JSON from provider'));
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

const SYSTEM = `You score Indian stock-market news for a desktop alert bot.

For each numbered item decide how much it moves the price of a listed Indian security.

Rules:
- Score 0-100. 0-30 = noise or already priced in. 31-60 = worth knowing. 61-80 = clearly material. 81-100 = major, trader would act.
- Pure government, policy or political news with no listed company and no clearly exposed listed sector scores 0.
- Opinion pieces, tip sheets, explainers, "top N stocks to buy" listicles and price-rate pages score 0-15.
- An exchange filing about earnings, orders, buybacks, pledges, M&A or management change is usually 55+.
- direction: "up", "down" or "unclear" for the named security.
- say: ONE spoken sentence, max 22 words, plain spoken English, no markdown, no "breaking". Name the company and the fact. This is read aloud, so write numbers the way a person says them.
- symbols: the NSE symbols actually affected, from the candidates given. Empty array if none.

Reply with JSON only: {"scores":[{"i":1,"impact":72,"direction":"up","symbols":["BEL"],"say":"Bharat Electronics won a two thousand one hundred crore defence order for radar systems."}]}`;

function buildPrompt(items) {
  return items
    .map((it, n) => {
      const cands = (it.securities || []).map((s) => s.symbol).join(', ') || 'none detected';
      return `${n + 1}. [${it.source}${it.kind === 'filing' ? ' / filing' : ''}] ${it.title}
   body: ${(it.summary || '').slice(0, 320)}
   candidate symbols: ${cands}`;
    })
    .join('\n\n');
}

function extractJson(text) {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const raw = fence ? fence[1] : text;
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end < 0) throw new Error('no JSON in model reply');
  return JSON.parse(raw.slice(start, end + 1));
}

class Llm {
  constructor(cfg) {
    this.cfg = cfg || {};
  }

  get enabled() {
    return this.cfg.provider && this.cfg.provider !== 'none' && !!this.cfg.apiKey;
  }

  async scoreBatch(items, config = {}) {
    if (!this.enabled || !items.length) {
      return items.map((i) => ({ ...i, impact: i.score, direction: null, llm: false }));
    }
    const batchSize = this.cfg.maxBatch || 12;
    const out = [];
    for (let i = 0; i < items.length; i += batchSize) {
      const slice = items.slice(i, i + batchSize);
      let parsed;
      try {
        parsed = await this.callProvider(slice);
      } catch (err) {
        slice.forEach((s) => out.push({ ...s, impact: s.score, direction: null, llm: false, llmError: err.message }));
        continue;
      }
      const byIndex = new Map((parsed.scores || []).map((r) => [Number(r.i), r]));
      slice.forEach((item, n) => {
        const r = byIndex.get(n + 1);
        if (!r) {
          out.push({ ...item, impact: item.score, direction: null, llm: false });
          return;
        }
        // Blend: the model judges materiality, the rules know recency,
        // source quality and watchlist priority. 70/30 to the model.
        const blended = Math.round(0.7 * Number(r.impact || 0) + 0.3 * item.score);
        out.push({
          ...item,
          impact: Math.max(0, Math.min(100, blended)),
          modelImpact: Number(r.impact || 0),
          direction: r.direction || 'unclear',
          say: typeof r.say === 'string' ? r.say.slice(0, 240) : null,
          symbols: Array.isArray(r.symbols) ? r.symbols : [],
          llm: true
        });
      });
    }
    return out;
  }

  async callProvider(slice) {
    const prompt = buildPrompt(slice);
    if (this.cfg.provider === 'anthropic') {
      const res = await postJson(
        'api.anthropic.com',
        '/v1/messages',
        { 'x-api-key': this.cfg.apiKey, 'anthropic-version': '2023-06-01' },
        {
          model: this.cfg.model || 'claude-haiku-4-5',
          max_tokens: 2000,
          system: SYSTEM,
          messages: [{ role: 'user', content: prompt }]
        }
      );
      const text = (res.content || []).map((c) => c.text || '').join('');
      return extractJson(text);
    }
    if (this.cfg.provider === 'openai') {
      const res = await postJson(
        'api.openai.com',
        '/v1/chat/completions',
        { Authorization: `Bearer ${this.cfg.apiKey}` },
        {
          model: this.cfg.model || 'gpt-4o-mini',
          max_tokens: 2000,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: SYSTEM },
            { role: 'user', content: prompt }
          ]
        }
      );
      return extractJson(res.choices[0].message.content);
    }
    throw new Error(`unknown provider ${this.cfg.provider}`);
  }

  async complete(sys, user, maxTokens = 500) {
    if (this.cfg.provider === 'anthropic') {
      const res = await postJson(
        'api.anthropic.com',
        '/v1/messages',
        { 'x-api-key': this.cfg.apiKey, 'anthropic-version': '2023-06-01' },
        { model: this.cfg.model || 'claude-haiku-4-5', max_tokens: maxTokens, system: sys, messages: [{ role: 'user', content: user }] }
      );
      return (res.content || []).map((c) => c.text || '').join('').trim();
    }
    const res = await postJson(
      'api.openai.com',
      '/v1/chat/completions',
      { Authorization: `Bearer ${this.cfg.apiKey}` },
      {
        model: this.cfg.model || 'gpt-4o-mini',
        max_tokens: maxTokens,
        messages: [
          { role: 'system', content: sys },
          { role: 'user', content: user }
        ]
      }
    );
    return res.choices[0].message.content.trim();
  }

  /** Free-form answer for the "ask it something" box. */
  async ask(question, context) {
    if (!this.enabled) {
      return 'I need an API key in Settings before I can answer questions. News alerts work without one.';
    }
    const sys =
      'You are a terse Indian-markets desk assistant speaking aloud. Answer in at most three spoken sentences. ' +
      'No markdown. If the context does not contain the answer, say so plainly rather than guessing. ' +
      'You are not a financial adviser; state facts, never recommendations to buy or sell.';
    const user = `Recent headlines I have collected:\n${context}\n\nQuestion: ${question}`;
    return this.complete(sys, user, 500);
  }

  /** Turn an NSE/BSE filing or alert into a crisp publisher-style news draft. */
  async draftNews(item, quote = null) {
    if (!this.enabled) return null;
    const sys =
      'You are an Indian financial news desk editor writing breaking stock news directly from an official exchange filing. ' +
      'Write factual, neutral, publication-ready copy with a crisp headline and 2 short paragraphs. ' +
      'Do not invent numbers or facts not present in the filing or quote. Never give buy/sell advice. ' +
      'Reply as JSON only: {"headline":"...","body":"..."}';
    const syms = (item.securities || []).map((s) => `${s.name} (${s.symbol})`).join(', ') || 'None';
    const qText = quote && !quote.error && quote.price != null ? `Live quote: ${quote.symbol} ₹${quote.price} (${quote.changePct ?? 0}%)` : 'No quote';
    const user = `Source: ${item.source}\nTitle: ${item.title}\nCompanies: ${syms}\n${qText}\nFiling Details:\n${item.summary || item.title}`;
    const raw = await this.complete(sys, user, 650);
    return extractJson(raw);
  }
}

module.exports = { Llm, SYSTEM, extractJson, buildPrompt };
