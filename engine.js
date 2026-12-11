/* =========================================================
   小丑牌 · JOKER — 引擎（RNG / 状态 / 存档 / 牌型判定 / 计分 / 卡包 / 统计）
   不直接操作 DOM；loadGame/newGame 等在启动后才会调用 ui 层函数。
   ========================================================= */
"use strict";

/**
 * 核心数据结构（供编辑器 IntelliSense 使用）
 * @typedef {Object} Card
 * @property {string} suit  花色 ♠♥♣♦
 * @property {string} rank  点数 2-10/J/Q/K/A
 * @property {string} id    整局稳定的唯一 id（m0-m51）
 * @property {"bonus"|"mult"|"steel"|"gold"} [enh]  增强
 * @property {boolean} [isNew]  本次新抽（发牌动画用）
 *
 * @typedef {Object} JokerInst
 * @property {string} id    JOKER_DEFS 中的 id
 * @property {string} uid   实例唯一 id（DOM 定位用）
 * @property {number} [state]  成长类小丑的累计值
 * @property {"foil"|"holo"|"poly"} [ed]  版本
 *
 * @typedef {Object} ScoreStep
 * @property {"card"|"held"|"joker"} kind
 * @property {number} chips  该步骤后的筹码
 * @property {number} mult   该步骤后的倍率
 */

/* ---------- 可播种随机数 (mulberry32) ----------
   所有影响玩法的随机（洗牌 / Boss / 商店 / 小丑效果）走 rng()，
   纯视觉随机（彩带、倾斜）用 Math.random，不污染随机流。 */
