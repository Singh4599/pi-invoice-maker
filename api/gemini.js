// Vercel Serverless Function — Rotating Gemini Proxy
// Set GEMINI_KEYS (comma or newline separated) or GEMINI_API_KEY in Vercel -> Project Settings -> Environment Variables.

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
  const keys = getServerKeys();

  if (req.method === 'GET') {
    return res.status(200).json({ configured: keys.length > 0, count: keys.length });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  if (!keys.length) {
    return res.status(503).json({
      code: 'NO_SERVER_KEYS',
      error: 'No GEMINI_KEYS environment variable configured on Vercel.'
    });
  }

  const { model = 'gemini-2.5-flash', parts, useJsonMime = true } = req.body || {};
  if (!Array.isArray(parts) || !parts.length) {
    return res.status(400).json({ error: 'Missing parts payload' });
  }

  const generationConfig = { temperature: 0.1 };
  if (useJsonMime && !String(model).startsWith('gemma')) {
    generationConfig.responseMimeType = 'application/json';
  }

  let lastStatus = 502;
  let lastError = 'All server Gemini keys failed';

  for (const apiKey of keys) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    try {
      const upstream = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts }], generationConfig })
      });

      if (!upstream.ok) {
        lastStatus = upstream.status;
        lastError = (await upstream.text().catch(() => '')).slice(0, 180) || `HTTP ${upstream.status}`;
        if (upstream.status === 404 || upstream.status === 400) break;
        continue;
      }

      const data = await upstream.json();
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      if (!text) {
        lastStatus = 502;
        lastError = 'Empty response from AI';
        continue;
      }
      return res.status(200).json({ text });
    } catch (err) {
      lastError = err?.message || 'Network failure';
    }
  }

  return res.status(lastStatus).json({ error: `AI API (${lastStatus}): ${lastError}` });
}
