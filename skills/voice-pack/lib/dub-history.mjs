// SPDX-License-Identifier: Apache-2.0
//
// lib/dub-history.mjs — 配音的历史轮（lib/dub.mjs 第 5d 步）。
//
// 环境声明了 history-in-request（voice-cloning 收 history、返回带 url）时：因为放不下才切开的一块（unit.cutBefore 是 'scene'、'paragraph'、'sentence'），
// 它的请求多一个 history: [{ url, text }]——前一块的录音地址和发出去的文字，只带一轮；模型接着前一块的声音往下念。
// 这样的几块排成一串，一块做完才做下一块（前一块做成了才有地址）；串和串仍按并发数同时做。没声明的环境和没有这一步时一字不差。
// 多人同场（text-to-dialogue）的一场戏不带也不被带，记注意 history_not_carried（details: { units, earlier? }）。
// 前一块没做成、没有地址：这一块不带，记注意 history_missing（details: { units, earlier? }），不拦别的块。
// 记在 unit 上（dub.json）：recording: { url, text }（合成成了、环境返回了 url 才有）；history: { after }（带了历史轮的块；after 是前一块的编号，'earlier' 是 options.historyFrom 来的）。
// 选项：options.history 为 false（这一次不带、不串行）；options.historyFrom 为 null 或 [{ url, text }]（上一次配音最后一块的录音，带在头一块的请求里；命令行 --history-from 读上一次的 dub.json 给的）。
//   环境没声明的给了 historyFrom 也不带，注意 history_not_supported。
import { VoicePackError } from '../protocol/lib/errors.mjs';
import { hasCapability } from '../protocol/lib/env.mjs';
import { isScene } from './scene-in-request.mjs';

const CUTS = new Set(['scene', 'paragraph', 'sentence']);

/** options 里的历史轮选项：{ history, historyFrom }。 */
export function historyOptions({ history, historyFrom }) {
  if (history !== undefined && history !== false) throw new VoicePackError('dub_input_invalid', 'history must be false or omitted', { details: { field: 'history' } });
  return { history, historyFrom };
}

/** 这一块是不是因为放不下、从前一块切开的（只看切口）。 */
const cutForLength = (before, unit) => before !== undefined && CUTS.has(unit.cutBefore);

/** 这一块是不是接着前一块说的、能带前一块的录音：因为放不下才切开的，两块都是一个人说的一个请求，同一个包、同一段参考。 */
function continuesPrevious(before, unit) {
  return cutForLength(before, unit) && !isScene(before) && !isScene(unit) && before.pack === unit.pack && before.pick.segmentId === unit.pick.segmentId;
}

/**
 * 这一次配音的历史轮：规划好了（plan）、要做的块定了（settings 是 readOptions 的结果）以后问一次。
 * 返回 { on, groups(todo), carry(unit), record(unit, result, sent), notes() }。
 */
export function historyFor(env, plan, settings) {
  const declared = hasCapability(env, 'history-in-request');
  const on = declared && settings.history !== false;
  const missing = new Set(); // 该带可没带上的块的编号
  let earlierMissing = false; // --history-from 没带上：上一次最后一块没有可带的
  const scheduled = new Set(); // 这一次要做的块的编号
  if (settings.historyFrom !== undefined && settings.history !== false && !declared) {
    plan.notes.push({ code: 'history_not_supported', message: 'The environment does not take a history turn (it does not declare history-in-request), so the recording asked for with historyFrom is not sent: every piece is dubbed from the start.', details: { units: [0] } });
  }
  const before = (unit) => (on && continuesPrevious(plan.units[unit.index - 1], unit) ? plan.units[unit.index - 1] : null);
  return {
    on,
    /** 要做的块分成串：接着前一块的排在前一块后面，别的各自一串。 */
    groups(todo) {
      for (const unit of todo) scheduled.add(unit.index);
      const groups = [];
      for (const unit of todo) {
        const group = groups[groups.length - 1];
        if (group !== undefined && before(unit) === group[group.length - 1]) group.push(unit);
        else groups.push([unit]);
      }
      return groups;
    },
    /** 这一块要带的历史轮：{ turns, after }，没有就是 null（该带可没有的记下来，写进注意）。 */
    carry(unit) {
      if (!on || isScene(unit)) return null;
      const prior = before(unit);
      if (prior !== null) {
        if (prior.status === 'ok' && prior.recording !== undefined) return { turns: [{ url: prior.recording.url, text: prior.recording.text }], after: prior.index };
        missing.add(unit.index);
        return null;
      }
      if (unit.index === 0 && settings.historyFrom !== undefined) {
        if (settings.historyFrom !== null) return { turns: settings.historyFrom, after: 'earlier' };
        missing.add(unit.index);
        earlierMissing = true;
      }
      return null;
    },
    /** 合成成了：环境返回了录音地址的，记下地址和发出去的文字。 */
    record(unit, result, sent) {
      if (on && result.url) unit.recording = { url: result.url, text: sent };
    },
    /** 合成完以后的注意：一场戏没带的块，该带可没带上的块。 */
    notes() {
      const notes = [];
      const scenes = [...scheduled].filter((index) => on && index > 0 && cutForLength(plan.units[index - 1], plan.units[index]) && (isScene(plan.units[index]) || isScene(plan.units[index - 1]))).sort((a, b) => a - b);
      const earlierScene = on && scheduled.has(0) && settings.historyFrom !== undefined && isScene(plan.units[0]);
      if (scenes.length > 0 || earlierScene) {
        const units = earlierScene ? [0, ...scenes] : scenes;
        const parts = [];
        if (scenes.length > 0) parts.push(`piece(s) ${scenes.map((index) => index + 1).join(', ')} follow the piece before in the text, but one of the two is a scene with several speakers`);
        if (earlierScene) parts.push('the first piece is a scene with several speakers, so the recording asked for with historyFrom is not carried');
        notes.push({
          code: 'history_not_carried',
          message: `A scene with several speakers is one request for all of them and has no single recording to carry as a history turn, nor takes one: ${parts.join('; ')}. ${units.length === 1 ? 'It was' : 'They were'} dubbed from the start, with no history turn.`,
          details: { units, ...(earlierScene ? { earlier: true } : {}) },
        });
      }
      if (missing.size > 0) {
        const units = [...missing].sort((a, b) => a - b);
        const why = earlierMissing ? '; for the first piece, the last piece of the earlier dub has no recording to carry' : '';
        notes.push({
          code: 'history_missing',
          message: `Piece(s) ${units.map((index) => index + 1).join(', ')} should have carried the recording of what came before as a history turn, but it was not available (the piece before failed or was not dubbed, or the environment gave no address for it${why}), so ${units.length === 1 ? 'it was' : 'they were'} dubbed from the start. To carry it, dub the piece before again first (--only), then this one.`,
          details: { units, ...(earlierMissing ? { earlier: true } : {}) },
        });
      }
      return notes;
    },
  };
}
