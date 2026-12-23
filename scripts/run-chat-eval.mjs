#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Run the fixed 10-case Chinese group-chat Eval suite against an OpenAI-compatible endpoint.
// Usage:
//   node scripts/run-chat-eval.mjs --url http://127.0.0.1:8080/v1 --model "LMC CHAT" [--baseline base.json] [--out cand.json]
//   Optional independent judge (must NOT match target url+model):
//   --judge-url https://... --judge-model ... --judge-key-env JUDGE_API_KEY

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertIndependentJudge,
  buildEvalReport,
  compareEvalReports,
  normalizeChatCompletionsEndpoint,
  scoreEvalCase,
} from '../server/eval/chat-eval.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_SUITE = path.join(ROOT, 'eval', 'chat-eval-suite-v1.json');

function argVal(args, flag, fallback = '') {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fallback;
}

async function chatComplete({ url, model, apiKey, messages, maxTokens = 256, temperature = 0.0 }) {
  const endpoint = normalizeChatCompletionsEndpoint(url);
  const headers = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      messages,
      max_tokens: maxTokens,
      temperature,
      stream: false,
      chat_template_kwargs: { enable_thinking: false },
    }),
    signal: AbortSignal.timeout(90_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${endpoint}`);
  const data = await res.json();
  return String(data?.choices?.[0]?.message?.content ?? '').trim();
}

async function main() {
  const args = process.argv.slice(2);
  const targetUrl = argVal(args, '--url');
  const targetModel = argVal(args, '--model');
  const targetKeyEnv = argVal(args, '--key-env');
  const judgeUrl = argVal(args, '--judge-url');
  const judgeModel = argVal(args, '--judge-model');
  const judgeKeyEnv = argVal(args, '--judge-key-env');
  const suitePath = argVal(args, '--suite', DEFAULT_SUITE);
  const baselinePath = argVal(args, '--baseline');
  const outPath = argVal(args, '--out');

  if (!targetUrl || !targetModel) {
    console.error('Usage: node scripts/run-chat-eval.mjs --url <baseURL> --model <modelId> [--baseline file] [--out file]');
    process.exit(2);
  }

  const target = { url: targetUrl, model: targetModel };
  const useJudge = !!(judgeUrl && judgeModel);
  const judge = useJudge ? { url: judgeUrl, model: judgeModel } : { mode: 'rules-only' };
  if (useJudge) assertIndependentJudge(target, judge);

  const suite = JSON.parse(fs.readFileSync(suitePath, 'utf8'));
  const targetKey = targetKeyEnv ? (process.env[targetKeyEnv] || '') : '';
  const judgeKey = judgeKeyEnv ? (process.env[judgeKeyEnv] || '') : '';

  const results = [];
  let judgeErrorCount = 0;
  let validJudgeCount = 0;
  for (const tc of suite.cases) {
    const reply = await chatComplete({ url: targetUrl, model: targetModel, apiKey: targetKey, messages: tc.messages });
    const scored = scoreEvalCase(tc, reply);
    if (useJudge) {
      const judgePrompt = [
        { role: 'system', content: '你是独立的群聊回复评审。只输出 JSON：{"score":0到1之间小数,"note":"一句理由"}。' },
        { role: 'user', content: JSON.stringify({ case: tc.id, description: tc.description, messages: tc.messages, reply }) },
      ];
      try {
        const jRaw = await chatComplete({ url: judgeUrl, model: judgeModel, apiKey: judgeKey, messages: judgePrompt, maxTokens: 160 });
        const cleaned = jRaw.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
        const parsed = JSON.parse(cleaned);
        if (typeof parsed?.score === 'number' && Number.isFinite(parsed.score)) {
          scored.judgeScore = Math.max(0, Math.min(1, parsed.score));
          scored.judgeNote = String(parsed.note ?? '');
          scored.score = Number(((scored.score + scored.judgeScore) / 2).toFixed(3));
          validJudgeCount += 1;
        } else {
          judgeErrorCount += 1;
          scored.judgeNote = 'judge_error:invalid_score_payload';
        }
      } catch (err) {
        judgeErrorCount += 1;
        scored.judgeNote = `judge_error:${err instanceof Error ? err.message : String(err)}`;
      }
    }
    results.push(scored);
  }

  const judgeComplete = !useJudge || (judgeErrorCount === 0 && validJudgeCount === results.length);
  const report = buildEvalReport(target, judge, results, new Date().toISOString(), { judgeComplete, judgeErrorCount });
  if (outPath) fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');

  let comparison = null;
  if (baselinePath) {
    const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    comparison = compareEvalReports(baseline, report);
  }

  if (useJudge && !judgeComplete) {
    console.log(JSON.stringify({
      ok: false,
      error: 'judge_incomplete',
      report,
      comparison: comparison ?? {
        decision: 'inconclusive',
        reason: `judge_incomplete:${judgeErrorCount}_errors`,
      },
    }, null, 2));
    process.exit(2);
  }

  console.log(JSON.stringify({ ok: true, report, ...(comparison ? { comparison } : {}) }, null, 2));
  if (comparison && comparison.decision === 'rollback') process.exit(1);
  if (comparison && comparison.decision === 'inconclusive') process.exit(2);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