let _rngState = 1;
function seedRNG(seed) { _rngState = seed >>> 0; }   // 0 是合法状态（mulberry32 首步即加常量），不得重映射到 1
function rng() {
  _rngState = (_rngState + 0x6D2B79F5) >>> 0;
  let t = _rngState;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
function rnd(arr) {
  if (!arr.length) throw new Error("rnd: empty pool");
  return arr[Math.floor(rng() * arr.length)];
}

/* 字符串 → uint32 种子 (djb2) */
function hashStr(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h;
}
/* 今日/每周挑战统一按 UTC 日期取种子：全球同一时刻同一局（v1.3.0 起今日挑战由本地日期改为 UTC）
   只允许 getUTC* 取值器——本地时区分量会让周界/日界前后不同时区玩家拿到不同种子（有测试强制） */
const todaySeed = (now = new Date()) => hashStr("joker-" + now.toISOString().slice(0, 10));

/* 每周挑战：ISO 周数哈希（全球同一周同一局，周界按 UTC 周一零点翻转） */
function weekSeed(now = new Date()) {
  const t = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));   // 该周的周四决定 ISO 年
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((t.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return hashStr(`joker-week-${t.getUTCFullYear()}-${week}`);
}

/* ---------- 游戏状态 ---------- */
/** @type {Record<string, any>} */
const G = {};

/* ---------- 跨局统计 / 图鉴（独立于单局存档） ---------- */
const STATS_KEY = "joker_stats_v1";
function loadStats() {
  try {
    const s = JSON.parse(localStorage.getItem(STATS_KEY));
    if (!s || typeof s !== "object" || Array.isArray(s)) return {};
    // 形状兜底：数组字段非数组时归零，避免后续 .map/.includes 在坏档/导入码上抛错
    for (const f of ["history", "achievements", "seenJokers", "seenConsumables", "seenVouchers"])
      if (s[f] !== undefined && !Array.isArray(s[f])) s[f] = [];
    if (!s.deckWins || typeof s.deckWins !== "object" || Array.isArray(s.deckWins)) s.deckWins = {};
    return s;
  } catch (e) { return {}; }
}
function saveStats(s) {
  try { localStorage.setItem(STATS_KEY, JSON.stringify(s)); } catch (e) { /* 忽略 */ }
}
/* 图鉴收录：seenJokers / seenConsumables(塔罗+幻灵) / seenVouchers */
function markSeen(field, ids) {
  if (!ids.length) return;
  const s = loadStats();
  s[field] = [...new Set([...(s[field] || []), ...ids])];
  saveStats(s);
  return s[field];
}
function markJokersSeen(ids) {
  const seen = markSeen("seenJokers", ids);
  if (seen && seen.length >= JOKER_DEFS.length) awardAchievement("collector");
}
function recordGameEnd(win) {
  const s = loadStats();
  s.games = (s.games || 0) + 1;
  if (win) {
    s.wins = (s.wins || 0) + 1;
    if (G.mode !== "quick") s.deckWins = { ...(s.deckWins || {}), [G.deckId || "classic"]: true };
    else s.deckWins = s.deckWins || {};
  }
  s.bestAnte = Math.max(s.bestAnte || 0, G.endless ? G.ante : Math.min(G.ante, runMaxAnte()));
  const reached = G.endless ? G.ante : Math.min(G.ante, runMaxAnte());
  s.bestByMode = { ...(s.bestByMode || {}), [G.mode || "normal"]: Math.max((s.bestByMode || {})[G.mode || "normal"] || 0, reached) };
  if (G.bestHand) s.bestScore = Math.max(s.bestScore || 0, G.bestHand.total);
  s.history = [{
    d: new Date().toLocaleDateString("sv"),
    seed: G.seed, ante: G.ante, win: !!win,
    endless: !!G.endless, deck: G.deckId || "classic", mode: G.mode || "normal",
  }, ...(s.history || [])].slice(0, 10);
  // v8: 开局时定格的标志（跨 UTC 午夜结束的挑战局不再漏记）
  if (G.isDaily) s.didDaily = true;
  if (G.isWeekly) s.didWeekly = true;
  saveStats(s);
  // 成就颁发放在 saveStats 之后（awardAchievement 内部自行读写 stats，避免快照互相覆盖）
  if (win && G.mode !== "quick") {
    // 通关/无尽成就只在标准与 Boss Rush 模式解锁（快速模式目标更低）
    awardAchievement("first_win");
    if (DECKS.every(d => s.deckWins[d.id])) awardAchievement("all_decks");
  }
  if (win && G.mode === "quick") awardAchievement("quick_win");
  if (win && G.mode === "boss_rush") awardAchievement("rush_win");
  if (G.ante >= 12 && G.mode !== "quick") awardAchievement("endless12");
  if (s.didDaily && s.didWeekly) awardAchievement("challenger");
}

/* ---------- 成就 ---------- */
function awardAchievement(id) {
  const s = loadStats();
  s.achievements = s.achievements || [];
  if (s.achievements.includes(id)) return false;
  s.achievements.push(id);
  saveStats(s);
  const def = ACHIEVEMENTS.find(a => a.id === id);
  if (def && typeof flashMessage === "function") {
    flashMessage(`🏆 ${S("achievement_unlocked")}: ${def.icon} ${L(def.name)}`);
  }
  return true;
}

/* ---------- 存档 ---------- */
const SAVE_KEY = "joker_save_v1";
const PARK_KEY = "joker_save_parked";

/* 开新局/挑战时搁置进行中的存档，结束后可一键恢复（单个搁置位，后开的覆盖先开的） */
function parkCurrentSave() {
  try {
    const cur = localStorage.getItem(SAVE_KEY);
    if (!cur) return false;
    localStorage.setItem(PARK_KEY, cur);
    localStorage.removeItem(SAVE_KEY);
    return true;
  } catch (e) { return false; }
}
function hasParkedSave() {
  try { return !!localStorage.getItem(PARK_KEY); } catch (e) { return false; }
}
function restoreParkedSave() {
  try {
    const p = localStorage.getItem(PARK_KEY);
    if (!p) return false;
    localStorage.setItem(SAVE_KEY, p);
    localStorage.removeItem(PARK_KEY);
    return loadGame();
  } catch (e) { return false; }
}

function saveGame() {
  if (G.state === "over") {
    try { localStorage.removeItem(SAVE_KEY); } catch (e) { /* 隐私模式等场景静默失败 */ }
    return;
  }
  // 计分动画期间一律跳过写档：此刻落盘会因 !G.scoring 条件丢掉 mid，
  // 覆盖 playHand 开头写入的反悔锁存档（v7），刷新将回滚整个盲注。
  // playHand 自己的那次存档发生在 scoring 置位之前且带 _pendingPlay，不受此拦截。
  if (G.state === "playing" && G.scoring && !G._pendingPlay) return;
  // 持有类成就的集中检查点（saveGame 在每次状态变化后都会调用）
  if (G.money >= 50) awardAchievement("rich");
  if (G.jokers?.some(j => JOKER_BY_ID.get(j.id)?.rarity === "legendary")) awardAchievement("legendary");
  try {
    const data = {
      v: SAVE_VERSION, ver: GAME_VERSION, nextUid: G.nextUid || 0,
      money: G.money, ante: G.ante, round: G.round,
      blindIndex: G.blindIndex, bossId: G.boss?.id,
      jokers: G.jokers.map(j => ({ id: j.id, uid: j.uid, state: j.state, ed: j.ed })),
      deckId: G.deckId, mode: G.mode,
      isDaily: G.isDaily, isWeekly: G.isWeekly,   // v8: 挑战身份开局定格，跨 UTC 午夜不漂移
      consumables: G.consumables.map(c => ({ id: c.id, uid: c.uid })),
      handLevels: G.handLevels, handPlayCounts: G.handPlayCounts,
      seed: G.seed, rngState: _rngState,
      masterDeck: G.masterDeck,
      handSize: G.handSize, bonusHands: G.bonusHands,
      bonusDiscards: G.bonusDiscards, freeReroll: G.freeReroll,
      seenBosses: G.seenBosses, endless: G.endless, bestHand: G.bestHand,
      vouchers: G.vouchers, maxJokers: G.maxJokers,
      maxConsumables: G.maxConsumables, interestCap: G.interestCap,
      pendingPack: G.pendingPack,
      voucherDiscount: G.voucherDiscount, investment: G.investment, doubleTag: G.doubleTag,
      soldCount: G.soldCount,
      state: G.state === "playing" ? "playing" : G.state === "shop" ? "shop" : G.state === "roundwon" ? "roundwon" : "other",
    };
    // 商店中存档：v6 起货架随档保存，刷新页面不再错过本次商店
    if (G.state === "shop" && Array.isArray(G.shopStock)) {
      data.shop = {
        stock: G.shopStock.map(i => ({ kind: i.kind, id: i.kind === "pack" ? i.def.kind : i.def.id, ed: i.ed || null, sold: !!i.sold })),
        rerollCost: G.rerollCost,
      };
    }
    // 结算屏存档：v7 起待收取奖励入档，刷新不再回滚重打赢下的那手
    if (G.state === "roundwon" && G._cashout) data.cashout = G._cashout;
    // 回合中存档：刷新后可从当前手牌继续
    if (G.state === "playing" && !G.scoring) {
      data.mid = {
        deck: G.deck, hand: G.hand,
        handsLeft: G.handsLeft, discardsLeft: G.discardsLeft,
        roundDiscards: G.roundDiscards || 0,
        roundScore: G.roundScore, target: G.target,
        curHandSize: G.curHandSize, maxHands: G.maxHands, maxDiscards: G.maxDiscards,
        sortMode: G.sortMode || "rank",
        disabledJokerUid: G.disabledJokerUid,
        pendingPlay: G._pendingPlay || null,
      };
    }
    localStorage.setItem(SAVE_KEY, JSON.stringify(data));
  } catch (e) { /* 隐私模式等场景静默失败 */ }
}

/* ---------- 存档消毒工具（导入码按敌意输入对待） ---------- */
const SAVE_VERSION = 9;   // v9: 新增 nextUid 字段；旧档（v2-v8）仍可读，高于此版本拒绝（防静默降级丢字段）
function saveNum(v, def, min, max) {
  const n = typeof v === "number" ? v : NaN;
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}
const saveInt = (v, def, min, max) => Math.floor(saveNum(v, def, min, max));

/* uid 生成：整局递增计数（随档保存）保唯一，同毫秒连发不碰撞；随机后缀仅防跨局猜测，不吃播种 RNG */
function newUid(prefix) {
  G.nextUid = (G.nextUid || 0) + 1;
  return prefix + G.nextUid.toString(36) + "-" + Math.random().toString(36).slice(2, 5);
}
/* 小丑/消耗品实例按白名单重建：未知 id 丢弃，state 只收有限数，ed 只收已知版本键，uid 非字符串则新生成 */
function sanitizeJokerInst(j) {
  if (!j || typeof j !== "object" || !JOKER_BY_ID.has(j.id)) return null;
  return {
    id: j.id,
    uid: typeof j.uid === "string" && j.uid ? j.uid : newUid("j"),
    ...(Number.isFinite(j.state) ? { state: j.state } : {}),
    ...(EDITIONS[j.ed] ? { ed: j.ed } : {}),
  };
}
function sanitizeConsumableInst(c) {
  if (!c || typeof c !== "object" || !consumableDef(c.id)) return null;
  return { id: c.id, uid: typeof c.uid === "string" && c.uid ? c.uid : newUid("t") };
}

/* 导入码/坏档防御：只接受形状合法的牌，且按白名单重建字段——
   rank/suit/enh/perm 会进 innerHTML 与计分，敌意"存档码"里的注入字段在此全部丢弃 */
function sanitizeCards(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter(c => c && SUITS.includes(c.suit) && RANK_VAL[c.rank] != null && typeof c.id === "string" && c.id.length <= 128)
    .map(c => ({
      suit: c.suit, rank: c.rank, id: c.id,
      ...(ENH[c.enh] ? { enh: c.enh } : {}),
      ...(typeof c.perm === "number" && Number.isFinite(c.perm) ? { perm: Math.min(10000, Math.max(-10000, c.perm)) } : {}),
    }));
}

function loadGame() {
  try {
    const raw = localStorage.getItem(SAVE_KEY);
    if (!raw) return false;
    const d = JSON.parse(raw);
    if (!d || typeof d !== "object" || !Number.isFinite(d.ante) || !Array.isArray(d.jokers)) return false;
    if (typeof d.v === "number" && d.v > SAVE_VERSION) return false;   // 高版本档交给对应版本客户端，拒绝静默降级
    newGameState();
    // uid 计数器：优先读档内 nextUid；缺失时按已有 uid 的计数后缀推导（旧档 v8- 兼容）
    G.nextUid = saveInt(d.nextUid, 0, 0, 1e9);
    if (!G.nextUid) for (const j of [...(Array.isArray(d.jokers) ? d.jokers : []), ...(Array.isArray(d.consumables) ? d.consumables : [])]) {
      const m = j && typeof j.uid === "string" && /^(\d+)-/.exec(j.uid.slice(1));
      if (m) G.nextUid = Math.max(G.nextUid, parseInt(m[1], 36));
    }
    if (Number.isFinite(d.seed)) G.seed = d.seed >>> 0;
    seedRNG(Number.isFinite(d.rngState) ? d.rngState >>> 0 : G.seed);
    G.money = saveNum(d.money, BALANCE.startMoney, 0, 1e12);
    G.ante = saveInt(d.ante, 1, 1, 100000);
    G.round = saveInt(d.round, 0, 0, 1e9);
    G.blindIndex = saveInt(d.blindIndex, 0, 0, 2);
    G.boss = BOSSES.find(b => b.id === d.bossId) || rnd(BOSSES);
    G.jokers = d.jokers.map(sanitizeJokerInst).filter(Boolean);
    G.consumables = (Array.isArray(d.consumables) ? d.consumables : []).map(sanitizeConsumableInst).filter(Boolean);
    // 牌型等级/计数：只接受已知牌型键的有限整数（坏档字符串值会让 handStats 产 NaN）
    if (d.handLevels && typeof d.handLevels === "object")
      for (const k of Object.keys(HAND_TYPES)) if (k in d.handLevels) G.handLevels[k] = saveInt(d.handLevels[k], 1, 1, 9999);
    G.handPlayCounts = {};
    if (d.handPlayCounts && typeof d.handPlayCounts === "object")
      for (const k of Object.keys(HAND_TYPES)) if (k in d.handPlayCounts) G.handPlayCounts[k] = saveInt(d.handPlayCounts[k], 0, 0, 1e9);
    // masterDeck 在档内出现时以清洗结果为准（含合法削空后的空牌库，不再被新局满库复活覆盖）
    if (Array.isArray(d.masterDeck)) G.masterDeck = sanitizeCards(d.masterDeck);
    G.handSize = saveInt(d.handSize, BALANCE.handSize, 1, 20);
    G.bonusHands = saveInt(d.bonusHands, 0, 0, 100);
    G.bonusDiscards = saveInt(d.bonusDiscards, 0, 0, 100);
    G.freeReroll = saveInt(d.freeReroll, 0, 0, 1000);
    G.seenBosses = Array.isArray(d.seenBosses) ? d.seenBosses.filter(id => BOSSES.some(b => b.id === id)) : [];
    G.endless = !!d.endless;
    G.bestHand = d.bestHand && HAND_TYPES[d.bestHand.type] && Number.isFinite(d.bestHand.total)
      ? { type: d.bestHand.type, total: Math.max(0, d.bestHand.total) } : null;
    G.vouchers = (Array.isArray(d.vouchers) ? d.vouchers : []).filter(id => VOUCHER_BY_ID.has(id));
    G.maxJokers = saveInt(d.maxJokers, BALANCE.maxJokers, 1, 20);
    G.maxConsumables = saveInt(d.maxConsumables, BALANCE.maxConsumables, 1, 20);
    G.interestCap = saveInt(d.interestCap, BALANCE.interestCap, 0, 1000);
    // 开包快照按定义表过滤失效 id（旧版本改名/删卡的导入码不再让 showPackOverlay 抛错丢档）
    G.pendingPack = null;
    if (d.pendingPack && Array.isArray(d.pendingPack.choices)) {
      const known = d.pendingPack.kind === "arcana" ? id => TAROT_BY_ID.has(id)
        : d.pendingPack.kind === "celestial" ? id => PLANETS.some(p => p.id === id)
        : d.pendingPack.kind === "buffoon" ? id => JOKER_BY_ID.has(id) : null;
      const choices = known ? d.pendingPack.choices.filter(id => typeof id === "string" && known(id)) : [];
      if (choices.length) G.pendingPack = { kind: d.pendingPack.kind, choices };
    }
    G.deckId = DECKS.some(x => x.id === d.deckId) ? d.deckId : "classic";
    G.mode = MODES.some(m => m.id === d.mode) ? d.mode : "normal";
    // v8: 挑战标志随档恢复；旧档回退为按当前种子推导（原行为）
    G.isDaily = d.isDaily ?? (G.seed === todaySeed());
    G.isWeekly = d.isWeekly ?? (G.seed === weekSeed());
    G.voucherDiscount = !!d.voucherDiscount;
    G.investment = saveInt(d.investment, 0, 0, 1000);
    G.doubleTag = saveInt(d.doubleTag, 0, 0, 100);
    G.soldCount = saveInt(d.soldCount, 0, 0, 1e9);
    if (d.state === "playing" && d.mid && Array.isArray(d.mid.hand)) {
      Object.assign(G, {
        state: "playing",
        deck: sanitizeCards(d.mid.deck), hand: sanitizeCards(d.mid.hand),
        handsLeft: saveInt(d.mid.handsLeft, 4, 0, 100), discardsLeft: saveInt(d.mid.discardsLeft, 3, 0, 100),
        roundDiscards: saveInt(d.mid.roundDiscards, 1, 0, 1e9),   // 旧档未知时按已弃牌处理，避免误发铁手成就
        roundScore: saveNum(d.mid.roundScore, 0, 0, Number.MAX_SAFE_INTEGER), target: saveNum(d.mid.target, 0, 0, Number.MAX_SAFE_INTEGER),
        curHandSize: saveInt(d.mid.curHandSize, G.handSize, 1, 20),
        maxHands: saveInt(d.mid.maxHands, 4, 0, 100), maxDiscards: saveInt(d.mid.maxDiscards, 3, 0, 100),
        sortMode: d.mid.sortMode === "suit" ? "suit" : "rank",
      });
      G.currentBoss = activeBossFor(G);   // 含奇科禁用与 Boss Rush（旧写法回合中读档会丢 Boss Rush 减益）
      // 猩红之心的禁用随档恢复（仅当 uid 对应仍持有的小丑时才生效）
      G.disabledJokerUid = typeof d.mid.disabledJokerUid === "string" && G.jokers.some(j => j.uid === d.mid.disabledJokerUid)
        ? d.mid.disabledJokerUid : null;
      restoreBoard();
      flashMessage(S("msg_restored"));
      checkDeadEnd();   // 空手牌残局的存档（含被清洗为空的敌意手牌）：恢复后立即结算而非软锁
      // v7: 计分动画中刷新 → 自动重放同一手（计分确定性 → 结果与刷新前一致，防"看结果悔棋"）
      if (Array.isArray(d.mid.pendingPlay) && d.mid.pendingPlay.length) {
        const ids = d.mid.pendingPlay.filter(id => G.hand.some(c => c.id === id));
        if (ids.length === d.mid.pendingPlay.length) {
          G.selected = new Set(ids);
          playHand();
        }
      }
    } else if (d.state === "roundwon" && d.cashout && Number.isFinite(d.cashout.earn) && Array.isArray(d.cashout.lines)) {
      // v7: 结算屏中刷新 → 恢复待收取奖励（lines 强制为字符串二元组，配合渲染端 esc 防注入）
      G.state = "roundwon";
      G._cashout = {
        earn: saveNum(d.cashout.earn, 0, 0, 1e12),
        lines: d.cashout.lines.filter(l => Array.isArray(l) && l.length === 2).map(l => [String(l[0]), String(l[1])]),
      };
      restoreBoard();
      renderCashout();
      flashMessage(S("msg_restored"));
    } else if (d.state === "shop" && Array.isArray(d.shop?.stock)) {
      // v6: 商店中存档 → 按 id 重建货架并回到商店（不重跑 rollShop / onShopEnter 钩子）
      G.rerollCost = saveInt(d.shop.rerollCost, BALANCE.rerollBase, 0, 100000);
      G.shopStock = d.shop.stock.map(s => {
        if (!s || typeof s !== "object") return null;
        const def = s.kind === "joker" ? JOKER_BY_ID.get(s.id)
          : s.kind === "planet" ? PLANETS.find(p => p.id === s.id)
          : s.kind === "tarot" ? TAROT_BY_ID.get(s.id)
          : s.kind === "spectral" ? SPECTRAL_BY_ID.get(s.id)
          : s.kind === "pack" ? PACKS.find(p => p.kind === s.id)
          : VOUCHER_BY_ID.get(s.id);
        return def ? { kind: s.kind, def, ed: EDITIONS[s.ed] ? s.ed : null, sold: !!s.sold } : null;
      }).filter(Boolean);
      restoreShop();
      flashMessage(S("msg_restored_shop"));
    } else {
      showBlindSelect();
      render();
      flashMessage(S("msg_restored_blind"));
    }
    if (G.pendingPack) showPackOverlay();   // 开包途中刷新，恢复选择界面
    return true;
  } catch (e) { return false; }
}

function newGameState(seed) {
  const s = (seed ?? Date.now()) >>> 0;
  seedRNG(s);
  Object.assign(G, {
    seed: s, nextUid: 0,
    /* 局代际：每开一局 +1。async 流程（playHand/winRound）在每个 await 后比对，
       换局后游离的旧协程立即退出，不再把上局的计分结果写进新局（会破坏同种子承诺） */
    runId: (G.runId || 0) + 1,
    masterDeck: buildMasterDeck(),
    deck: [], hand: [], selected: new Set(),
    jokers: [], maxJokers: BALANCE.maxJokers,
    consumables: [], maxConsumables: BALANCE.maxConsumables,
    money: BALANCE.startMoney, ante: 1, round: 0,
    handSize: BALANCE.handSize,
    maxHands: BALANCE.baseHands, maxDiscards: BALANCE.baseDiscards,
    handsLeft: BALANCE.baseHands, discardsLeft: BALANCE.baseDiscards,
    bonusHands: 0, bonusDiscards: 0, freeReroll: 0,
    interestCap: BALANCE.interestCap, vouchers: [], pendingPack: null,
    disabledJokerUid: null,                       // 猩红之心禁用的小丑
    voucherDiscount: false, investment: 0, doubleTag: 0,   // 标签效果
    soldCount: 0, roundDiscards: 0,               // 成就埋点：单局卖卡数 / 本回合弃牌数
    roundScore: 0, target: 0,
    blindIndex: 0,           // 0 小盲 1 大盲 2 Boss
    boss: null, currentBoss: null,
    seenBosses: [], endless: false, bestHand: null,
    handLevels: Object.fromEntries(Object.keys(HAND_TYPES).map(k => [k, 1])),
    handPlayCounts: {},
    shopStock: [], rerollCost: BALANCE.rerollBase,   // 初值仅占位，openShop 每次按持券重算
    deckId: "classic", mode: "normal",
    isDaily: false, isWeekly: false,   // 挑战身份在 newGame 按种子定格（跨 UTC 午夜不漂移）
    scoring: false, speed: 1, _deadEnd: false, _cashout: null, _pendingPlay: null,
    state: "blind-select",
  });
}

function newGame(seed, deckId = "classic", mode = "normal") {
  newGameState(seed);
  G.isDaily = G.seed === todaySeed();
  G.isWeekly = G.seed === weekSeed();
  G.mode = MODES.some(m => m.id === mode) ? mode : "normal";
  const deck = DECKS.find(d => d.id === deckId) || DECKS[0];
  G.deckId = deck.id;
  deck.apply(G);
  pickBoss();
  showBlindSelect();
  render();
}

/* 同一局内 Boss 不重复，全部见过后重置池 */
function pickBoss() {
  let pool = BOSSES.filter(b => !G.seenBosses.includes(b.id));
  if (!pool.length) { G.seenBosses = []; pool = BOSSES; }
  G.boss = rnd(pool);
  G.seenBosses.push(G.boss.id);
}

/* 当前盲注实际生效的 Boss：非 Boss 盲注为 null；持有奇科时 Boss 效果失效。
   startBlind 与回合中读档都经此计算 currentBoss。 */
function activeBossFor(g = G) {
  if (!(g.mode === "boss_rush" || g.blindIndex === 2)) return null;
  if (hasActiveJoker("chicot", g)) return null;   // 被猩红之心禁用的奇科不生效
  return g.boss;
}

/* ---------- 牌库 ----------
   masterDeck 整局持久（塔罗可改花色/点数/增强/销毁），
   每个盲注从它复制 + 洗牌得到本回合的 deck。 */
function buildMasterDeck() {
  const d = [];
  let uid = 0;
  for (const s of SUITS) for (const r of RANKS)
    d.push({ suit: s, rank: r, id: `m${uid++}` });
  return d;
}

function buildDeck() {
  G.deck = G.masterDeck.map(c => ({ ...c }));
  for (let i = G.deck.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [G.deck[i], G.deck[j]] = [G.deck[j], G.deck[i]];
  }
}

/* 对一张牌的所有副本（母牌库 / 本回合牌库 / 手牌）应用修改 */
function applyCardMod(id, fn) {
  for (const arr of [G.masterDeck, G.deck, G.hand]) {
    const c = arr.find(x => x.id === id);
    if (c) fn(c);
  }
}

/* ---------- 盲注目标 ---------- */
/* 快速模式用专用放缓曲线（见 BALANCE.quickAnte），Boss Rush 用标准曲线 */
function anteCurve() {
  return G.mode === "quick" ? BALANCE.quickAnte : ANTE_BASE;
}
const runMaxAnte = () => G.mode === "quick" ? BALANCE.quickAnte.length : MAX_ANTE;

/* 盲注奖励：Boss Rush 每盲注 +$1 补偿全程减益 */
function blindReward(idx) {
  return BALANCE.blindRewards[idx] + (G.mode === "boss_rush" ? BALANCE.bossRushRewardBonus : 0);
}

function blindTarget(idx) {
  const curve = anteCurve();
  const ai = G.ante - 1;
  const base = ai < curve.length
    ? curve[ai]
    : curve[curve.length - 1] * Math.pow(BALANCE.endlessGrowth, ai - curve.length + 1);
  const bossMult = BALANCE.bossMultOverride[G.boss?.id] ?? BALANCE.bossMult;
  const mults = [1, BALANCE.bigBlindMult, bossMult];
  // 深无尽护栏：夹紧在安全整数内，避免比较/计分进入浮点误差区
  return Math.min(Math.floor(base * (mults[idx] ?? 1)), Number.MAX_SAFE_INTEGER);
}

function drawToFull(initial = false) {
  // Boss: 蛇 — 出牌/弃牌后只补 3 张（开局发牌不受限）
  const limit = (!initial && G.currentBoss?.id === "serpent")
    ? Math.min(G.curHandSize, G.hand.length + 3)
    : G.curHandSize;
  while (G.hand.length < limit && G.deck.length > 0) {
    const c = G.deck.pop();
    c.isNew = true;           // 用于发牌动画
    G.hand.push(c);
  }
  sortHand(G.sortMode || "rank");
}

function sortHand(mode) {
  G.sortMode = mode;
  if (mode === "rank")
    G.hand.sort((a, b) => RANK_VAL[b.rank] - RANK_VAL[a.rank] || SUITS.indexOf(a.suit) - SUITS.indexOf(b.suit));
  else
    G.hand.sort((a, b) => SUITS.indexOf(a.suit) - SUITS.indexOf(b.suit) || RANK_VAL[b.rank] - RANK_VAL[a.rank]);
}

function selectedCards() { return G.hand.filter(c => G.selected.has(c.id)); }

/* ---------- 牌型判定 ---------- */
function isDebuffed(card, g = G) {
  if (!g.currentBoss) return false;
  if (g.currentBoss.id === "mark") return ["J", "Q", "K"].includes(card.rank);
  const map = { club: "♣", goad: "♠", window: "♦", head: "♥" };
  return map[g.currentBoss.id] === card.suit;
}

const hasJoker = (id, g = G) => !!g.jokers && g.jokers.some(j => j.id === id);
/* 活跃小丑：排除被猩红之心禁用的一张。所有"是否生效"判定共用此口径
   （规则改写 / 奇科 / 计分回调 / 生命周期钩子），避免禁用语义三处不一致 */
function activeJokers(g = G) { return (g.jokers || []).filter(j => j.uid !== g.disabledJokerUid); }
function hasActiveJoker(id, g = G) { return activeJokers(g).some(j => j.id === id); }

/* 与 computeScoring 一致：显式接受 g，不隐式读全局（保证注入任意状态时结果自洽） */
function evaluate(cards, g = G) {
  const active = cards.filter(c => !isDebuffed(c, g));
  const ranks = active.map(c => RANK_VAL[c.rank]);
  const counts = {};
  ranks.forEach(r => counts[r] = (counts[r] || 0) + 1);
  const groups = Object.values(counts).sort((a, b) => b - a);
  const suits = new Set(active.map(c => c.suit));
  // 四指: 4 张即可组成同花/顺子；抄近路: 顺子允许跳 1 个点数
  const minRun = hasActiveJoker("four_fingers", g) ? 4 : 5;
  const maxGap = hasActiveJoker("shortcut", g) ? 2 : 1;
  const isFlush = active.length >= minRun && suits.size === 1;
  let isStraight = false;
  if (active.length >= minRun && new Set(ranks).size === active.length) {
    const runOk = u => u.every((v, i) => i === 0 || (v - u[i - 1] >= 1 && v - u[i - 1] <= maxGap));
    const u = [...new Set(ranks)].sort((a, b) => a - b);
    isStraight = runOk(u);
    if (!isStraight && u[u.length - 1] === 14) isStraight = runOk([1, ...u.slice(0, -1)]);  // A 作 1
  }
  let type;
  if (groups[0] === 5) type = isFlush ? "flush_five" : "five_kind";
  else if (isFlush && groups[0] === 3 && groups[1] === 2) type = "flush_house";
  else if (isFlush && isStraight) type = "straight_flush";
  else if (groups[0] === 4) type = "four_kind";
  else if (groups[0] === 3 && groups[1] === 2) type = "full_house";
  else if (isFlush) type = "flush";
  else if (isStraight) type = "straight";
  else if (groups[0] === 3) type = "three_kind";
  else if (groups[0] === 2 && groups[1] === 2) type = "two_pair";
  else if (groups[0] === 2) type = "pair";
  else type = "high_card";

  // 计分牌：组成牌型的牌（高牌只算最大那张）；飞溅: 全部参与
  let scoringCards;
  if (hasActiveJoker("splash", g)) {
    scoringCards = active.slice();
  } else if (type === "high_card") {
    const best = active.slice().sort((a, b) => RANK_VAL[b.rank] - RANK_VAL[a.rank])[0];
    scoringCards = best ? [best] : [];
  } else if (["pair", "two_pair", "three_kind", "four_kind", "full_house"].includes(type)) {
    scoringCards = active.filter(c => counts[RANK_VAL[c.rank]] >= 2);
  } else {
    scoringCards = active.slice();
  }
  return {
    type, scoringCards,
    activeCount: active.length,
    hasPair: groups[0] >= 2,
    hasThree: groups[0] >= 3,
  };
}

function handStats(type, g = G) {
  const def = HAND_TYPES[type];
  const lvl = g.handLevels[type];
  return {
    chips: def.chips + def.up[0] * (lvl - 1),
    mult: def.mult + def.up[1] * (lvl - 1),
    lvl,
  };
}

/* 蓝图解析：每个小丑的"有效计分定义"。copy:"right" 沿链取右侧第一个非复制小丑。
   返回 [{ j: 原实例(动画/版本用), def: 有效定义, inst: 状态来源实例 }] */
function scoringJokers(g) {
  return activeJokers(g)   // 猩红之心禁用的小丑不参与计分
    .map((j, i, arr) => {
      let idx = i, def = JOKER_BY_ID.get(arr[idx].id), guard = 0;
      while (def?.copy === "right" && guard++ <= arr.length) {
        idx++;
        def = arr[idx] ? JOKER_BY_ID.get(arr[idx].id) : null;
      }
      if (def?.copy) def = null;   // 复制链没有落点
      return { j, def, inst: arr[idx] || j };
    });
}

/* ---------- 纯函数计分 ----------
   不触碰 DOM / 音效 / 动画，返回完整的计分步骤序列，
   playHand 只负责按步骤播放，测试可直接断言 total。
   顺序: 牌型基础 → 逐卡(含重触发/小丑 perCard) → 手中牌(钢铁/heldCard 小丑) → 小丑版本+after */
function computeScoring(cards, g = G) {
  const ev = evaluate(cards, g);
  const stats = handStats(ev.type, g);
  const ctx = {
    type: ev.type, cards, playedCount: cards.length,
    scoringCards: ev.scoringCards,
    hasPair: ev.hasPair, hasThree: ev.hasThree,
    firstFace: cards.find(c => ["J", "Q", "K"].includes(c.rank) && !isDebuffed(c, g)) || null,
  };
  // 打出的牌全部被 Boss 禁用 → 0 分（ctx 仍完整返回，onPlay 钩子不吃阉割版）
  if (cards.length > 0 && ev.activeCount === 0) {
    return { ev, stats, ctx, steps: [], chips: 0, mult: 0, total: 0, allDebuffed: true };
  }
  const sj = scoringJokers(g);
  let chips = stats.chips, mult = stats.mult;
  // Boss: 燧石 — 牌型基础筹码和倍率减半
  if (g.currentBoss?.id === "flint") {
    chips = Math.ceil(chips / 2);
    mult = Math.ceil(mult / 2);
  }
  /** @type {any[]} */
  const steps = [];
  // 饱和：无尽连乘不得进 Infinity（落盘 JSON 会变 null）；回调返回值非有限数一律忽略
  const sat = n => Number.isFinite(n) ? Math.min(n, Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER;
  const applyEffect = (j, r) => {
    if (r.chips && Number.isFinite(r.chips)) chips = sat(chips + r.chips);
    if (r.mult && Number.isFinite(r.mult)) mult = sat(mult + r.mult);
    if (r.xmult && Number.isFinite(r.xmult) && r.xmult > 0) mult = sat(Math.round(mult * r.xmult * 100) / 100);
    steps.push({ kind: "joker", joker: j, effect: r, chips, mult });
  };
  for (const c of ev.scoringCards) {
    // 重触发：每张牌的触发次数 = 1 + 各小丑的额外触发
    let triggers = 1;
    for (const { def, inst } of sj) {
      if (!def?.retrigger) continue;
      const extra = Number(def.retrigger(c, ctx, g, inst));
      if (Number.isFinite(extra)) triggers += extra;
    }
    triggers = Math.max(1, Math.min(16, Math.floor(triggers) || 1));
    for (let t = 0; t < triggers; t++) {
      const add = CHIP_VAL(c.rank) + (c.enh === "bonus" ? ENH_CHIPS : 0) + (c.perm || 0);
      chips += add;
      const enhMult = c.enh === "mult" ? ENH_MULT : 0;
      if (enhMult) mult += enhMult;
      steps.push({ kind: "card", card: c, add, enhMult, chips, mult, again: t > 0 });
      for (const { j, def, inst } of sj) {
        if (!def?.perCard) continue;
        const r = def.perCard(c, ctx, g, inst);
        if (r) applyEffect(j, r);
      }
    }
  }
  // 手中牌（未打出、留在手里的）：钢铁牌 + 持有类小丑（男爵/射月）
  // 显式排除本次打出的牌：纯函数不依赖 ui 的调用顺序（打出牌在注入状态里可能仍与手牌重叠）
  const playedIds = new Set(cards.map(c => c.id));
  for (const hc of g.hand) {
    if (playedIds.has(hc.id)) continue;
    if (hc.enh === "steel") {
      mult = sat(Math.round(mult * ENH_STEEL_X * 100) / 100);
      steps.push({ kind: "held", card: hc, xmult: ENH_STEEL_X, chips, mult });
    }
    for (const { j, def, inst } of sj) {
      if (!def?.heldCard) continue;
      const r = def.heldCard(hc, g, inst);
      if (r) {
        if (r.chips && Number.isFinite(r.chips)) chips = sat(chips + r.chips);
        if (r.mult && Number.isFinite(r.mult)) mult = sat(mult + r.mult);
        if (r.xmult && Number.isFinite(r.xmult) && r.xmult > 0) mult = sat(Math.round(mult * r.xmult * 100) / 100);
        steps.push({ kind: "heldJoker", joker: j, card: hc, effect: r, chips, mult });
      }
    }
  }
  for (const { j, def, inst } of sj) {
    // 版本效果先于该小丑自身效果（排序影响 ×倍率收益）；版本属于小丑本体，蓝图不复制
    const ed = j.ed && EDITIONS[j.ed];
    if (ed) applyEffect(j, ed.effect);
    if (!def?.after) continue;
    const r = def.after(ctx, g, inst);
    if (r) applyEffect(j, r);
  }
  const rawTotal = Math.floor(chips * mult);
  return { ev, stats, ctx, steps, chips, mult, total: Number.isFinite(rawTotal) ? Math.min(rawTotal, Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER, allDebuffed: false };
}

/* ---------- 商店库存 ---------- */
/* 小丑版本掉率见 BALANCE.editionRates（累进阈值，默认 3% 多彩 / 7% 全息 / 10% 闪箔） */
function rollEdition() {
  const r = rng(), e = BALANCE.editionRates;
  if (r < e.poly) return "poly";
  if (r < e.poly + e.holo) return "holo";
  if (r < e.poly + e.holo + e.foil) return "foil";
  return null;
}

function rollShop() {
  G.shopStock = [];
  const owned = new Set(G.jokers.map(j => j.id));
  const pool = JOKER_DEFS.filter(d => !owned.has(d.id));
  const weights = BALANCE.rarityWeights;
  const jokerCount = G.vouchers.includes("overstock") ? 3 : 2;
  for (let i = 0; i < jokerCount && pool.length; i++) {
    const bag = [];
    pool.forEach(d => { for (let w = 0; w < weights[d.rarity]; w++) bag.push(d); });
    const pick = rnd(bag);
    pool.splice(pool.indexOf(pick), 1);
    G.shopStock.push({ kind: "joker", def: pick, ed: rollEdition(), sold: false });
  }
  G.shopStock.push({ kind: "planet", def: rnd(PLANETS), sold: false });
  // 塔罗位低概率被幻灵牌顶替
  if (rng() < BALANCE.spectralChance) G.shopStock.push({ kind: "spectral", def: rnd(SPECTRALS), sold: false });
  else G.shopStock.push({ kind: "tarot", def: rnd(TAROTS), sold: false });
  G.shopStock.push({ kind: "pack", def: rnd(PACKS), sold: false });
  const vLeft = VOUCHERS.filter(v => !G.vouchers.includes(v.id));
  if (vLeft.length) G.shopStock.push({ kind: "voucher", def: rnd(vLeft), sold: false });
  markJokersSeen(G.shopStock.filter(i => i.kind === "joker").map(i => i.def.id));
  markSeen("seenConsumables", G.shopStock.filter(i => i.kind === "tarot" || i.kind === "spectral").map(i => i.def.id));
  markSeen("seenVouchers", G.shopStock.filter(i => i.kind === "voucher").map(i => i.def.id));
}

/* ---------- 卡包 ---------- */
function openPack(kind) {
  let pool;
  if (kind === "arcana") pool = TAROTS.slice();
  else if (kind === "celestial") pool = PLANETS.slice();
  else pool = JOKER_DEFS.filter(d => !G.jokers.some(j => j.id === d.id));
  const choices = [];
  for (let i = 0; i < 3 && pool.length; i++) {
    const pick = rnd(pool);
    pool.splice(pool.indexOf(pick), 1);
    choices.push(pick.id);
  }
  G.pendingPack = { kind, choices };
  if (kind === "buffoon") markJokersSeen(choices);
  if (kind === "arcana") markSeen("seenConsumables", choices);
}

/* 返回 true=成功；"full"=槽位已满；false=无效 */
function choosePackOption(i) {
  const pk = G.pendingPack;
  if (!pk || pk.choices[i] == null) return false;
  const id = pk.choices[i];
  if (pk.kind === "arcana") {
    if (G.consumables.length >= G.maxConsumables) return "full";
    G.consumables.push({ id, uid: newUid("t") });
  } else if (pk.kind === "celestial") {
    const def = PLANETS.find(p => p.id === id);
    G.handLevels[def.hand]++;
  } else {
    if (G.jokers.length >= G.maxJokers) return "full";
    G.jokers.push({ id, uid: newUid("j") });
  }
  G.pendingPack = null;
  return true;
}

function skipPack() { G.pendingPack = null; }
