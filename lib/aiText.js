// lib/aiText.js — one entry point for the bot's text-AI commands.
//
// The website's /api/ai/chat races several free providers (DavidCyril models,
// Pollinations, DrexApp) and answers HTTP 200 with { response } when one wins.
// When every provider fails at the same moment it answers 502 — that is what
// "adcopy is not working" was: a single provider burst, relayed to the user as
// "AI request failed: Request failed with status code 502".
//
// So: three attempts against the site (with a growing pause), then Pollinations
// straight from the bot (text.pollinations.ai/{prompt}, keyless) as a last
// resort. Throws only when everything failed.
const axios = require("axios");

const SITE_URL = "https://www.mzazi.shop/api/ai/chat";
const POLLINATIONS = "https://text.pollinations.ai/";

async function ask(prompt, { timeout = 45000, attempts = 3, clean = false } = {}) {
  const q = String(prompt || "").trim();
  if (!q) throw new Error("empty prompt");

  const errors = [];

  // clean: the site answers as the MZAZI support assistant, which drags the
  // company blurb into anything it writes. For generative asks (ad copy,
  // captions) Pollinations goes first; the site stays as the fallback.
  const pollinations = async () => {
    const { data } = await axios.get(POLLINATIONS + encodeURIComponent(q), { timeout: 30000 });
    const out = typeof data === "string" ? data : data && (data.response || data.text || "");
    return out && String(out).trim() ? String(out).trim() : "";
  };

  if (clean) {
    try {
      const out = await pollinations();
      if (out) return out;
      errors.push("pollinations: empty response");
    } catch (e) {
      errors.push(`pollinations: ${e.message || e}`);
    }
  }

  for (let i = 0; i < attempts; i++) {
    try {
      const { data } = await axios.post(
        SITE_URL,
        { question: q },
        { timeout, headers: { "Content-Type": "application/json", Accept: "application/json" } }
      );
      const out = data && data.response ? String(data.response).trim() : "";
      if (out) return out;
      errors.push(`site attempt ${i + 1}: empty response`);
    } catch (e) {
      const detail = e.response && e.response.data && e.response.data.error;
      errors.push(`site attempt ${i + 1}: ${detail || e.message || e}`);
    }
    if (i < attempts - 1) await new Promise((r) => setTimeout(r, 800 * (i + 1)));
  }

  if (!clean) {
    try {
      const out = await pollinations();
      if (out) return out;
      errors.push("pollinations: empty response");
    } catch (e) {
      errors.push(`pollinations: ${e.message || e}`);
    }
  }

  console.log("[AI] every provider failed — " + errors.join(" | "));
  throw new Error("AI providers unavailable");
}

module.exports = { ask };
