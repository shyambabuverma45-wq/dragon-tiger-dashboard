// ==UserScript==
// @name         HBB Mobile Bridge (Dragon Tiger House Exposure Bot)
// @namespace    hbb.local
// @version      1.2.0
// @description  Mobile-friendly userscript: reads main & side bet table totals from YOUR page, feeds the HBB dashboard, mirrors the bot strategy, Dry-run ON by default.
// @match        https://YOUR-SITE.example/*
// @grant        GM_getValue
// @grant        GM_setValue
// @run-at       document-idle
// @noframes
// ==/UserScript==
/*
 * EDUCATIONAL / OWN-TABLE USE ONLY.
 * Use only on a table or site you own or have written permission to automate,
 * and follow local law and the site's rules. Edit the @match line above to your site.
 * Safe defaults: every page load starts STOPPED and in DRY-RUN. LIVE needs a typed confirmation.
 * Protocol: page -> dashboard {source:'HBB',type:'state'|'bet'}; dashboard -> page {source:'HBB-DASH',type:'start'|'stop'|'kill'|'settings'}.
 */
(function () {
  'use strict';

  // ---------- storage (GM with localStorage fallback) ----------
  var KEY = 'hbb_mobile_v1';
  function store(get, val) {
    try {
      if (typeof GM_getValue === 'function' && get) return GM_getValue(KEY, null);
      if (typeof GM_setValue === 'function' && !get) return GM_setValue(KEY, val);
    } catch (e) {}
    try {
      if (get) return localStorage.getItem(KEY);
      localStorage.setItem(KEY, val);
    } catch (e) {}
    return null;
  }

  // ---------- pure core (also used by tests) ----------
  var DEFAULT_SETTINGS = {
    strategy: 'lowest', threshold: 0, fixedBet: 0, betStep: 1, maxBetPerRound: 1200, maxBetsPerRound: 1,
    maxDailyLoss: 2500, lastNSeconds: 8, minBalance: 500, dtTieRefund: 0.5, tieBetOnEqual: false,
    tieBetAmount: 50, maxTieBet: 200, payoutDragon: 2, payoutTiger: 2, payoutTie: 9
  };

  function parseNum(text) {
    if (text == null) return null;
    var s = String(text).trim().toLowerCase();
    var mult = 1;
    if (/\d\s*k\b/.test(s)) mult = 1e3; else if (/\d\s*m\b/.test(s)) mult = 1e6;
    s = s.replace(/[^0-9.,\-]/g, '');
    if (!/\d/.test(s)) return null;
    if (s.indexOf(',') > -1 && s.indexOf('.') > -1) {
      s = s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
    } else if (s.indexOf(',') > -1) {
      s = /,\d{3}(,|$)/.test(s) ? s.replace(/,/g, '') : s.replace(',', '.');
    }
    var n = parseFloat(s);
    return isFinite(n) ? n * mult : null;
  }

  function parseTimer(text) {
    if (text == null) return null;
    var m = String(text).match(/(\d{1,2}):(\d{2})/);
    if (m) return Number(m[1]) * 60 + Number(m[2]);
    var n = parseNum(text);
    return n == null ? null : Math.max(0, Math.floor(n));
  }

  function floorStep(v, step) {
    if (!isFinite(v) || !isFinite(step) || step <= 0) return 0;
    var c = Math.floor((v + 1e-9) / step);
    return c <= 0 ? 0 : Number((c * step).toFixed(6));
  }

  // Faithful port of decideBet() from the dashboard engine.
  function decide(totals, st, balance, budget) {
    var D = Math.max(0, isFinite(totals.Dragon) ? totals.Dragon : 0);
    var T = Math.max(0, isFinite(totals.Tiger) ? totals.Tiger : 0);
    var Tie = Math.max(0, isFinite(totals.Tie) ? totals.Tie : 0);
    var step = isFinite(st.betStep) && st.betStep > 0 ? st.betStep : 1;
    var minBal = isFinite(st.minBalance) && st.minBalance >= 0 ? st.minBalance : 0;
    var avail = Math.max(0, (isFinite(balance) ? balance : 0) - minBal);
    var cap = Math.max(0, budget !== undefined ? Math.min(st.maxBetPerRound, budget) : st.maxBetPerRound);
    if (avail < step || cap < step) return null;

    function tieBet(expo) {
      if (!st.tieBetOnEqual) return null;
      var amt = floorStep(Math.min(Math.max(0, st.tieBetAmount), Math.max(0, st.maxTieBet), cap, avail), step);
      return amt >= step ? {side: 'Tie', amount: amt, reason: 'Equal, so Tie', exposureBefore: expo, exposureAfter: expo} : null;
    }

    if (st.strategy === 'exposure') {
      var pD = st.payoutDragon, pT = st.payoutTiger;
      if (!isFinite(pD) || !isFinite(pT) || pD <= 0 || pT <= 0) return null;
      var pool = D + T + Tie, nD = pool - pD * D, nT = pool - pT * T, gap = Math.abs(nD - nT);
      if (gap <= st.threshold) return tieBet(Number(gap.toFixed(2)));
      var sideE = nD > nT ? 'Dragon' : 'Tiger';
      var raw = st.fixedBet > 0 ? st.fixedBet : gap / (sideE === 'Dragon' ? pD : pT);
      var amtE = floorStep(Math.min(raw, cap, avail), step);
      if (amtE < step) return null;
      var aD = D + (sideE === 'Dragon' ? amtE : 0), aT = T + (sideE === 'Tiger' ? amtE : 0), aP = aD + aT + Tie;
      var gapAfter = Math.abs((aP - pD * aD) - (aP - pT * aT));
      if (!(gapAfter < gap - 1e-9)) return null;
      return {side: sideE, amount: amtE, reason: 'Exposure gap (' + sideE + ')', exposureBefore: Number(gap.toFixed(2)), exposureAfter: Number(gapAfter.toFixed(2))};
    }

    var diff = Math.abs(D - T);
    if (D === T) return tieBet(0);
    if (diff <= st.threshold) return null;
    var side = D < T ? 'Dragon' : 'Tiger';
    var rawL = st.fixedBet > 0 ? st.fixedBet : diff;
    var amt = floorStep(Math.min(rawL, cap, avail), step);
    if (amt < step) return null;
    var xD = D + (side === 'Dragon' ? amt : 0), xT = T + (side === 'Tiger' ? amt : 0);
    return {side: side, amount: amt, reason: side + ' lower', exposureBefore: Number(diff.toFixed(2)), exposureAfter: Number(Math.abs(xD - xT).toFixed(2))};
  }

  function sanitizeSettings(p, cur) {
    var out = {}, k, num = ['threshold', 'fixedBet', 'betStep', 'maxBetPerRound', 'maxBetsPerRound', 'maxDailyLoss', 'lastNSeconds', 'minBalance', 'dtTieRefund', 'tieBetAmount', 'maxTieBet', 'payoutDragon', 'payoutTiger', 'payoutTie'];
    for (k in cur) out[k] = cur[k];
    if (!p || typeof p !== 'object') return out;
    if (p.strategy === 'lowest' || p.strategy === 'exposure') out.strategy = p.strategy;
    if (typeof p.tieBetOnEqual === 'boolean') out.tieBetOnEqual = p.tieBetOnEqual;
    num.forEach(function (n) {
      if (typeof p[n] === 'number' && isFinite(p[n]) && p[n] >= 0 && p[n] < 1e9) out[n] = p[n];
    });
    if (out.betStep <= 0) out.betStep = 1;
    if (out.maxBetsPerRound < 1) out.maxBetsPerRound = 1;
    out.maxBetsPerRound = Math.min(out.maxBetsPerRound, 20);
    return out;
  }

  var RANK_LABELS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
  var SUIT_WORD_MAP = {
    spade: '♠', spades: '♠',
    heart: '♥', hearts: '♥',
    diamond: '♦', diamonds: '♦',
    club: '♣', clubs: '♣'
  };
  var SUIT_LETTER_MAP = {S: '♠', H: '♥', D: '♦', C: '♣'};

  function rankFromToken(tok) {
    if (!tok) return null;
    var u = String(tok).toUpperCase();
    if (u === 'A' || u === 'ACE') return 1;
    if (u === 'J' || u === 'JACK') return 11;
    if (u === 'Q' || u === 'QUEEN') return 12;
    if (u === 'K' || u === 'KING') return 13;
    if (/^(10|[2-9])$/.test(u)) return Number(u);
    return null;
  }

  function suitFromSymbolOrWord(str) {
    if (!str) return null;
    var s = String(str);
    if (s.indexOf('♠') > -1) return '♠';
    if (s.indexOf('♥') > -1) return '♥';
    if (s.indexOf('♦') > -1) return '♦';
    if (s.indexOf('♣') > -1) return '♣';
    var m = s.match(/(?:^|[^A-Za-z])(spades?|hearts?|diamonds?|clubs?)(?:$|[^A-Za-z])/i);
    return m ? SUIT_WORD_MAP[m[1].toLowerCase()] : null;
  }

  function parseCardText(str) {
    if (!str) return {rank: null, suit: null};
    var s = String(str).trim();
    if (!s) return {rank: null, suit: null};
    var suit = suitFromSymbolOrWord(s);
    var rank = null;
    var m = s.match(/(?:^|[^A-Za-z0-9])(ace|jack|queen|king)(?:$|[^A-Za-z0-9])/i);
    if (m) rank = rankFromToken(m[1]);
    if (rank == null) {
      m = s.match(/(?:^|[^A-Za-z0-9])(10|[2-9])(?:$|[^A-Za-z0-9])/);
      if (m) rank = rankFromToken(m[1]);
    }
    if (rank == null) {
      m = s.match(/(?:^|[^A-Za-z0-9])([AJQK])(?:$|[^A-Za-z0-9])/);
      if (m) rank = rankFromToken(m[1]);
    }
    if (rank == null) {
      m = s.match(/^[♠♥♦♣]?\s*([ajqk])\s*[♠♥♦♣]?$/i);
      if (m) rank = rankFromToken(m[1]);
    }
    return {rank: rank, suit: suit};
  }

  function extractFilename(url) {
    if (!url || typeof url !== 'string') return '';
    var u = url.trim();
    if (!u || /^data:/i.test(u) || u === 'none') return '';
    var bg = u.match(/url\(\s*(['"]?)(.*?)\1\s*\)/i);
    if (bg) u = bg[2].trim();
    if (!u || /^data:/i.test(u)) return '';
    u = u.split(/[?#]/)[0];
    var slash = u.lastIndexOf('/');
    var file = slash > -1 ? u.slice(slash + 1) : u;
    return file.replace(/\.[A-Za-z0-9]{1,6}$/, '');
  }

  function parseCardFilename(url) {
    var base = extractFilename(url);
    if (!base) return {rank: null, suit: null};
    var suit = suitFromSymbolOrWord(base);
    var rank = null;
    var m = base.match(/(?:^|[^A-Za-z0-9])(ace|jack|queen|king)(?:$|[^A-Za-z0-9])/i);
    if (m) rank = rankFromToken(m[1]);
    if (rank == null || suit == null) {
      m = base.match(/(?:^|[^A-Za-z0-9])(10|[2-9]|[AJQKajqk])[_\-]?([SHDCshdc])(?:$|[^A-Za-z0-9])/);
      if (m) {
        if (rank == null) rank = rankFromToken(m[1]);
        if (suit == null) suit = SUIT_LETTER_MAP[m[2].toUpperCase()] || null;
      }
    }
    if (rank == null) {
      m = base.match(/(?:^|[^A-Za-z0-9])(10|[2-9]|[AJQKajqk])(?:$|[^A-Za-z0-9])/);
      if (m) rank = rankFromToken(m[1]);
    }
    return {rank: rank, suit: suit};
  }

  function parseCardClasses(clsStr) {
    if (!clsStr || typeof clsStr !== 'string') return {rank: null, suit: null};
    var tokens = clsStr.trim().split(/\s+/);
    var rank = null, suit = null;
    for (var i = 0; i < tokens.length; i++) {
      var t = tokens[i];
      if (!t) continue;
      if (suit == null) suit = suitFromSymbolOrWord(t);
      if (rank == null) {
        var m = t.match(/(?:^|[-_])(ace|jack|queen|king)(?:$|[-_])/i);
        if (m) rank = rankFromToken(m[1]);
      }
      if (rank == null) {
        var m2 = t.match(/^(?:card|rank|val|value|num|dt)[-_]?(10|[2-9]|[ajqk])(?:$|[-_])/i);
        if (m2) rank = rankFromToken(m2[1]);
      }
      if (rank == null) {
        var m3 = t.match(/^(10|[2-9]|[AJQK])$/);
        if (m3) rank = rankFromToken(m3[1]);
      }
    }
    return {rank: rank, suit: suit};
  }

  function getCardAttr(el, name) {
    if (!el || typeof el !== 'object') return '';
    if (typeof el.getAttribute === 'function') {
      var v = el.getAttribute(name);
      if (v != null && v !== '') return String(v);
    }
    var prop = name === 'aria-label' ? 'ariaLabel' : name;
    if (el[prop] != null && el[prop] !== '') return String(el[prop]);
    if (el[name] != null && el[name] !== '') return String(el[name]);
    return '';
  }

  function getCardClassStr(el) {
    if (!el || typeof el !== 'object') return '';
    if (typeof el.className === 'string') return el.className;
    if (el.className && typeof el.className.baseVal === 'string') return el.className.baseVal;
    return getCardAttr(el, 'class');
  }

  function collectCardNodes(root) {
    var list = [root];
    if (typeof root.querySelectorAll === 'function') {
      try {
        var found = root.querySelectorAll('*');
        for (var i = 0; i < found.length && list.length < 25; i++) list.push(found[i]);
        return list;
      } catch (e) {}
    }
    var queue = Array.isArray(root.children) ? root.children.slice() : [];
    while (queue.length && list.length < 25) {
      var n = queue.shift();
      if (n && typeof n === 'object') {
        list.push(n);
        if (Array.isArray(n.children)) {
          for (var j = 0; j < n.children.length; j++) queue.push(n.children[j]);
        }
      }
    }
    return list;
  }

  function parseCard(el) {
    if (!el || typeof el !== 'object') return null;
    var rank = null, suit = null;
    function apply(res) {
      if (!res) return;
      if (rank == null && res.rank != null) rank = res.rank;
      if (suit == null && res.suit != null) suit = res.suit;
    }

    if (typeof el.textContent === 'string') apply(parseCardText(el.textContent));
    if (rank != null && suit != null) return {rank: rank, suit: suit};

    var nodes = collectCardNodes(el);

    var attrNames = ['aria-label', 'title', 'alt'];
    for (var i = 0; i < nodes.length; i++) {
      for (var a = 0; a < attrNames.length; a++) {
        var val = getCardAttr(nodes[i], attrNames[a]);
        if (val) apply(parseCardText(val));
        if (rank != null && suit != null) return {rank: rank, suit: suit};
      }
    }

    for (var j = 0; j < nodes.length; j++) {
      var node = nodes[j];
      var src = getCardAttr(node, 'src');
      if (src) apply(parseCardFilename(src));
      if (rank != null && suit != null) return {rank: rank, suit: suit};
      var bg = node.style && node.style.backgroundImage ? String(node.style.backgroundImage) : '';
      if (!bg && typeof window !== 'undefined' && typeof window.getComputedStyle === 'function' && typeof Element !== 'undefined' && node instanceof Element) {
        try { bg = window.getComputedStyle(node).backgroundImage || ''; } catch (e) {}
      }
      if (bg && bg !== 'none') apply(parseCardFilename(bg));
      if (rank != null && suit != null) return {rank: rank, suit: suit};
    }

    for (var k = 0; k < nodes.length; k++) {
      var cls = getCardClassStr(nodes[k]);
      if (cls) apply(parseCardClasses(cls));
      if (rank != null && suit != null) return {rank: rank, suit: suit};
    }

    if (rank == null) return null;
    return suit != null ? {rank: rank, suit: suit} : {rank: rank};
  }

  var SIDE_BET_BASE_SPECS = [
    {key: 'dragon.even', group: 'dragon', label: 'Dragon Even'},
    {key: 'dragon.odd', group: 'dragon', label: 'Dragon Odd'},
    {key: 'dragon.red', group: 'dragon', label: 'Dragon Red'},
    {key: 'dragon.black', group: 'dragon', label: 'Dragon Black'},
    {key: 'tiger.even', group: 'tiger', label: 'Tiger Even'},
    {key: 'tiger.odd', group: 'tiger', label: 'Tiger Odd'},
    {key: 'tiger.red', group: 'tiger', label: 'Tiger Red'},
    {key: 'tiger.black', group: 'tiger', label: 'Tiger Black'},
    {key: 'pair', group: 'pair', label: 'Pair'}
  ];

  function createSideBetSelectorConfig() {
    var list = [], i;
    for (i = 0; i < SIDE_BET_BASE_SPECS.length; i++) {
      list.push({
        key: SIDE_BET_BASE_SPECS[i].key,
        group: SIDE_BET_BASE_SPECS[i].group,
        label: SIDE_BET_BASE_SPECS[i].label,
        selector: '',
        payoutSelector: '',
        verified: false
      });
    }
    for (i = 0; i < RANK_LABELS.length; i++) {
      list.push({
        key: 'dragon.rank.' + RANK_LABELS[i],
        group: 'dragon_rank',
        label: 'Dragon Rank ' + RANK_LABELS[i],
        selector: '',
        payoutSelector: '',
        verified: false
      });
    }
    for (i = 0; i < RANK_LABELS.length; i++) {
      list.push({
        key: 'tiger.rank.' + RANK_LABELS[i],
        group: 'tiger_rank',
        label: 'Tiger Rank ' + RANK_LABELS[i],
        selector: '',
        payoutSelector: '',
        verified: false
      });
    }
    return list;
  }

  var SIDE_BET_MARKET_KEYS = createSideBetSelectorConfig().map(function (s) { return s.key; });

  function createEmptyRankTotals() {
    var r = {}, i;
    for (i = 0; i < RANK_LABELS.length; i++) r[RANK_LABELS[i]] = null;
    return r;
  }

  function createEmptySideBetTotals() {
    return {
      dragon: {even: null, odd: null, red: null, black: null, ranks: createEmptyRankTotals()},
      tiger: {even: null, odd: null, red: null, black: null, ranks: createEmptyRankTotals()},
      pair: null
    };
  }

  function setSideBetValue(totals, key, val) {
    if (key === 'pair') { totals.pair = val; return; }
    var parts = key.split('.');
    if (parts.length === 2 && (parts[0] === 'dragon' || parts[0] === 'tiger')) {
      totals[parts[0]][parts[1]] = val;
    } else if (parts.length === 3 && parts[1] === 'rank' && (parts[0] === 'dragon' || parts[0] === 'tiger')) {
      totals[parts[0]].ranks[parts[2]] = val;
    }
  }

  function parsePayout(text) {
    if (text == null) return null;
    var s = String(text).trim();
    if (!s) return null;
    var ratio = s.match(/(\d+(?:\.\d+)?)\s*:\s*1\b/);
    if (ratio) {
      var r = parseFloat(ratio[1]);
      return isFinite(r) && r > 0 ? Number((r + 1).toFixed(4)) : null;
    }
    var n = parseNum(s);
    return n != null && isFinite(n) && n > 0 ? Number(n.toFixed(4)) : null;
  }

  function isMarketElementAvailable(el, win) {
    if (!el || typeof el !== 'object') {
      return {available: false, status: 'not_found', diagnostic: 'Element missing from DOM'};
    }
    var hiddenAttr = getCardAttr(el, 'hidden');
    var ariaHidden = getCardAttr(el, 'aria-hidden');
    if (el.hidden === true || hiddenAttr === 'true' || hiddenAttr === '' && typeof el.hasAttribute === 'function' && el.hasAttribute('hidden') || ariaHidden === 'true') {
      return {available: false, status: 'hidden', diagnostic: 'Market element is hidden'};
    }
    var disabledAttr = getCardAttr(el, 'disabled');
    var ariaDisabled = getCardAttr(el, 'aria-disabled');
    if (el.disabled === true || disabledAttr === 'true' || (typeof el.hasAttribute === 'function' && el.hasAttribute('disabled')) || ariaDisabled === 'true') {
      return {available: false, status: 'locked', diagnostic: 'Market element is disabled'};
    }
    var cls = getCardClassStr(el).toLowerCase();
    var stateAttr = (getCardAttr(el, 'data-state') + ' ' + getCardAttr(el, 'data-status')).toLowerCase();
    var combinedFlags = cls + ' ' + stateAttr;
    if (/\b(hidden|d-none|is-hidden|invisible)\b/.test(combinedFlags)) {
      return {available: false, status: 'hidden', diagnostic: 'Market marked hidden via class/state'};
    }
    if (/\b(locked|disabled|unavailable|closed|suspended|inactive)\b/.test(combinedFlags)) {
      return {available: false, status: 'locked', diagnostic: 'Market marked locked or unavailable'};
    }
    if (el.style) {
      if (el.style.display === 'none' || el.style.visibility === 'hidden' || String(el.style.opacity) === '0') {
        return {available: false, status: 'hidden', diagnostic: 'Market element hidden by inline style'};
      }
    }
    if (win && typeof win.getComputedStyle === 'function' && typeof Element !== 'undefined' && el instanceof Element) {
      try {
        var cs = win.getComputedStyle(el);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0')) {
          return {available: false, status: 'hidden', diagnostic: 'Market element hidden by computed style'};
        }
      } catch (e) {}
    }
    if (typeof el.getBoundingClientRect === 'function') {
      try {
        var rect = el.getBoundingClientRect();
        if (rect && (rect.width <= 0 || rect.height <= 0)) {
          return {available: false, status: 'hidden', diagnostic: 'Market element has zero rendered dimensions'};
        }
      } catch (e) {}
    }
    return {available: true, status: 'active', diagnostic: 'Verified active in DOM'};
  }

  function normalizeSelectorSpecs(config) {
    var base = createSideBetSelectorConfig();
    if (!config) return base;
    if (Array.isArray(config)) {
      var byKey = {};
      for (var i = 0; i < config.length; i++) {
        if (config[i] && config[i].key) byKey[config[i].key] = config[i];
      }
      return base.map(function (item) {
        var ov = byKey[item.key];
        if (!ov) return item;
        return {
          key: item.key,
          group: item.group,
          label: item.label,
          selector: typeof ov.selector === 'string' ? ov.selector.trim() : '',
          payoutSelector: typeof ov.payoutSelector === 'string' ? ov.payoutSelector.trim() : '',
          verified: Boolean(ov.verified)
        };
      });
    }
    var selMap = (config.selectors && typeof config.selectors === 'object') ? config.selectors : config;
    var payoutMap = (config.payoutSelectors && typeof config.payoutSelectors === 'object') ? config.payoutSelectors : {};
    return base.map(function (item) {
      var raw = selMap[item.key];
      var selector = '';
      var payoutSelector = typeof payoutMap[item.key] === 'string' ? payoutMap[item.key].trim() : '';
      var verified = false;
      if (typeof raw === 'string') {
        selector = raw.trim();
      } else if (raw && typeof raw === 'object') {
        selector = typeof raw.selector === 'string' ? raw.selector.trim() : '';
        if (typeof raw.payoutSelector === 'string') payoutSelector = raw.payoutSelector.trim();
        verified = Boolean(raw.verified);
      }
      return {
        key: item.key,
        group: item.group,
        label: item.label,
        selector: selector,
        payoutSelector: payoutSelector,
        verified: verified
      };
    });
  }

  function readSideBets(selectorConfig, doc, win) {
    var specs = normalizeSelectorSpecs(selectorConfig);
    var totals = createEmptySideBetTotals();
    var availability = {};
    var payouts = {};
    var diagnostics = [];
    var availableCount = 0;

    for (var i = 0; i < specs.length; i++) {
      var spec = specs[i];
      if (!spec.selector) {
        availability[spec.key] = {
          available: false,
          status: 'missing_selector',
          diagnostic: 'Selector not configured or not verified against real DOM',
          payout: null
        };
        payouts[spec.key] = null;
        continue;
      }
      var el = null;
      var queryErr = false;
      if (doc && typeof doc.querySelector === 'function') {
        try {
          el = doc.querySelector(spec.selector);
        } catch (e) {
          queryErr = true;
        }
      }
      if (queryErr) {
        availability[spec.key] = {
          available: false,
          status: 'not_found',
          selector: spec.selector,
          diagnostic: 'Invalid CSS selector syntax',
          payout: null
        };
        payouts[spec.key] = null;
        diagnostics.push(spec.label + ': invalid selector');
        continue;
      }
      if (!el) {
        availability[spec.key] = {
          available: false,
          status: 'not_found',
          selector: spec.selector,
          diagnostic: 'Selector not found in current DOM',
          payout: null
        };
        payouts[spec.key] = null;
        diagnostics.push(spec.label + ': not found');
        continue;
      }
      var vis = isMarketElementAvailable(el, win);
      if (!vis.available) {
        availability[spec.key] = {
          available: false,
          status: vis.status,
          selector: spec.selector,
          diagnostic: vis.diagnostic,
          payout: null
        };
        payouts[spec.key] = null;
        diagnostics.push(spec.label + ': ' + vis.diagnostic);
        continue;
      }
      var rawVal = (el.value !== undefined && el.tagName === 'INPUT') ? el.value : el.textContent;
      var parsed = parseNum(rawVal);
      if (parsed == null || !isFinite(parsed) || parsed < 0) {
        availability[spec.key] = {
          available: false,
          status: 'invalid_value',
          selector: spec.selector,
          diagnostic: 'Could not parse non-negative bet total from element',
          payout: null
        };
        payouts[spec.key] = null;
        diagnostics.push(spec.label + ': invalid bet total');
        continue;
      }

      var cleanVal = Number(parsed.toFixed(2));
      var payoutVal = null;
      if (spec.payoutSelector && doc && typeof doc.querySelector === 'function') {
        try {
          var pEl = doc.querySelector(spec.payoutSelector);
          if (pEl) {
            var pRaw = (pEl.value !== undefined && pEl.tagName === 'INPUT') ? pEl.value : pEl.textContent;
            payoutVal = parsePayout(pRaw);
          }
        } catch (e) {}
      }

      setSideBetValue(totals, spec.key, cleanVal);
      payouts[spec.key] = payoutVal;
      availability[spec.key] = {
        available: true,
        status: 'active',
        selector: spec.selector,
        diagnostic: 'Active in DOM',
        payout: payoutVal
      };
      availableCount++;
    }

    return {
      totals: totals,
      availability: availability,
      payouts: payouts,
      availableCount: availableCount,
      totalCount: specs.length,
      diagnostics: diagnostics,
      readAt: Date.now()
    };
  }

  var core = {
    parseNum: parseNum,
    parseTimer: parseTimer,
    parseCard: parseCard,
    parsePayout: parsePayout,
    decide: decide,
    sanitizeSettings: sanitizeSettings,
    DEFAULT_SETTINGS: DEFAULT_SETTINGS,
    RANK_LABELS: RANK_LABELS,
    SIDE_BET_MARKET_KEYS: SIDE_BET_MARKET_KEYS,
    createSideBetSelectorConfig: createSideBetSelectorConfig,
    createEmptySideBetTotals: createEmptySideBetTotals,
    isMarketElementAvailable: isMarketElementAvailable,
    readSideBets: readSideBets
  };
  if (typeof module !== 'undefined' && module.exports) { module.exports = core; }
  if (typeof document === 'undefined' || typeof window === 'undefined' || !document.body) return;
  if (window.__HBB_MOBILE__) return;
  window.__HBB_MOBILE__ = true;

  // ---------- config ----------
  var SEL_KEYS = ['timer', 'balance', 'roundId', 'dragon', 'tiger', 'tie', 'dragonCard', 'tigerCard'];
  var BET_KEYS = ['amountInput', 'dragonBtn', 'tigerBtn', 'tieBtn', 'confirmBtn'];
  var SIDE_SPECS = createSideBetSelectorConfig();
  var cfg = {dashboardUrl: '', sel: {}, bet: {}, sideSel: {}, sidePayoutSel: {}, chips: '', settings: DEFAULT_SETTINGS};
  try {
    var saved = JSON.parse(store(true) || 'null');
    if (saved && typeof saved === 'object') {
      cfg.dashboardUrl = String(saved.dashboardUrl || '');
      cfg.sel = saved.sel || {}; cfg.bet = saved.bet || {};
      cfg.sideSel = (saved.sideSel && typeof saved.sideSel === 'object') ? saved.sideSel : {};
      cfg.sidePayoutSel = (saved.sidePayoutSel && typeof saved.sidePayoutSel === 'object') ? saved.sidePayoutSel : {};
      cfg.chips = String(saved.chips || '');
      cfg.settings = sanitizeSettings(saved.settings, DEFAULT_SETTINGS);
    }
  } catch (e) {}
  function save() { store(false, JSON.stringify(cfg)); }

  // runtime state (never persisted: every load is STOPPED + DRY-RUN)
  var rt = {running: false, dryRun: true, killed: false, status: 'Stopped', msgs: 0, lastTimer: null, roundId: 1,
    round: {id: null, bets: 0, spent: 0, own: {Dragon: 0, Tiger: 0, Tie: 0}, staleSig: null},
    last: null, lastSide: null, busy: false, win: null, pick: null, log: []};
  var day = (function () {
    var k = new Date().toDateString(), d = null;
    try { d = JSON.parse(sessionStorage.getItem('hbb_day') || 'null'); } catch (e) {}
    return d && d.k === k ? d : {k: k, start: null};
  })();

  function log(m) { rt.log.unshift(new Date().toTimeString().slice(0, 8) + ' ' + m); rt.log.length = Math.min(rt.log.length, 40); }
  function dashOrigin() { try { return new URL(cfg.dashboardUrl).origin; } catch (e) { return ''; } }
  function q(sel) { try { return sel ? document.querySelector(sel) : null; } catch (e) { return null; } }
  function fmtCard(c) { return c ? RANK_LABELS[c.rank - 1] + (c.suit || '') : 'not found'; }
  function cardSig(d, t) { return d && t ? d.rank + (d.suit || '') + '|' + t.rank + (t.suit || '') : null; }

  // ---------- read page ----------
  function readPage() {
    var out = {ok: true, err: [], timer: null, balance: null, dragon: null, tiger: null, tie: 0, roundRaw: null, dragonCard: null, tigerCard: null};
    function txt(k) { var el = q(cfg.sel[k]); return el ? (el.value !== undefined && el.tagName === 'INPUT' ? el.value : el.textContent) : null; }
    out.timer = parseTimer(txt('timer')); out.balance = parseNum(txt('balance'));
    out.dragon = parseNum(txt('dragon')); out.tiger = parseNum(txt('tiger'));
    var tie = parseNum(txt('tie')); out.tie = tie == null ? 0 : tie;
    out.roundRaw = txt('roundId');
    out.dragonCard = cfg.sel.dragonCard ? parseCard(q(cfg.sel.dragonCard)) : null;
    out.tigerCard = cfg.sel.tigerCard ? parseCard(q(cfg.sel.tigerCard)) : null;
    ['timer', 'balance', 'dragon', 'tiger'].forEach(function (k) { if (out[k] == null) { out.ok = false; out.err.push(k); } });
    return out;
  }

  // ---------- bridge ----------
  function target() {
    if (rt.win && !rt.win.closed) return rt.win;
    return ui.frame && ui.frame.contentWindow;
  }
  function send(msg) {
    var t = target(), o = dashOrigin();
    if (!t || !o) return false;
    msg.source = 'HBB';
    try { t.postMessage(msg, o); return true; } catch (e) { return false; }
  }
  window.addEventListener('message', function (ev) {
    var o = dashOrigin();
    if (!o || ev.origin !== o || ev.source !== target()) return;
    var d = ev.data;
    if (!d || d.source !== 'HBB-DASH') return;
    if (d.type === 'settings') { cfg.settings = sanitizeSettings(d.payload, cfg.settings); save(); log('Settings received'); }
    else if (d.type === 'start') { if (!rt.killed) { rt.running = true; log('START from dashboard'); } else log('START ignored: killed'); }
    else if (d.type === 'stop') { rt.running = false; log('STOP from dashboard'); }
    else if (d.type === 'kill') { kill('dashboard'); }
    render();
  });
  function kill(why) { rt.killed = true; rt.running = false; rt.dryRun = true; log('KILL (' + why + ')'); }

  // ---------- betting ----------
  function setInput(el, v) {
    var proto = Object.getPrototypeOf(el), desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, String(v)); else el.value = String(v);
    el.dispatchEvent(new Event('input', {bubbles: true})); el.dispatchEvent(new Event('change', {bubbles: true}));
  }
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  async function placeLive(side, amount) {
    var btn = q(cfg.bet[side.toLowerCase() + 'Btn']), confirm = cfg.bet.confirmBtn ? q(cfg.bet.confirmBtn) : null;
    if (!btn) throw new Error('side button missing');
    if (cfg.bet.confirmBtn && !confirm) throw new Error('confirm button missing');
    var input = q(cfg.bet.amountInput);
    if (input) setInput(input, amount);
    else {
      var chips; try { chips = JSON.parse(cfg.chips || '{}'); } catch (e) { chips = {}; }
      var vals = Object.keys(chips).map(Number).filter(function (n) { return n > 0; }).sort(function (a, b) { return b - a; });
      if (!vals.length) throw new Error('no amount input or chips configured');
      var left = amount, clicks = 0;
      for (var i = 0; i < vals.length; i++) {
        var chip = q(chips[vals[i]]);
        if (!chip) throw new Error('chip ' + vals[i] + ' missing');
        while (left >= vals[i] - 1e-9 && clicks < 60) { chip.click(); left -= vals[i]; clicks++; await wait(60); }
      }
      if (left > 1e-9 || clicks >= 60) throw new Error('cannot compose amount ' + amount + ' from chips');
    }
    await wait(120); btn.click();
    if (confirm) { await wait(150); confirm.click(); }
  }

  async function tick() {
    var p = readPage(), now = Date.now();
    // round tracking
    var rid = p.roundRaw && String(p.roundRaw).trim() ? String(p.roundRaw).trim().slice(0, 40) : null;
    if (!rid) {
      if (rt.lastTimer != null && p.timer != null && p.timer > rt.lastTimer + 5) rt.roundId++;
      rid = String(rt.roundId);
    }
    rt.lastTimer = p.timer;
    var prevRoundId = rt.round.id;
    var rawSig = cardSig(p.dragonCard, p.tigerCard);
    if (rt.round.id !== rid) {
      rt.round = {id: rid, bets: 0, spent: 0, own: {Dragon: 0, Tiger: 0, Tie: 0}, staleSig: prevRoundId !== null ? rawSig : null};
      rt.lastSide = null;
    }
    var cardsFresh = !!(p.dragonCard && p.tigerCard);
    if (cardsFresh && rt.round.staleSig && rawSig === rt.round.staleSig) {
      cardsFresh = false;
    } else if (cardsFresh && rt.round.staleSig && rawSig !== rt.round.staleSig) {
      rt.round.staleSig = null;
    }
    var sendDragonCard = cardsFresh ? p.dragonCard : null;
    var sendTigerCard = cardsFresh ? p.tigerCard : null;
    var sideRead = readSideBets({selectors: cfg.sideSel, payoutSelectors: cfg.sidePayoutSel}, document, window);
    rt.lastSide = sideRead;
    // daily loss
    if (p.balance != null) {
      if (day.start == null) day.start = p.balance;
      try { sessionStorage.setItem('hbb_day', JSON.stringify(day)); } catch (e) {}
    }
    var loss = p.balance != null && day.start != null ? Math.max(0, day.start - p.balance) : 0;
    var S = cfg.settings;
    rt.status = rt.killed ? 'KILLED' : !p.ok ? 'Selector error: ' + p.err.join(',') : rt.running ? (rt.dryRun ? 'Running (dry-run)' : 'LIVE running') : 'Stopped';
    var tot = p.ok ? {Dragon: p.dragon, Tiger: p.tiger, Tie: p.tie} : {Dragon: 0, Tiger: 0, Tie: 0};
    rt.last = {p: p, loss: loss, cards: cardsFresh ? {dragon: sendDragonCard, tiger: sendTigerCard} : null};
    var connOk = !!(dashOrigin() && target());
    send({
      type: 'state',
      timestamp: now,
      roundId: rid,
      timer: p.timer || 0,
      balance: p.balance || 0,
      dragonTotal: tot.Dragon,
      tigerTotal: tot.Tiger,
      tieTotal: tot.Tie,
      running: rt.running && !rt.killed && p.ok,
      dryRun: rt.dryRun,
      statusText: rt.status.slice(0, 90),
      dragonCard: sendDragonCard,
      tigerCard: sendTigerCard,
      sideBetTotals: sideRead.totals,
      marketAvailability: sideRead.availability,
      sideBetPayouts: sideRead.payouts,
      freshnessMs: Math.max(0, Date.now() - sideRead.readAt),
      connectionStatus: connOk ? 'connected' : 'awaiting_dashboard'
    });
    rt.msgs++;
    // decision
    if (rt.running && !rt.killed && p.ok && !rt.busy && p.timer > 0 && p.timer <= S.lastNSeconds) {
      if (loss >= S.maxDailyLoss) { rt.running = false; log('Daily loss limit reached: stopped'); render(); return; }
      if (rt.round.bets >= S.maxBetsPerRound) return;
      var players = {Dragon: Math.max(0, tot.Dragon - rt.round.own.Dragon), Tiger: Math.max(0, tot.Tiger - rt.round.own.Tiger), Tie: Math.max(0, tot.Tie - rt.round.own.Tie)};
      var dec = decide(players, S, p.balance, S.maxBetPerRound - rt.round.spent);
      if (!dec) return;
      rt.busy = true;
      try {
        var verification = 'dry-run';
        if (!rt.dryRun) {
          await placeLive(dec.side, dec.amount);
          await wait(900);
          var after = parseNum((q(cfg.sel.balance) || {}).textContent);
          var dropped = after != null && p.balance - after >= dec.amount * 0.99;
          verification = dropped ? 'live-verified' : 'live-unverified';
          if (!dropped) { rt.running = false; log('Balance did not drop: STOPPED, check manually'); }
        }
        rt.round.bets++; rt.round.spent += dec.amount; rt.round.own[dec.side] += dec.amount;
        log((rt.dryRun ? '[dry] ' : '[LIVE] ') + dec.side + ' ' + dec.amount + ' (' + dec.reason + ')');
        send({type: 'bet', side: dec.side, amount: dec.amount, roundId: rid, time: new Date().toTimeString().slice(0, 8), reason: dec.reason, verification: verification});
      } catch (e) {
        rt.running = false; log('Bet failed: ' + (e && e.message) + ' (stopped)');
      } finally { rt.busy = false; }
    }
    render();
  }

  // ---------- selector picker ----------
  function selectorFor(el) {
    if (el.id && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) return '#' + CSS.escape(el.id);
    var parts = [], cur = el;
    for (var depth = 0; cur && cur.nodeType === 1 && depth < 5; depth++) {
      var s = cur.tagName.toLowerCase();
      var cls = (cur.className && typeof cur.className === 'string' ? cur.className.trim().split(/\s+/) : []).filter(function (c) { return /^[A-Za-z][\w-]{1,30}$/.test(c) && !/\d{3,}/.test(c); }).slice(0, 2);
      if (cls.length) s += '.' + cls.map(function (c) { return CSS.escape(c); }).join('.');
      var sib = cur.parentElement ? Array.prototype.filter.call(cur.parentElement.children, function (n) { return n.tagName === cur.tagName; }) : [];
      if (sib.length > 1) s += ':nth-of-type(' + (sib.indexOf(cur) + 1) + ')';
      parts.unshift(s);
      var cand = parts.join(' > ');
      if (q(cand) === el) return cand;
      cur = cur.parentElement;
    }
    return parts.join(' > ');
  }
  document.addEventListener('click', function (e) {
    if (!rt.pick) return;
    if (ui.host.contains(e.target) || e.composedPath().indexOf(ui.host) > -1) return;
    e.preventDefault(); e.stopPropagation();
    var s = selectorFor(e.target), k = rt.pick;
    rt.pick = null;
    var grp = k.group === 'sel' ? cfg.sel : k.group === 'side' ? cfg.sideSel : k.group === 'sidePayout' ? cfg.sidePayoutSel : cfg.bet;
    grp[k.key] = s; save();
    ui.sheet.style.display = 'flex'; log('Picked ' + k.key + ': ' + s); render(true);
  }, true);

  // ---------- UI (Shadow DOM, mobile first) ----------
  var ui = {};
  function buildUI() {
    var host = document.createElement('div');
    host.style.cssText = 'all:initial;position:fixed;z-index:2147483647;right:0;bottom:0;';
    var root = host.attachShadow({mode: 'open'});
    root.innerHTML = '<style>' +
      '*{box-sizing:border-box;font-family:system-ui,sans-serif}' +
      '.fab{position:fixed;right:12px;bottom:calc(12px + env(safe-area-inset-bottom,0px));width:52px;height:52px;border-radius:50%;border:2px solid #38bdf8;background:#0e131e;color:#f1f5f9;font-weight:700;font-size:13px}' +
      '.dot{position:absolute;top:4px;right:4px;width:12px;height:12px;border-radius:50%;background:#64748b}' +
      '.sheet{position:fixed;left:0;right:0;bottom:0;height:88vh;max-height:88vh;display:none;flex-direction:column;background:#070a10;color:#f1f5f9;border-top:2px solid #38bdf8;border-radius:16px 16px 0 0;padding-bottom:env(safe-area-inset-bottom,0px)}' +
      '.bar{display:flex;gap:6px;padding:10px;border-bottom:1px solid #1e293b;align-items:center}.bar b{flex:1;font-size:14px}' +
      '.tabs{display:flex}.tabs button{flex:1;padding:12px 4px;background:none;border:0;border-bottom:3px solid transparent;color:#94a3b8;font-size:14px}.tabs button.on{color:#fff;border-color:#38bdf8}' +
      '.body{flex:1;overflow:auto;padding:12px;-webkit-overflow-scrolling:touch}' +
      'button.b{min-height:44px;padding:0 14px;border-radius:10px;border:1px solid #334155;background:#141b29;color:#f1f5f9;font-size:14px}' +
      'button.kill{background:#b91c1c;border-color:#ef4444;font-weight:700;width:100%;min-height:56px;font-size:17px;margin:8px 0}' +
      'button.go{background:#047857;border-color:#10b981}.row{display:flex;gap:8px;margin:8px 0}.row>*{flex:1}' +
      'input,textarea{width:100%;min-height:40px;padding:8px;border-radius:8px;border:1px solid #334155;background:#0e131e;color:#f1f5f9;font-size:14px}' +
      'label{display:block;font-size:12px;color:#94a3b8;margin-top:10px}.sf{display:flex;gap:6px}.sf input{flex:1}.sf button{min-height:40px}' +
      '.card{background:#0e131e;border:1px solid #1e293b;border-radius:10px;padding:10px;margin:8px 0;font-size:13px;line-height:1.5}' +
      '.warn{background:#7f1d1d;border-color:#ef4444}.ok{color:#34d399}.mono{font-family:ui-monospace,monospace;font-size:12px;white-space:pre-wrap;word-break:break-all}' +
      'iframe{width:100%;height:100%;min-height:60vh;border:1px solid #1e293b;border-radius:10px;background:#000}' +
      '@media(prefers-reduced-motion:reduce){*{transition:none!important}}</style>' +
      '<button class="fab" aria-label="Open HBB panel">HBB<span class="dot"></span></button>' +
      '<div class="sheet" role="dialog" aria-label="HBB panel"><div class="bar"><b>HBB Mobile <span data-k="mode"></span></b><button class="b" data-a="close">Close</button></div>' +
      '<div class="tabs"><button data-t="ctl" class="on">Control</button><button data-t="set">Setup</button><button data-t="dash">Dashboard</button></div>' +
      '<div class="body" data-p="ctl"></div><div class="body" data-p="set" style="display:none"></div><div class="body" data-p="dash" style="display:none"></div></div>';
    document.body.appendChild(host);
    ui.host = host; ui.root = root; ui.sheet = root.querySelector('.sheet'); ui.fab = root.querySelector('.fab'); ui.dot = root.querySelector('.dot');
    ui.p = {ctl: root.querySelector('[data-p=ctl]'), set: root.querySelector('[data-p=set]'), dash: root.querySelector('[data-p=dash]')};
    ui.tab = 'ctl';
    ui.fab.onclick = function () { ui.sheet.style.display = 'flex'; render(true); };
    root.querySelector('[data-a=close]').onclick = function () { ui.sheet.style.display = 'none'; };
    Array.prototype.forEach.call(root.querySelectorAll('[data-t]'), function (b) {
      b.onclick = function () { ui.tab = b.getAttribute('data-t'); render(true); };
    });
    buildSetup(); buildDash(); buildControl();
  }

  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]; }); }

  function buildControl() {
    var el = ui.p.ctl;
    el.innerHTML = '<div class="card" data-k="status"></div><button class="b kill" data-a="kill">KILL BOT</button>' +
      '<div class="row"><button class="b go" data-a="start">Start</button><button class="b" data-a="stop">Stop</button></div>' +
      '<div class="row"><button class="b" data-a="dry"></button><button class="b" data-a="unkill">Reset kill</button></div>' +
      '<div class="card" data-k="live"></div><div class="card mono" data-k="log"></div>';
    el.querySelector('[data-a=kill]').onclick = function () { kill('panel'); render(); };
    el.querySelector('[data-a=start]').onclick = function () {
      if (rt.killed) { log('Reset kill first'); return render(); }
      var p = readPage();
      if (!p.ok) { log('Cannot start: fix selectors (' + p.err.join(',') + ')'); return render(); }
      if (!rt.dryRun && !dashOrigin()) { log('Cannot start LIVE without dashboard URL'); return render(); }
      rt.running = true; log('Started'); render();
    };
    el.querySelector('[data-a=stop]').onclick = function () { rt.running = false; log('Stopped'); render(); };
    el.querySelector('[data-a=unkill]').onclick = function () { rt.killed = false; log('Kill reset (still stopped, dry-run)'); render(); };
    el.querySelector('[data-a=dry]').onclick = function () {
      if (!rt.dryRun) { rt.dryRun = true; rt.running = false; log('Dry-run ON'); return render(); }
      var need = ['dragonBtn', 'tigerBtn'].some(function (k) { return !cfg.bet[k]; }) || (!cfg.bet.amountInput && !cfg.chips);
      if (need) { log('Configure bet buttons and amount input/chips first (Setup tab)'); return render(); }
      var a = window.prompt('LIVE places real bets on this page. Only on a table you own or have permission to automate.\nType exactly: I CONFIRM LIVE');
      if (a === 'I CONFIRM LIVE') { rt.dryRun = false; rt.running = false; log('Dry-run OFF (LIVE armed, press Start)'); } else log('Live not enabled');
      render();
    };
  }

  function buildSetup() {
    var el = ui.p.set, h = '<label>Dashboard URL (https, your deployed HBB app)</label><input data-f="dashboardUrl" inputmode="url" placeholder="https://your-dashboard.example/">' +
      '<div class="card" data-k="origin"></div><h4>Read selectors (tap Pick, then tap the number on the page)</h4>';
    SEL_KEYS.forEach(function (k) {
      var opt = k === 'roundId' || k === 'tie' || k === 'dragonCard' || k === 'tigerCard';
      h += '<label>' + k + (opt ? ' (optional)' : '') + '</label><div class="sf"><input data-g="sel" data-f="' + k + '"><button class="b" data-pick="sel:' + k + '">Pick</button></div>';
    });
    h += '<details class="card"><summary><b>Side Bet Selectors (35 markets · read-only, optional)</b></summary><p class="mono">Leave empty for markets not present on your table. Missing markets stay null (never 0) and zero bet clicks are ever made on side bets.</p>';
    SIDE_SPECS.forEach(function (sp) {
      h += '<label>' + esc(sp.label) + ' (' + esc(sp.key) + ')</label><div class="sf"><input data-g="sideSel" data-f="' + esc(sp.key) + '" placeholder="Unconfigured total selector"><button class="b" data-pick="side:' + esc(sp.key) + '">Pick</button></div>';
    });
    h += '</details>';
    h += '<h4>Bet controls (only needed for LIVE)</h4>';
    BET_KEYS.forEach(function (k) { h += '<label>' + k + '</label><div class="sf"><input data-g="bet" data-f="' + k + '"><button class="b" data-pick="bet:' + k + '">Pick</button></div>'; });
    h += '<label>Chips JSON if no amount input, e.g. {"10":".chip10","100":".chip100"}</label><textarea rows="3" data-f="chips"></textarea>' +
      '<div class="row"><button class="b go" data-a="save">Save</button><button class="b" data-a="test">Test read</button></div><div class="card mono" data-k="test"></div>' +
      '<div class="card mono" data-k="settings"></div>';
    el.innerHTML = h;
    el.querySelector('[data-f=dashboardUrl]').value = cfg.dashboardUrl;
    el.querySelector('[data-f=chips]').value = cfg.chips;
    Array.prototype.forEach.call(el.querySelectorAll('input[data-g]'), function (i) { i.value = (cfg[i.getAttribute('data-g')] || {})[i.getAttribute('data-f')] || ''; });
    Array.prototype.forEach.call(el.querySelectorAll('[data-pick]'), function (b) {
      b.onclick = function () {
        var rawPick = b.getAttribute('data-pick'), idx = rawPick.indexOf(':');
        rt.pick = {group: rawPick.slice(0, idx), key: rawPick.slice(idx + 1)};
        ui.sheet.style.display = 'none'; log('Pick mode: tap the element for ' + rt.pick.key);
      };
    });
    el.querySelector('[data-a=save]').onclick = function () {
      var u = el.querySelector('[data-f=dashboardUrl]').value.trim();
      if (u && !/^https:\/\//i.test(u) && !/^http:\/\/(localhost|127\.0\.0\.1)/i.test(u)) { el.querySelector('[data-k=test]').textContent = 'Dashboard URL must be https (or localhost).'; return; }
      cfg.dashboardUrl = u; cfg.chips = el.querySelector('[data-f=chips]').value;
      Array.prototype.forEach.call(el.querySelectorAll('input[data-g]'), function (i) { cfg[i.getAttribute('data-g')][i.getAttribute('data-f')] = i.value.trim(); });
      save(); buildDash(); render(true); el.querySelector('[data-k=test]').textContent = 'Saved.';
    };
    el.querySelector('[data-a=test]').onclick = function () {
      var p = readPage();
      var sb = readSideBets({selectors: cfg.sideSel, payoutSelectors: cfg.sidePayoutSel}, document, window);
      el.querySelector('[data-k=test]').textContent =
        'dragonCard: ' + fmtCard(p.dragonCard) + ' | tigerCard: ' + fmtCard(p.tigerCard) + '\n' +
        'sideBets active: ' + sb.availableCount + '/' + sb.totalCount +
        (sb.diagnostics.length ? '\nside diagnostics: ' + sb.diagnostics.slice(0, 6).join(' ; ') : '') + '\n' +
        JSON.stringify(p, null, 1);
    };
  }

  function buildDash() {
    var el = ui.p.dash, o = dashOrigin();
    if (!o) { el.innerHTML = '<div class="card">Set the Dashboard URL in Setup first.</div>'; ui.frame = null; return; }
    el.innerHTML = '<div class="card">In the dashboard, Live / Import tab: lock origin <b>' + esc(location.origin) + '</b>. Keep Dry-Run ON.</div>' +
      '<div class="row"><button class="b" data-a="open">Open in new tab</button><button class="b" data-a="reload">Reload</button></div><iframe title="HBB dashboard" referrerpolicy="no-referrer"></iframe>';
    ui.frame = el.querySelector('iframe'); ui.frame.src = cfg.dashboardUrl;
    el.querySelector('[data-a=open]').onclick = function () { rt.win = window.open(cfg.dashboardUrl, 'hbb_dash'); log(rt.win ? 'Dashboard tab opened' : 'Popup blocked'); render(); };
    el.querySelector('[data-a=reload]').onclick = function () { ui.frame.src = cfg.dashboardUrl; };
  }

  function render(full) {
    if (!ui.root) return;
    var $ = function (k) { return ui.root.querySelector('[data-k=' + k + ']'); };
    ui.dot.style.background = rt.killed ? '#ef4444' : rt.running ? (rt.dryRun ? '#38bdf8' : '#ef4444') : '#64748b';
    $('mode').textContent = rt.dryRun ? '- DRY-RUN' : '- LIVE';
    $('mode').style.color = rt.dryRun ? '#34d399' : '#ef4444';
    var l = rt.last, p = l && l.p;
    var cards = l && l.cards;
    var cardsText = cards && cards.dragon && cards.tiger
      ? 'Dragon ' + fmtCard(cards.dragon) + ' vs Tiger ' + fmtCard(cards.tiger)
      : 'Cards: not visible';
    var sideInfo = rt.lastSide
      ? 'Side bets: ' + rt.lastSide.availableCount + '/' + rt.lastSide.totalCount + ' active'
      : 'Side bets: awaiting read (0/35)';
    $('status').innerHTML = '<b>' + esc(rt.status) + '</b><br>Timer ' + (p && p.timer != null ? p.timer + 's' : '?') + ' | Balance ' + (p && p.balance != null ? p.balance : '?') +
      '<br>D ' + (p && p.dragon != null ? p.dragon : '?') + ' | T ' + (p && p.tiger != null ? p.tiger : '?') + ' | Tie ' + (p ? p.tie : '?') +
      '<br>' + esc(cardsText) + ' | ' + esc(sideInfo) +
      '<br>Round ' + esc(rt.round.id) + ': bets ' + rt.round.bets + ', spent ' + rt.round.spent + ' | Day loss ' + (l ? l.loss : 0) + ' / ' + cfg.settings.maxDailyLoss;
    var live = $('live'); live.className = 'card' + (rt.dryRun ? '' : ' warn');
    live.innerHTML = rt.dryRun ? '<span class="ok">DRY-RUN: no clicks are made, bets are only reported.</span>' : '<b>LIVE ARMED: real clicks on this page.</b>';
    $('log').textContent = rt.log.join('\n') || 'Log is empty.';
    ui.root.querySelector('[data-a=dry]').textContent = rt.dryRun ? 'Turn Dry-run OFF' : 'Back to Dry-run';
    $('origin').textContent = 'Dashboard origin: ' + (dashOrigin() || 'not set') + ' | Lock THIS in dashboard: ' + location.origin + ' | msgs sent: ' + rt.msgs;
    $('settings').textContent = 'Active bot settings (from dashboard):\n' + JSON.stringify(cfg.settings);
    if (full) {
      Array.prototype.forEach.call(ui.root.querySelectorAll('[data-t]'), function (b) { b.classList.toggle('on', b.getAttribute('data-t') === ui.tab); });
      Object.keys(ui.p).forEach(function (k) { ui.p[k].style.display = k === ui.tab ? '' : 'none'; });
      if (ui.tab === 'set') Array.prototype.forEach.call(ui.p.set.querySelectorAll('input[data-g]'), function (i) { i.value = (cfg[i.getAttribute('data-g')] || {})[i.getAttribute('data-f')] || ''; });
    }
  }

  buildUI(); render(true);
  var mutationTimer = null;
  if (typeof MutationObserver === 'function') {
    try {
      var observer = new MutationObserver(function (mutations) {
        var relevant = false;
        for (var i = 0; i < mutations.length; i++) {
          var t = mutations[i].target;
          if (!ui.host || (t !== ui.host && !ui.host.contains(t))) { relevant = true; break; }
        }
        if (!relevant || mutationTimer) return;
        mutationTimer = setTimeout(function () {
          mutationTimer = null;
          tick().catch(function () {});
        }, 180);
      });
      observer.observe(document.body, {childList: true, subtree: true, characterData: true, attributes: true});
    } catch (e) {}
  }
  setInterval(function () { tick().catch(function (e) { rt.running = false; log('Error: ' + (e && e.message)); }); }, 1000);
})();
