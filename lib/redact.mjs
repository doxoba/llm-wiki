// Masks secret-looking strings before anything is written to the (synced) wiki.
// Shared by conversation-archive.mjs (raw layer) and wiki-ingest.mjs (LLM-written pages).
export const MASK = '[비밀값 가림]';

const PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bsk-(?:ant-|proj-|or-)?[A-Za-z0-9_-]{20,}/g,                  // Anthropic / OpenAI / OpenRouter
  /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,                                  // GitLab
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\bhf_[A-Za-z0-9]{30,}/g,                                       // Hugging Face
  /\bgsk_[A-Za-z0-9]{40,}/g,                                      // Groq
  /\bxai-[A-Za-z0-9]{40,}/g,                                      // xAI
  /\bpplx-[A-Za-z0-9]{40,}/g,                                     // Perplexity
  /\btvly-[A-Za-z0-9-]{24,}/g,                                    // Tavily
  /\br8_[A-Za-z0-9]{30,}/g,                                       // Replicate
  /\bfw_[A-Za-z0-9]{24,}/g,                                       // Fireworks
  /\bsk_(?:live|test)_[A-Za-z0-9]{20,}/g,                         // generic sk_live_/sk_test_
  /\bPMAK-[A-Za-z0-9]{24}-[A-Za-z0-9]{34}\b/g,                    // Postman
  /\bAKIA[0-9A-Z]{16}\b/g,                                        // AWS access key id
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,                              // Slack
  /\bAIza[0-9A-Za-z_-]{35}\b/g,                                   // Google API key
  /\bya29\.[A-Za-z0-9_-]{20,}/g,                                  // Google OAuth access token
  /\bGOCSPX-[A-Za-z0-9_-]{20,}/g,                                 // Google OAuth client secret
  /\b(?:pk|sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g,               // Stripe
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,   // JWT
];

const NAME = '(?:api[_-]?key|apikey|secret(?:[_-]?key)?|token|password|passwd|pwd|access[_-]?key(?:[_-]?id)?|client[_-]?secret|private[_-]?key|auth)';

export function redact(text) {
  let t = String(text);
  for (const re of PATTERNS) t = t.replace(re, MASK);
  // Authorization: Bearer <token>
  t = t.replace(/\b(Bearer\s+)[A-Za-z0-9._~+\/=-]{16,}/g, `$1${MASK}`);
  // scheme://user:password@host
  t = t.replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:@\/]+:)[^\s@\/]{3,}(@)/gi, `$1${MASK}$2`);
  // NAME=value, NAME: "value", DB_PASSWORD=..., AWS_SECRET_ACCESS_KEY=... (prefixes like DB_ allowed)
  const assign = new RegExp(`((?<![A-Za-z0-9])[A-Za-z0-9_]*?${NAME}["']?\\s*[:=]\\s*["']?)([^\\s"'\`,;<>]{8,})`, 'gi');
  // Leave references to where a secret comes from (env vars, placeholders) visible.
  t = t.replace(assign, (m, k, v) => (v.includes(MASK) || /^[$%<{(]|^(process\.env|os\.environ|os\.getenv|env\.|getenv|secrets\.)/i.test(v) ? m : k + MASK));
  return t;
}
