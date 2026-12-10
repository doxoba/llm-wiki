// Similarity service for the AI wiki: keeps a small multilingual embedding model
// (intfloat/multilingual-e5-small via transformers.js, int8, ~130 MB, MIT) loaded, so a
// question costs ~10 ms instead of a cold model load. Runs inside the live recorder
// (live-archiver.mjs) and listens on 127.0.0.1 only.
//
//   POST /semantic {q, ids?}  ->  { top: [{id, cos, z}], byId: {id: z}, coverage }
//        z = how far a passage's similarity stands out from all passages for this question
//   GET  /health              ->  { ok, passages, vectors }
//
// Vectors are cached per passage content hash in ~/.agents/state/wiki-rag-vectors.json and
// computed in the background when wiki pages change; until then those passages are skipped.

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadIndex } from '../wiki-rag.mjs';

const HUB = path.join(os.homedir(), '.agents');
const VECTORS = path.join(HUB, 'state', 'wiki-rag-vectors.json');
const INFO = path.join(HUB, 'state', 'wiki-rag-service.json');
const MODEL = 'Xenova/multilingual-e5-small';
export const PORT = Number(process.env.AI_WIKI_RAG_PORT) || 47391;

let extractor = null;
let vectors = new Map();          // id -> Float32Array (normalized)
let embedding = false;
let lastIndexBuilt = 0;

async function model() {
  if (extractor) return extractor;
  const { pipeline, env } = await import('@huggingface/transformers');
  env.cacheDir = path.join(HUB, 'rag', 'models');
  extractor = await pipeline('feature-extraction', MODEL, { dtype: 'q8' });
  return extractor;
}
async function embed(texts) {
  const ex = await model();
  const out = await ex(texts, { pooling: 'mean', normalize: true });
  return out.tolist().map((v) => Float32Array.from(v));
}

function loadVectors() {
  try {
    const j = JSON.parse(fs.readFileSync(VECTORS, 'utf8'));
    if (j.model === MODEL) vectors = new Map(Object.entries(j.v).map(([k, a]) => [k, Float32Array.from(a)]));
  } catch { /* none yet */ }
}
function saveVectors(liveIds) {
  const v = {};
  for (const id of liveIds) if (vectors.has(id)) v[id] = Array.from(vectors.get(id), (x) => Math.round(x * 1e5) / 1e5);
  fs.writeFileSync(VECTORS + '.tmp', JSON.stringify({ model: MODEL, v }));
  fs.renameSync(VECTORS + '.tmp', VECTORS);
}

/** Embed passages that have no vector yet (new or edited wiki text). */
async function refresh(log) {
  if (embedding) return;
  const idx = loadIndex();
  if (idx.built === lastIndexBuilt && idx.docs.every((d) => vectors.has(d.id))) return;
  embedding = true;
  try {
    const missing = idx.docs.filter((d) => !vectors.has(d.id));
    for (let i = 0; i < missing.length; i += 16) {
      const batch = missing.slice(i, i + 16);
      const vecs = await embed(batch.map((d) => `passage: ${d.title} › ${d.heading}\n${d.text.slice(0, 900)}`));
      batch.forEach((d, k) => vectors.set(d.id, vecs[k]));
    }
    lastIndexBuilt = idx.built;
    saveVectors(idx.docs.map((d) => d.id));
    if (missing.length) log?.(`rag: embedded ${missing.length} passage(s), ${vectors.size} total`);
  } finally {
    embedding = false;
  }
}

async function semantic(q, ids = []) {
  const idx = loadIndex();
  const live = idx.docs.filter((d) => vectors.has(d.id));
  if (!live.length) return { top: [], byId: {}, coverage: 0 };
  const [qv] = await embed([`query: ${q}`]);
  const sims = live.map((d) => { const v = vectors.get(d.id); let s = 0; for (let k = 0; k < v.length; k++) s += v[k] * qv[k]; return [d.id, s]; });
  const vals = sims.map((x) => x[1]);
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
  const sd = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length) || 1;
  const z = (s) => (s - mean) / sd;
  const byId = {};
  for (const [id, s] of sims) if (ids.includes(id)) byId[id] = z(s);
  const top = sims.sort((a, b) => b[1] - a[1]).slice(0, 12).map(([id, s]) => ({ id, cos: s, z: z(s) }));
  return { top, byId, coverage: live.length / idx.docs.length };
}

export async function start(log = () => {}) {
  loadVectors();
  const server = http.createServer(async (req, res) => {
    const reply = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    try {
      if (req.method === 'GET' && req.url === '/health') {
        const idx = loadIndex();
        return reply(200, { ok: true, passages: idx.docs.length, vectors: idx.docs.filter((d) => vectors.has(d.id)).length, model: MODEL });
      }
      if (req.method === 'POST' && req.url === '/semantic') {
        let body = '';
        for await (const c of req) { body += c; if (body.length > 64_000) throw new Error('too large'); }
        const { q, ids } = JSON.parse(body || '{}');
        void refresh(log);                 // pick up wiki changes in the background
        return reply(200, await semantic(String(q || '').slice(0, 2000), Array.isArray(ids) ? ids : []));
      }
      reply(404, { error: 'not found' });
    } catch (err) {
      reply(500, { error: String(err.message || err) });
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(PORT, '127.0.0.1', resolve); });
  fs.writeFileSync(INFO, JSON.stringify({ pid: process.pid, port: PORT, started: new Date().toISOString() }));
  log(`rag: listening on 127.0.0.1:${PORT}`);
  await model();
  await refresh(log);
  setInterval(() => void refresh(log), 5 * 60_000);   // catch wiki edits even with no questions
  return server;
}
