// SPDX-License-Identifier: Apache-2.0
//
// 转写（流程层）：没有文本的片段，环境有 automatic-speech-recognition 就转写补上文本（语言也记下）；没有就跳过。
// 转写不出文本的（出错、被拦下、转出来是空的，或者环境没有转写能力）一律空着保留：这一段照常做成参考，清单里 text 是 ""（protocol/FORMAT.md「4.4」，允许空串），
// 配音的环境自己识别（models/scene3.md「Reference text」）。没有文本不是淘汰的理由，这一步不记 unused。
// 台本念出来的段（textSource 'script'，文字是台本，lib/make-pack-input.mjs 定的）有文本，不转写。
//   @capability automatic-speech-recognition  签名见 vocab/capability-signatures.md
//
//   hasWords(text)                          这段文字里有没有一个词（lib/fidelity.mjs 的 tokenizeTranscript：中文按字、英文按词）；一个词都没有，就是「没有文本」
//   transcribe(env, items, { concurrency, wait }) 转写，返回这一步的情况（steps.transcription）：
//                                             { status: 'not_needed' }（没有要转写的）、
//                                             { status: 'skipped', capability, reason: 'capability_missing', segments }（环境没有转写能力，segments 是这些没有文本的段数，都空着保留）、
//                                             { status: 'done', capability, transcribed, empty, failed, blocked, retried, models, kept }：
//                                               transcribed 是转出了字的段数；empty 是转出来没有字的段数；failed 是转写出错、空着保留的段数；blocked 是被服务商拦下、空着保留的段数；
//                                               retried 是这一步为暂时出错多调了几次（照暂时出错报的被拦下也算在内；0 就是一次也没重试）；
//                                               kept 是没转出文字、空着保留的段：[{ id, reason, details? }]，reason 是 transcription_failed、transcription_blocked、transcription_empty 之一，报告里照此写明
//   settleText(items)                       转写以后，给每个还能用的片段定文本是哪来的（textSource）；没有文字的段文本定为 ""（不淘汰）
//
// 暂时出错的段在这一步里自己再试：每段最多转写 3 次，等 5 秒、15 秒（规则的正本是 lib/call-attempts.mjs，挑默认段、标提示标注、命令行和调用方用的是同一份）；
// 最多多调几次在规划里（plan.extraCalls，lib/make-pack-plan.mjs），花钱之前已经说清楚。`wait` 是等待函数（makePack 的 options.retryWait），不给就真的等。
//
// 读条目的：unused、previous、text、givenLanguage（素材给的语言：知道就交给转写）；写条目的：text、textSource（'caller' 调用方给的、'script' 台本念出来的（输入时就定了）、'transcription' 转写来的、'previous' 上一版带来的）、
// transcribedLanguage（转写报的语言，整理成清单的写法）。上一版带过来的段不转写。不写 unused：转写不出文字的段照常用（见文件头）。
//
// 抛出的错误：
//   调用方中止（AbortError）、凭据被拒（HTTP 401，或者 details.halted：lib/capability-calls.mjs 的 keepsThrowing）原样往上抛：整次停下，不是一段的事。
//   环境认不了这种语言（capability_input_invalid）也原样往上抛：每一段都会这样，不是一段的事，也不让它白花听者的钱。
//   其余的错（转写暂时出错试满了次数、被拦下、返回的形状不对……）都记在这一段上，段空着保留，别的段照做。
//
// 模块约定见 protocol/README.md：只用平台自带的 API，浏览器和 Node 都能跑。
import { hasCapability, requireCapability } from '../protocol/lib/env.mjs';
import { isVoicePackError } from '../protocol/lib/errors.mjs';
import { normalizeLanguage } from './line-hints.mjs';
import { tokenizeTranscript } from './fidelity.mjs';
import { summarizeError, badResult, pool, isProviderBlocked, keepsThrowing } from './capability-calls.mjs';
import { callWithRetries } from './call-attempts.mjs';

const ASR = 'automatic-speech-recognition';

export const hasWords = (text) => tokenizeTranscript(text).length > 0;

/** 转写：没有文本的片段，环境有 automatic-speech-recognition 就转写补上文本（语言也记下）；没有就跳过，这些段空着保留。上一版带过来的段不转写。暂时出错的段按 lib/call-attempts.mjs 的规则再试。 */
export async function transcribe(env, items, { concurrency, wait }) {
  const todo = items.filter((item) => item.unused === undefined && item.previous === undefined && !hasWords(item.text));
  if (todo.length === 0) return { status: 'not_needed' };
  if (!hasCapability(env, ASR)) return { status: 'skipped', capability: ASR, reason: 'capability_missing', segments: todo.length };
  const recognize = requireCapability(env, ASR);
  const step = { status: 'done', capability: ASR, transcribed: 0, empty: 0, failed: 0, blocked: 0, retried: 0, models: [], kept: [] };
  await pool(todo, concurrency, async (item) => {
    // 片段的语言知道（素材给的：片段自己的 language，或 input.language 给的默认）就告诉转写；不知道就不带这个键（规则的正本：vocab/capability-signatures.md 的转写一节）
    let calls = 0;
    const ask = () => {
      calls += 1;
      return recognize({ audio: item.audio, ...(item.givenLanguage ? { language: item.givenLanguage } : {}) });
    };
    let outcome;
    try {
      outcome = await callWithRetries(ask, { wait }); // 暂时出错就再试，试满了返回 { error, attempts }
    } catch (error) {
      if (keepsThrowing(error) || isVoicePackError(error, 'capability_input_invalid')) throw error;
      outcome = { error, attempts: calls }; // 不可重试的错：这一段空着保留
    }
    step.retried += calls - 1;
    if (!('error' in outcome) && (outcome.result === null || typeof outcome.result !== 'object' || typeof outcome.result.text !== 'string')) {
      outcome = { error: badResult('automatic-speech-recognition', 'must return { text: string, language?: string, model?: string }'), attempts: calls };
    }
    if ('error' in outcome) {
      // 这一段空着保留，别的段照做。被拦下的（provider_blocked 这个码，或者问满了次数、最后一次照暂时出错报的是被拦下）记成 transcription_blocked，别的记成 transcription_failed（见文件头）
      const blocked = isProviderBlocked(outcome.error);
      if (blocked) step.blocked += 1;
      else step.failed += 1;
      step.kept.push({ id: item.id, reason: blocked ? 'transcription_blocked' : 'transcription_failed', details: { error: summarizeError(outcome.error), attempts: outcome.attempts } });
      return;
    }
    const { result } = outcome;
    if (typeof result.model === 'string' && !step.models.includes(result.model)) step.models.push(result.model);
    item.transcribedLanguage = normalizeLanguage(result.language);
    const text = result.text.trim();
    if (!hasWords(text)) {
      step.empty += 1;
      step.kept.push({ id: item.id, reason: 'transcription_empty' });
      return;
    }
    item.text = text;
    item.textSource = 'transcription';
    step.transcribed += 1;
  });
  return step;
}

/** 转写以后：每个还能用的片段，文本是上一版带来的、调用方给的，还是转写来的；没有文字的（没给、转不出来）文本定为 ""，照常用，不淘汰。 */
export function settleText(items) {
  for (const item of items) {
    if (item.unused !== undefined) continue;
    if (item.previous !== undefined) {
      item.textSource = 'previous';
      continue;
    }
    if (hasWords(item.text)) item.textSource ??= 'caller';
    else item.text = '';
  }
}
