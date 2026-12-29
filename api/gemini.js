// Vercel Serverless Function — Fast Rotating Multi-Key + Multi-Model Gemini Proxy
// Reads GEMINI_KEYS (comma/newline separated) or GEMINI_API_KEY from Vercel Environment Variables.

const deadKeys = new Set();
let keyCursor = 0;

function getServerKeys() {
  const combined = [
    process.env.GEMINI_KEYS || '',
    process.env.GEMINI_API_KEY || ''
  ].join('\n');
  return Array.from(new Set(
    combined
      .split(/[\r\n,;]+/)
      .map(s => s.trim())
      .filter(Boolean)
  ));
}

module.exports = async function handler(req, res) {
  const allKeys = getServerKeys();
  const liveKeys = allKeys.filter(k => !deadKeys.has(k));

  if (req.method === 'GET') {
    return res.status(200).json({ configured: liveKeys.length > 0, count: liveKeys.length });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  if (!liveKeys.length) {
    return res.status(503).json({
      code: 'NO_SERVER_KEYS',
      error: 'No valid Gemini API keys configured on server.'
    });
  }

  const { model, models, parts, useJsonMime = true } = req.body || {};
  if (!Array.isArray(parts) || !parts.length) {
    return res.status(400).json({ error: 'Missing parts payload' });
  }

  const modelList = Array.isArray(models) && models.length
    ? models
    : [model || 'gemini-3-flash-preview'];

  const startTime = Date.now();
  const BUDGET_MS = 9300;
  let lastStatus = 502;
  let lastError = 'Voice service busy';

  for (const m of modelList) {
    if (Date.now() - startTime > BUDGET_MS) break;

    const generationConfig = { temperature: 0.1 };
    const mStr = String(m);
    if (useJsonMime && !mStr.startsWith('gemma')) {
      generationConfig.responseMimeType = 'application/json';
    }
    if (mStr.startsWith('gemini-2.5')) {
      generationConfig.thinkingConfig = { thinkingBudget: 0 };
    } else if (mStr.startsWith('gemini-3')) {
      generationConfig.thinkingConfig = { thinkingLevel: 'MINIMAL' };
    }

    const activePool = allKeys.filter(k => !deadKeys.has(k));
    const maxAttempts = Math.min(3, activePool.length);

    for (let i = 0; i < maxAttempts; i++) {
      if (Date.now() - startTime > BUDGET_MS) break;
      const apiKey = activePool[(keyCursor + i) % activePool.length];
      keyCursor = (keyCursor + 1) % activePool.length;

      const remainingMs = Math.max(3500, Math.min(8200, BUDGET_MS - (Date.now() - startTime)));
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent?key=${encodeURIComponent(apiKey)}`;

      try {
        const upstream = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(remainingMs),
          body: JSON.stringify({ contents: [{ parts }], generationConfig })
        });

        if (!upstream.ok) {
          lastStatus = upstream.status;
          lastError = (await upstream.text().catch(() => '')).slice(0, 180) || `HTTP ${upstream.status}`;
          if (upstream.status === 401 || upstream.status === 403) {
            deadKeys.add(apiKey);
            continue;
          }
          if (upstream.status === 404 || upstream.status === 400) break;
          continue;
        }

        const data = await upstream.json();
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        if (!text) {
          lastStatus = 502;
          lastError = 'Empty AI response';
          continue;
        }
        return res.status(200).json({ text });
      } catch (err) {
        lastError = err?.message || 'Upstream timeout';
      }
    }
  }

  return res.status(lastStatus).json({ error: lastError });
};
