// ==UserScript==
// @name         HBB Mobile Bridge (Dragon Tiger House Exposure Bot)
// @namespace    hbb.local
// @version      1.2.0
// @description  Mobile-friendly userscript: reads main & side bet table totals from YOUR page, feeds the HBB dashboard, mirrors the bot strategy, Dry-run ON by default.
// @match        https://YOUR-SITE.example/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      *
// @run-at       document-start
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
  var SHARED_EXPOSURE_KEY = 'hbb_shared_admin_exposure_v1';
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
  function sharedExposure(get, val) {
    var serialized = get ? null : JSON.stringify(val);
    try {
      if (typeof GM_getValue === 'function' && get) return GM_getValue(SHARED_EXPOSURE_KEY, null);
      if (typeof GM_setValue === 'function' && !get) return GM_setValue(SHARED_EXPOSURE_KEY, serialized);
    } catch (e) {}
    try {
      if (get) return localStorage.getItem(SHARED_EXPOSURE_KEY);
      localStorage.setItem(SHARED_EXPOSURE_KEY, serialized);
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

  function parseBalanceText(text) {
    if (text == null) return null;
    var s = String(text).trim();
    var m = s.match(/(?:balance|wallet|\bbal\b|credits?|funds)\s*[:=\-]?\s*([₹$€£¥]?\s*\d[\d,]*(?:\.\d+)?(?:\s*[km])?)/i);
    if (m) return parseNum(m[1]);
    return parseNum(s);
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

  function parseCompactCardToken(raw) {
    if (!raw || typeof raw !== 'string') return {rank: null, suit: null};
    var clean = raw.trim().replace(/^0+(?=[1-9])/, '');
    if (!clean || /^(back|card[_-]?back|none|empty|null)$/i.test(clean)) return {rank: null, suit: null};
    // Double-suit Indian exchange codes: 10SS, 1SS, KHH, QDD, JCC, ASS (never matches '10s' seconds)
    var m = clean.match(/^(10|[2-9]|[AJQKajqk]|1)[_\-]?([SHDCshdc])\2$/);
    if (m) {
      var rk = m[1] === '1' ? 1 : rankFromToken(m[1]);
      var st = SUIT_LETTER_MAP[m[2].toUpperCase()] || null;
      if (rk != null && st != null) return {rank: rk, suit: st};
    }
    // Single uppercase suit codes: 10S, AS, 1S, KH (never lowercase '10s')
    m = clean.match(/^(10|[2-9]|[AJQK]|1)[_\-]?([SHDC])$/);
    if (m) {
      var rkUp = m[1] === '1' ? 1 : rankFromToken(m[1]);
      var stUp = SUIT_LETTER_MAP[m[2]] || null;
      if (rkUp != null && stUp != null) return {rank: rkUp, suit: stUp};
    }
    // Suit-first uppercase codes: S10, H1, HA, D10, CK, SS10
    m = clean.match(/^([SHDC])\1?[_\-]?(10|[2-9]|[AJQK]|1)$/);
    if (m) {
      var st2 = SUIT_LETTER_MAP[m[1]] || null;
      var rk2 = m[2] === '1' ? 1 : rankFromToken(m[2]);
      if (rk2 != null && st2 != null) return {rank: rk2, suit: st2};
    }
    return {rank: null, suit: null};
  }

  function parseCardText(str) {
    if (!str) return {rank: null, suit: null};
    var s = String(str).trim();
    if (!s) return {rank: null, suit: null};
    var compact = parseCompactCardToken(s);
    if (compact.rank != null) return compact;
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
    var compact = parseCompactCardToken(base);
    if (compact.rank != null) return compact;
    var suit = suitFromSymbolOrWord(base);
    var rank = null;
    var m = base.match(/(?:^|[^A-Za-z0-9])(ace|jack|queen|king)(?:$|[^A-Za-z0-9])/i);
    if (m) rank = rankFromToken(m[1]);
    if (rank == null || suit == null) {
      m = base.match(/(?:^|[^A-Za-z0-9])(10|[2-9]|[AJQKajqk]|1)[_\-]?([SHDCshdc])\2?(?:$|[^A-Za-z0-9])/);
      if (m) {
        if (rank == null) rank = m[1] === '1' ? 1 : rankFromToken(m[1]);
        if (suit == null) suit = SUIT_LETTER_MAP[m[2].toUpperCase()] || null;
      }
    }
    if (rank == null || suit == null) {
      m = base.match(/(?:^|[^A-Za-z0-9])([SHDCshdc])\1?[_\-]?(10|[2-9]|[AJQKajqk]|1)(?:$|[^A-Za-z0-9])/);
      if (m) {
        if (suit == null) suit = SUIT_LETTER_MAP[m[1].toUpperCase()] || null;
        if (rank == null) rank = m[2] === '1' ? 1 : rankFromToken(m[2]);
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

    var attrNames = ['aria-label', 'title', 'alt', 'data-card', 'data-value'];
    for (var i = 0; i < nodes.length; i++) {
      for (var a = 0; a < attrNames.length; a++) {
        var val = getCardAttr(nodes[i], attrNames[a]);
        if (val) apply(parseCardText(val));
        if (rank != null && suit != null) return {rank: rank, suit: suit};
      }
      var dRank = getCardAttr(nodes[i], 'data-rank');
      if (dRank && rank == null) {
        var rr = /^(1|11|12|13)$/.test(dRank.trim()) ? Number(dRank.trim()) : rankFromToken(dRank);
        if (rr != null && rr >= 1 && rr <= 13) rank = rr;
      }
      var dSuit = getCardAttr(nodes[i], 'data-suit');
      if (dSuit && suit == null) {
        var su = dSuit.trim().toUpperCase();
        suit = suitFromSymbolOrWord(dSuit) || SUIT_LETTER_MAP[su] || null;
      }
      if (rank != null && suit != null) return {rank: rank, suit: suit};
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

  function scanVisibleDealtCards(docsInput, ignoreRoot) {
    var result = {dragonCard: null, tigerCard: null};
    var docList = Array.isArray(docsInput) ? docsInput : (docsInput ? [docsInput] : []);
    if (!docList.length) return result;

    var candidates = [];
    function isInsideIgnored(el) {
      if (!el) return true;
      if (ignoreRoot && typeof ignoreRoot.contains === 'function' && ignoreRoot.contains(el)) return true;
      var cur = el;
      for (var d = 0; cur && d < 6; d++, cur = cur.parentElement) {
        var h = hintOf(cur);
        if (/hbb-|card[-_]?back|face[-_]?back|backside|roadmap|history|trend|bead|stats|scoreboard/.test(h)) {
          return true;
        }
      }
      return false;
    }

    for (var di = 0; di < docList.length; di++) {
      var d = docList[di];
      if (!d || !d.body || typeof d.body.querySelectorAll !== 'function') continue;
      var els = [];
      try {
        els = d.body.querySelectorAll('img, [data-card], [data-rank], [class*="card"], [class*="Card"], [id*="card"], [id*="Card"]');
      } catch (e) {
        continue;
      }
      for (var ei = 0; ei < els.length; ei++) {
        var el = els[ei];
        if (!el || isInsideIgnored(el) || !isShown(el)) continue;
        // Skip elements already nested inside a selected candidate element
        var nested = false;
        for (var ci = 0; ci < candidates.length; ci++) {
          if (typeof candidates[ci].el.contains === 'function' && candidates[ci].el.contains(el)) {
            nested = true;
            break;
          }
        }
        if (nested) continue;
        var parsed = parseCard(el);
        if (!parsed || parsed.rank == null) continue;
        var sideHint = '';
        var cur = el;
        for (var up = 0; cur && up < 4; up++, cur = cur.parentElement) {
          var meta = hintOf(cur) + ' ' + flat(cur.textContent).slice(0, 80).toLowerCase();
          var hasD = /\b(?:dragon|d[-_]?card|card[-_]?1|c1)\b/.test(meta);
          var hasT = /\b(?:tiger|t[-_]?card|card[-_]?2|c2)\b/.test(meta);
          if (hasD && !hasT) { sideHint = 'dragon'; break; }
          if (hasT && !hasD) { sideHint = 'tiger'; break; }
        }
        candidates.push({el: el, card: parsed, sideHint: sideHint});
      }
    }

    var unhinted = [];
    for (var k = 0; k < candidates.length; k++) {
      var c = candidates[k];
      if (c.sideHint === 'dragon' && !result.dragonCard) result.dragonCard = c.card;
      else if (c.sideHint === 'tiger' && !result.tigerCard) result.tigerCard = c.card;
      else if (!c.sideHint) unhinted.push(c.card);
    }
    if (!result.dragonCard && unhinted.length >= 1) result.dragonCard = unhinted.shift();
    if (!result.tigerCard && unhinted.length >= 1) result.tigerCard = unhinted.shift();
    return result;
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

  var SIDE_BET_EXTENDED_SPECS = [
    {key: 'dragon.big', group: 'dragon', label: 'Dragon Big (8-K)'},
    {key: 'dragon.small', group: 'dragon', label: 'Dragon Small (A-6)'},
    {key: 'tiger.big', group: 'tiger', label: 'Tiger Big (8-K)'},
    {key: 'tiger.small', group: 'tiger', label: 'Tiger Small (A-6)'},
    {key: 'suitedTie', group: 'suited_tie', label: 'Suited Tie'}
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

  function createExtendedSideBetSelectorConfig() {
    return SIDE_BET_EXTENDED_SPECS.map(function (sp) {
      return {
        key: sp.key,
        group: sp.group,
        label: sp.label,
        selector: '',
        payoutSelector: '',
        verified: false
      };
    });
  }

  var SIDE_BET_MARKET_KEYS = createSideBetSelectorConfig().map(function (s) { return s.key; });

  function createEmptyRankTotals() {
    var r = {}, i;
    for (i = 0; i < RANK_LABELS.length; i++) r[RANK_LABELS[i]] = null;
    return r;
  }

  function createEmptySideBetTotals() {
    return {
      dragon: {big: null, small: null, even: null, odd: null, red: null, black: null, ranks: createEmptyRankTotals()},
      tiger: {big: null, small: null, even: null, odd: null, red: null, black: null, ranks: createEmptyRankTotals()},
      pair: null,
      suitedTie: null
    };
  }

  function setSideBetValue(totals, key, val) {
    if (key === 'pair') { totals.pair = val; return; }
    if (key === 'suitedTie') { totals.suitedTie = val; return; }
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
        var isJsdom = !!(win && win.navigator && /jsdom/i.test(String(win.navigator.userAgent || '')));
        if (rect && (rect.width <= 0 || rect.height <= 0) && !isJsdom) {
          return {available: false, status: 'hidden', diagnostic: 'Market element has zero rendered dimensions'};
        }
      } catch (e) {}
    }
    return {available: true, status: 'active', diagnostic: 'Verified active in DOM'};
  }

  function normalizeSelectorSpecs(config) {
    var base = createSideBetSelectorConfig().concat(createExtendedSideBetSelectorConfig());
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
    var baseKeySet = {};
    for (var bk = 0; bk < SIDE_BET_MARKET_KEYS.length; bk++) baseKeySet[SIDE_BET_MARKET_KEYS[bk]] = true;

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
      if (baseKeySet[spec.key]) availableCount++;
    }

    return {
      totals: totals,
      availability: availability,
      payouts: payouts,
      availableCount: availableCount,
      totalCount: SIDE_BET_MARKET_KEYS.length,
      diagnostics: diagnostics,
      readAt: Date.now()
    };
  }

  // ---------- auto setup: find selectors by itself (pure DOM, unit-tested with jsdom) ----------
  function cssEsc(x) { return (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(x) : String(x).replace(/[^\w-]/g, '\\$&'); }
  function flat(x) { return String(x == null ? '' : x).replace(/\s+/g, ' ').trim(); }
  function getClassStr(el) {
    if (!el) return '';
    if (typeof el.className === 'string') return el.className;
    if (el.className && typeof el.className.baseVal === 'string') return el.className.baseVal;
    return (el.getAttribute && el.getAttribute('class')) || '';
  }
  function hintOf(el) {
    if (!el || !el.getAttribute) return '';
    return ((el.id || '') + ' ' + getClassStr(el) + ' ' + (el.getAttribute('data-testid') || '') + ' ' + (el.getAttribute('name') || '')).toLowerCase();
  }
  function ownText(el) {
    var t = '', i, n = el.childNodes || [];
    for (i = 0; i < n.length; i++) if (n[i].nodeType === 3) t += n[i].nodeValue;
    return flat(t);
  }
  function isShown(el) {
    try { var st = el.ownerDocument.defaultView.getComputedStyle(el); return st.display !== 'none' && st.visibility !== 'hidden'; } catch (e) { return true; }
  }
  function isNumText(t) { return t.length > 0 && t.length <= 16 && /^[^A-Za-z]*\d[\d.,\s]*[kKmM]?\s*[^A-Za-z\d]{0,3}$/.test(t); }

  function cssPath(el, doc) {
    function one(sel) { try { return doc.querySelector(sel); } catch (e) { return null; } }
    if (el.id && doc.querySelectorAll('#' + cssEsc(el.id)).length === 1) return '#' + cssEsc(el.id);
    var parts = [], cur = el;
    for (var depth = 0; cur && cur.nodeType === 1 && depth < 6; depth++) {
      var s = cur.tagName.toLowerCase();
      var clsStr = getClassStr(cur).trim();
      var cls = (clsStr ? clsStr.split(/\s+/) : []).filter(function (c) { return /^[A-Za-z][\w-]{1,30}$/.test(c) && !/\d{3,}/.test(c); }).slice(0, 2);
      if (cls.length) s += '.' + cls.map(cssEsc).join('.');
      var sib = cur.parentElement ? Array.prototype.filter.call(cur.parentElement.children, function (n) { return n.tagName === cur.tagName; }) : [];
      if (sib.length > 1) s += ':nth-of-type(' + (sib.indexOf(cur) + 1) + ')';
      parts.unshift(s);
      var cand = parts.join(' > ');
      if (one(cand) === el) return cand;
      cur = cur.parentElement;
    }
    return parts.join(' > ');
  }

  var SIDE_LABEL = {
    Dragon: /^[^a-z\d]*(dragon|ड्रैगन)\b[^a-z]{0,12}$/i,
    Tiger: /^[^a-z\d]*(tiger|टाइगर)\b[^a-z]{0,12}$/i,
    Tie: /^[^a-z\d]*(tie|टाई)\b[^a-z]{0,12}$/i
  };

  function matchSideMarketText(txt) {
    var t = flat(txt).toLowerCase();
    if (!t || t.length > 36) return null;
    if (/^(dragon|d)\s*big(\s*\(?8\s*[-–]\s*k\)?)?$/i.test(t)) return 'dragon.big';
    if (/^(dragon|d)\s*small(\s*\(?a\s*[-–]\s*6\)?)?$/i.test(t)) return 'dragon.small';
    if (/^(dragon|d)\s*(even|ev)$/i.test(t)) return 'dragon.even';
    if (/^(dragon|d)\s*(odd|od)$/i.test(t)) return 'dragon.odd';
    if (/^(dragon|d)\s*red$/i.test(t)) return 'dragon.red';
    if (/^(dragon|d)\s*black$/i.test(t)) return 'dragon.black';
    if (/^(tiger|t)\s*big(\s*\(?8\s*[-–]\s*k\)?)?$/i.test(t)) return 'tiger.big';
    if (/^(tiger|t)\s*small(\s*\(?a\s*[-–]\s*6\)?)?$/i.test(t)) return 'tiger.small';
    if (/^(tiger|t)\s*(even|ev)$/i.test(t)) return 'tiger.even';
    if (/^(tiger|t)\s*(odd|od)$/i.test(t)) return 'tiger.odd';
    if (/^(tiger|t)\s*red$/i.test(t)) return 'tiger.red';
    if (/^(tiger|t)\s*black$/i.test(t)) return 'tiger.black';
    if (/^(suited\s*tie|s\.?\s*tie)$/i.test(t)) return 'suitedTie';
    if (/^(pair|dt\s*pair|dragon\s*tiger\s*pair|any\s*pair)$/i.test(t)) return 'pair';
    var rm = t.match(/^(dragon|tiger)\s*(?:rank\s*)?(a|ace|[2-9]|10|j|jack|q|queen|k|king)$/i);
    if (rm) {
      var rk = rankFromToken(rm[2]);
      if (rk != null) return rm[1].toLowerCase() + '.rank.' + RANK_LABELS[rk - 1];
    }
    return null;
  }

  function contextSideOf(el) {
    var cur = el;
    for (var d = 0; cur && d < 5; d++, cur = cur.parentElement) {
      var h = hintOf(cur);
      var hasD = /dragon/i.test(h);
      var hasT = /tiger/i.test(h);
      if (hasD && !hasT) return 'dragon';
      if (hasT && !hasD) return 'tiger';
    }
    return null;
  }

  function autoDetect(doc) {
    var res = {sel: {}, bet: {}, sideSel: {}, chips: '', found: [], sideFound: [], sideMissing: [], sideExtendedFound: [], sideExtendedMissing: [], missing: []};
    if (!doc || !doc.body) return res;
    var all = Array.prototype.filter.call(doc.body.querySelectorAll('*'), function (e) {
      return !/^(SCRIPT|STYLE|NOSCRIPT|SVG|PATH|HEAD)$/i.test(e.tagName) && isShown(e);
    });
    var leaves = all.filter(function (e) { return e.children.length === 0; });
    function put(group, key, el, why) {
      var sel = cssPath(el, doc);
      (group === 'sel' ? res.sel : res.bet)[key] = sel;
      res.found.push({group: group, key: key, sel: sel, preview: flat(el.textContent || el.value || '').slice(0, 24), why: why || ''});
    }

    // 1) side labels
    var labels = [];
    all.forEach(function (e) {
      var own = ownText(e), full = e.children.length === 0 ? flat(e.textContent) : '';
      Object.keys(SIDE_LABEL).forEach(function (side) {
        if ((own && own.length <= 26 && SIDE_LABEL[side].test(own)) || (full && full.length <= 26 && SIDE_LABEL[side].test(full))) labels.push({side: side, el: e});
      });
    });
    function labelFor(side) { return labels.filter(function (l) { return l.side === side; }); }

    function isRejectedNumericCandidate(el) {
      var t = flat(el.textContent);
      var ownParent = el.parentElement ? ownText(el.parentElement) : '';
      var h = hintOf(el) + ' ' + hintOf(el.parentElement);
      if (/[:x×%]/i.test(t)) return true;
      if (/\b(player|players|user|users|online|people|person)\b/i.test(t + ' ' + ownParent + ' ' + h)) return true;
      if (/\b(odds|payout|rate|ratio|multi|multiplier)\b/i.test(h + ' ' + ownParent)) return true;
      var hasCurrency = /[₹$€£¥]/.test(t);
      if (!hasCurrency && /^\s*\d{1,2}\.\d{2}\s*$/.test(t) && !/total|amount|stake|pool|sum|bet|balance|wallet|\bamt\b/.test(h)) {
        return true;
      }
      return false;
    }

    function scoreTotal(el) {
      if (isRejectedNumericCandidate(el)) return -99;
      var t = flat(el.textContent), h = hintOf(el) + ' ' + hintOf(el.parentElement), sc = 0;
      if (/total|amount|stake|pool|sum|bet|chip|coin|money|\bamt\b/.test(h)) sc += 3;
      if (/\bodds\b|payout|rate|ratio|multi|player|user|count/.test(h)) sc -= 6;
      if (/[:x×%]/i.test(t)) sc -= 6;
      var v = parseNum(t);
      if (v != null && v < 20 && /\.\d{1,2}$/.test(t)) sc -= 1;
      return sc;
    }
    function numberNear(label, stopIfOther, maxDepth) {
      var P = label.parentElement;
      for (var d = 0; P && d < maxDepth; d++, P = P.parentElement) {
        if (stopIfOther && labels.some(function (l) { return l.el !== label && l.side !== stopIfOther && P.contains(l.el); })) break;
        var best = null, bestSc = -99;
        Array.prototype.forEach.call(P.querySelectorAll('*'), function (e) {
          if (e.children.length !== 0 || e === label || label.contains(e) || e.contains(label) || !isShown(e)) return;
          var t = flat(e.textContent);
          if (!isNumText(t) || parseNum(t) == null) return;
          if (isRejectedNumericCandidate(e)) return;
          var sc = scoreTotal(e);
          if (sc > bestSc) { best = e; bestSc = sc; }
        });
        if (best && bestSc > -3) return best;
      }
      return null;
    }

    // 2) totals + bet buttons + cards
    ['Dragon', 'Tiger', 'Tie'].forEach(function (side) {
      var key = side.toLowerCase(), cands = labelFor(side), i, tot = null, lab = null;
      for (i = 0; i < cands.length && !tot; i++) { tot = numberNear(cands[i].el, side, 4); if (tot) lab = cands[i].el; }
      if (tot) put('sel', key, tot, 'next to "' + side + '"');
      var host = lab || (cands[0] && cands[0].el);
      if (host && side !== 'Tie') {
        var n = host, clickable = null;
        for (var d = 0; n && d < 4 && !clickable; d++, n = n.parentElement) {
          if (/^(BUTTON|A)$/.test(n.tagName) || n.getAttribute('role') === 'button' || n.hasAttribute('onclick') || /btn|button|bet-?(area|zone|box|spot|cell)|click/.test(hintOf(n))) clickable = n;
        }
        put('bet', key + 'Btn', clickable || host, clickable ? 'clickable' : 'label itself');
      } else if (host) {
        var m = host, cl2 = null;
        for (var e2 = 0; m && e2 < 4 && !cl2; e2++, m = m.parentElement) {
          if (/^(BUTTON|A)$/.test(m.tagName) || m.getAttribute('role') === 'button' || m.hasAttribute('onclick') || /btn|button|bet-?(area|zone|box|spot|cell)|click/.test(hintOf(m))) cl2 = m;
        }
        put('bet', 'tieBtn', cl2 || host, cl2 ? 'clickable' : 'label itself');
      }
      var cardEl = null;
      all.forEach(function (e) {
        if (cardEl) return;
        var cardHint = hintOf(e) + ' ' + getCardAttr(e, 'src') + ' ' + getCardAttr(e, 'alt') + ' ' + hintOf(e.parentElement);
        if (!/card|playing|result[-_]?img|c1|c2/i.test(cardHint)) return;
        var up = e, ok = false;
        for (var k = 0; up && k < 4; k++, up = up.parentElement) {
          var uh = hintOf(up);
          if (uh.indexOf(key) > -1) { ok = true; break; }
          if (up.children && up.children.length <= 4 && new RegExp('\\b' + key + '\\b', 'i').test(flat(up.textContent))) {
            ok = true; break;
          }
        }
        if (ok && parseCard(e)) cardEl = e;
      });
      if (cardEl) put('sel', key + 'Card', cardEl, 'card');
    });
    if (!res.sel.dragonCard && !res.sel.tigerCard) {
      var dealtCards = all.filter(function (e) {
        var ch = hintOf(e) + ' ' + getCardAttr(e, 'src') + ' ' + hintOf(e.parentElement);
        return /card|video[-_]?cards/i.test(ch) && (e.tagName === 'IMG' || e.children.length <= 2) && parseCard(e);
      });
      var uniqCards = [];
      for (var dci = 0; dci < dealtCards.length; dci++) {
        var dc = dealtCards[dci];
        if (!uniqCards.some(function (u) { return u === dc || u.contains(dc) || dc.contains(u); })) {
          uniqCards.push(dc);
        }
      }
      if (uniqCards.length === 2) {
        put('sel', 'dragonCard', uniqCards[0], 'card pair[0]');
        put('sel', 'tigerCard', uniqCards[1], 'card pair[1]');
      }
    }

    // 3) timer (including multi-span containers & svg text)
    var bestT = null, bestTs = 0;
    var timerHintRe = /timer|countdown|count[-_]?down|clock|remain|time[-_]?left|time[-_]?box|seconds|\bsec\b|\btime\b/;
    all.forEach(function (e) {
      if (e.children.length > 4) return;
      var rawT = flat(e.textContent);
      var compactT = e.children.length >= 2 ? rawT.replace(/\s+/g, '') : rawT;
      var t = /^\d{1,2}(:\d{2})?\s*s?$/.test(compactT) ? compactT : rawT;
      var ownH = hintOf(e), parentH = hintOf(e.parentElement), h = ownH + ' ' + parentH, sc = 0;
      var hinted = timerHintRe.test(h);
      if (/^\d{1,2}:\d{2}$/.test(t)) sc += 2;
      else if (/^\d{1,2}\s*s?$/.test(t) && hinted) sc += 1;
      else return;
      if (hinted) sc += 4;
      if (timerHintRe.test(ownH)) sc += 2;
      if (e.children.length >= 2 && /^\d{2}(:\d{2})?s?$/.test(compactT) && timerHintRe.test(ownH)) sc += 2;
      else if (e.children.length === 0) {
        var parText = e.parentElement ? flat(e.parentElement.textContent).replace(/\s+/g, '') : '';
        var partOfSplitDigits = e.parentElement && e.parentElement.children.length >= 2 && /^\d{2,4}s?$/.test(parText) && timerHintRe.test(parentH);
        if (!partOfSplitDigits) sc += 1;
      }
      if (sc > bestTs) { bestT = e; bestTs = sc; }
    });
    if (!bestT) {
      try {
        Array.prototype.forEach.call(doc.body.querySelectorAll('svg text, svg tspan'), function (e) {
          var t = flat(e.textContent), h = hintOf(e) + ' ' + hintOf(e.parentElement) + ' ' + hintOf(e.closest && e.closest('svg'));
          if ((/^\d{1,2}:\d{2}$/.test(t) || /^\d{1,2}\s*s?$/.test(t)) && timerHintRe.test(h)) {
            if (4 > bestTs) { bestT = e; bestTs = 4; }
          }
        });
      } catch (e) {}
    }
    if (bestT && bestTs >= 3) put('sel', 'timer', bestT, 'timer');
    else if (bestT) put('sel', 'timer', bestT, 'timer (low confidence)');

    // 4) balance (supports Balance:0.99 inline text, small fractional balances, and adjacent labels)
    var bal = null;
    leaves.forEach(function (e) {
      if (bal) return;
      var t = flat(e.textContent), h = hintOf(e) + ' ' + hintOf(e.parentElement);
      if (isNumText(t) && parseNum(t) != null && /balance|wallet|\bbal\b|credit|funds/.test(h)) bal = e;
    });
    if (!bal) {
      all.some(function (e) {
        if (e.children.length > 2) return false;
        var t = flat(e.textContent);
        if (t.length <= 64 && /\b(?:my\s*)?(?:balance|wallet|\bbal\b|credits?|funds)\s*[:=\-]?\s*[₹$€£¥]?\s*\d[\d,]*(?:\.\d+)?(?:\s*[km])?(?:\b|$)/i.test(t)) {
          var numChild = null;
          if (e.children.length > 0) {
            Array.prototype.some.call(e.querySelectorAll('*'), function (ch) {
              if (ch.children.length === 0 && isShown(ch) && isNumText(flat(ch.textContent)) && parseNum(ch.textContent) != null) {
                numChild = ch;
                return true;
              }
              return false;
            });
          }
          bal = numChild || e;
          return true;
        }
        return false;
      });
    }
    if (!bal) {
      all.some(function (e) {
        var o = ownText(e) || (e.children.length === 0 ? flat(e.textContent) : '');
        if (o && o.length <= 24 && /^\W*(my\s+)?(balance|wallet|\bbal\b|credits?|funds)\W*$/i.test(o)) {
          var sib = e.nextElementSibling;
          if (sib && isShown(sib)) {
            var st = flat(sib.textContent);
            if (isNumText(st) && parseNum(st) != null && !/[:x×%]/.test(st)) {
              bal = sib;
              return true;
            }
          }
          var p = e.parentElement;
          for (var d = 0; p && d < 3 && !bal; d++, p = p.parentElement) {
            var cands = Array.prototype.filter.call(p.querySelectorAll('*'), function (cand) {
              if (cand.children.length !== 0 || cand === e || e.contains(cand) || cand.contains(e) || !isShown(cand)) return false;
              var ct = flat(cand.textContent);
              if (!isNumText(ct) || parseNum(ct) == null || /[:x×%]/.test(ct)) return false;
              var ch = hintOf(cand) + ' ' + hintOf(cand.parentElement);
              if (/\b(exp|exposure|liability|odds|payout|rate|ratio)\b/i.test(ch)) return false;
              return true;
            });
            // Prefer numeric node appearing AFTER the "Balance" label in DOM order
            var afterCand = null;
            for (var ci = 0; ci < cands.length; ci++) {
              if (typeof e.compareDocumentPosition === 'function' && (e.compareDocumentPosition(cands[ci]) & 4)) {
                afterCand = cands[ci];
                break;
              }
            }
            bal = afterCand || cands[0] || null;
          }
          return !!bal;
        }
        return false;
      });
    }
    if (bal) put('sel', 'balance', bal, 'balance');

    // 5) round id (optional)
    var rid = null;
    leaves.some(function (e) {
      var t = flat(e.textContent), h = hintOf(e) + ' ' + hintOf(e.parentElement);
      if (/round|period|issue|game[-_]?id|draw[-_]?no|match[-_]?id|table[-_]?id|market[-_]?id|\bmid\b|\brno\b/.test(h) && /\d{3,}/.test(t) && t.length <= 40) { rid = e; return true; }
      return false;
    });
    if (!rid) all.some(function (e) {
      if (e.children.length > 2) return false;
      var t = flat(e.textContent);
      if (t.length <= 48 && /^(?:round(?:\s*id|\s*no)?|r\.?\s*id|r\.?\s*no|market\s*id|\bmid\b)\s*[:#\-]?\s*#?\s*[a-z0-9_-]*\d{3,}$/i.test(t)) {
        rid = e; return true;
      }
      return false;
    });
    if (rid) put('sel', 'roundId', rid, 'round');

    // 6) bet controls: amount input, confirm button, chips (supports exchange stake inputs & +100/1k quick stake chips)
    var inp = Array.prototype.filter.call(doc.querySelectorAll('input'), function (e) {
      var ty = (e.getAttribute('type') || 'text').toLowerCase();
      if (!/^(number|tel|text)$/.test(ty) || !isShown(e)) return false;
      var meta = (
        hintOf(e) + ' ' +
        hintOf(e.parentElement) + ' ' +
        hintOf(e.parentElement && e.parentElement.parentElement) + ' ' +
        (e.getAttribute('placeholder') || '').toLowerCase() + ' ' +
        (e.getAttribute('aria-label') || '').toLowerCase() + ' ' +
        (e.getAttribute('formcontrolname') || '').toLowerCase()
      );
      if (/\b(user|username|pass|password|login|email|search|promo|coupon)\b/.test(meta)) return false;
      if (/amount|stake|bet[-_ ]?(amt|val|input)?|wager|chip|\bpts\b|\bamt\b/.test(meta)) return true;
      return ty === 'number' && /betslip|bet[-_ ]?slip|place[-_ ]?bet|quick[-_ ]?bet/.test(meta);
    })[0];
    if (inp) put('bet', 'amountInput', inp, 'amount input');
    var conf = Array.prototype.filter.call(doc.querySelectorAll('button,[role=button],input[type=button],input[type=submit]'), function (e) {
      return isShown(e) && /^(confirm( bet)?|place bet|bet now|confirm & bet|confirm and bet|submit bet)$/i.test(flat(e.textContent || e.value));
    })[0];
    if (conf) put('bet', 'confirmBtn', conf, 'confirm');
    if (!inp) {
      var chips = {}, count = 0;
      var stdDenom = {10: 1, 20: 1, 25: 1, 50: 1, 100: 1, 200: 1, 500: 1, 1000: 1, 2000: 1, 5000: 1, 10000: 1, 25000: 1, 50000: 1, 100000: 1};
      all.forEach(function (e) {
        if (e.querySelectorAll('*').length > 2) return;
        var t = flat(e.textContent);
        if (!t || t.length > 10) return;
        var cleanChipText = t.replace(/^\+/, '').trim();
        if (!isNumText(cleanChipText)) return;
        var h = hintOf(e) + ' ' + hintOf(e.parentElement) + ' ' + hintOf(e.parentElement && e.parentElement.parentElement);
        if (/\b(dragon|tiger|tie|odds|payout|card|rank|balance|wallet|timer|round|header|nav|menu)\b/.test(h)) return;
        var hasPointer = false;
        try { hasPointer = doc.defaultView && doc.defaultView.getComputedStyle(e).cursor === 'pointer'; } catch (err) {}
        var isClickableChip = /^(BUTTON|A)$/i.test(e.tagName) || e.getAttribute('role') === 'button' || e.hasAttribute('onclick') || /chip|coin|denom|stake|quick|btn|amt/.test(h) || hasPointer;
        if (!isClickableChip) return;
        var v = parseNum(cleanChipText);
        if (v == null || v < 1 || v > 1e6 || chips[v]) return;
        if (/chip|coin|denom|stake|quick[-_ ]?bet|bet[-_ ]?(val|amt)|amt[-_ ]?btn/.test(h) || stdDenom[v]) {
          chips[v] = cssPath(e, doc);
          count++;
        }
      });
      if (count >= 2) { res.chips = JSON.stringify(chips); res.found.push({group: 'bet', key: 'chips', sel: res.chips, preview: count + ' chips', why: 'chips'}); }
    }

    // 7) side-bet markets (35 base markets + 5 Big/Small/SuitedTie extended markets, verified before marking active)
    var usedMainSels = {};
    Object.keys(res.sel).forEach(function (k) { usedMainSels[res.sel[k]] = true; });
    var sideCandidates = {};
    function isExcludedSideContext(el) {
      var cur = el;
      for (var d = 0; cur && d < 4; d++, cur = cur.parentElement) {
        if (/card|chip|coin|denom|timer|countdown|balance|wallet|header/.test(hintOf(cur))) return true;
      }
      return false;
    }
    function setSideCand(key, el) {
      if (!key || !el || sideCandidates[key]) return;
      var s = cssPath(el, doc);
      if (s && !usedMainSels[s]) sideCandidates[key] = s;
    }

    // Pass 7a: explicit class/id/data-testid/name attributes on numeric elements
    var sideHintSpecs = createSideBetSelectorConfig();
    var extendedHintSpecs = createExtendedSideBetSelectorConfig();
    var allSideSpecs = sideHintSpecs.concat(extendedHintSpecs);
    all.forEach(function (e) {
      if (e.children.length > 1 || isExcludedSideContext(e)) return;
      var h = hintOf(e);
      if (!h) return;
      var numText = flat(e.textContent);
      if (!isNumText(numText) || parseNum(numText) == null || isRejectedNumericCandidate(e)) return;
      for (var sIdx = 0; sIdx < allSideSpecs.length; sIdx++) {
        var sp = allSideSpecs[sIdx];
        if (sideCandidates[sp.key]) continue;
        if (sp.key === 'pair') {
          if (/\bpair[-_]?(total|bet|amt|amount|stake|val)?\b/.test(h) && !/impair|repair/.test(h)) {
            setSideCand('pair', e);
          }
        } else if (sp.key === 'suitedTie') {
          if (/suited[-_.]*tie/.test(h)) {
            setSideCand('suitedTie', e);
          }
        } else {
          var pts = sp.key.split('.');
          var sideRe = new RegExp('(?:^|[^a-z])' + pts[0] + '[-_.]*' + (pts.length === 3 ? 'rank[-_.]*' + pts[2] : pts[1]) + '(?:$|[^a-z0-9])', 'i');
          if (sideRe.test(h)) setSideCand(sp.key, e);
        }
      }
    });

    function isSideSubLabel(el) {
      var t = ownText(el) || (el.children.length === 0 ? flat(el.textContent) : '');
      if (!t || t.length > 36) return false;
      if (matchSideMarketText(t)) return true;
      var low = t.toLowerCase().trim();
      if (/^(big|small|even|odd|red|black)$/i.test(low)) return true;
      var rk = t.replace(/^rank\s+/i, '').trim();
      return rankFromToken(rk) != null;
    }
    function sideNumberNear(label) {
      var P = label.parentElement;
      for (var d = 0; P && d < 3; d++, P = P.parentElement) {
        if (d > 0) {
          var hasOtherSideLabel = Array.prototype.some.call(P.querySelectorAll('*'), function (other) {
            return other !== label && !label.contains(other) && !other.contains(label) && isShown(other) && isSideSubLabel(other);
          });
          if (hasOtherSideLabel) break;
        }
        var best = null, bestSc = -99;
        Array.prototype.forEach.call(P.querySelectorAll('*'), function (e) {
          if (e.children.length !== 0 || e === label || label.contains(e) || e.contains(label) || !isShown(e)) return;
          var t = flat(e.textContent);
          if (!isNumText(t) || parseNum(t) == null) return;
          if (isRejectedNumericCandidate(e)) return;
          var sc = scoreTotal(e);
          if (sc > bestSc) { best = e; bestSc = sc; }
        });
        if (best && bestSc > -3) return best;
      }
      return null;
    }

    // Pass 7b: visible text labels + nearby numeric stake element
    all.forEach(function (e) {
      if (isExcludedSideContext(e)) return;
      var txt = ownText(e) || (e.children.length === 0 ? flat(e.textContent) : '');
      if (!txt || txt.length > 36) return;
      var directKey = matchSideMarketText(txt);
      if (directKey && !sideCandidates[directKey]) {
        var numEl = sideNumberNear(e);
        if (numEl) setSideCand(directKey, numEl);
        return;
      }
      var ctxSide = contextSideOf(e);
      if (!ctxSide) return;
      var low = txt.toLowerCase();
      var subKey = null;
      if (/^(big|small|even|odd|red|black)$/i.test(low)) {
        subKey = ctxSide + '.' + low;
      } else {
        var rkToken = txt.replace(/^rank\s+/i, '').trim();
        var rkNum = rankFromToken(rkToken);
        if (rkNum != null) subKey = ctxSide + '.rank.' + RANK_LABELS[rkNum - 1];
      }
      if (subKey && !sideCandidates[subKey]) {
        var valEl = sideNumberNear(e);
        if (valEl) setSideCand(subKey, valEl);
      }
    });

    // Verify every detected side-bet selector by actually reading its value first
    var sideVerify = readSideBets({selectors: sideCandidates}, doc, doc.defaultView || null);
    sideHintSpecs.forEach(function (sp) {
      var av = sideVerify.availability[sp.key];
      if (av && av.available && sideCandidates[sp.key]) {
        var sel = sideCandidates[sp.key];
        res.sideSel[sp.key] = sel;
        var el = null;
        try { el = doc.querySelector(sel); } catch (e) {}
        res.sideFound.push({
          group: 'side',
          key: sp.key,
          sel: sel,
          preview: el ? flat(el.textContent || el.value || '').slice(0, 24) : '',
          why: 'verified side bet'
        });
      } else {
        res.sideMissing.push(sp.key);
      }
    });
    extendedHintSpecs.forEach(function (sp) {
      var av = sideVerify.availability[sp.key];
      if (av && av.available && sideCandidates[sp.key]) {
        var sel = sideCandidates[sp.key];
        res.sideSel[sp.key] = sel;
        var el = null;
        try { el = doc.querySelector(sel); } catch (e) {}
        res.sideExtendedFound.push({
          group: 'side',
          key: sp.key,
          sel: sel,
          preview: el ? flat(el.textContent || el.value || '').slice(0, 24) : '',
          why: 'verified side bet'
        });
      } else {
        res.sideExtendedMissing.push(sp.key);
      }
    });

    ['timer', 'balance', 'dragon', 'tiger'].forEach(function (k) { if (!res.sel[k]) res.missing.push(k); });
    var oddsCheck = detectPageOddsOnly(doc, res.sel);
    res.oddsOnlyDetected = oddsCheck.oddsOnly;
    res.detectedOdds = oddsCheck.detectedOdds;
    return res;
  }

  function detectPageOddsOnly(doc, selMap) {
    var out = {oddsOnly: false, detectedOdds: {Dragon: null, Tiger: null, Tie: null}};
    if (!doc || !doc.body) return out;
    var sMap = selMap || {};
    if (sMap.dragon && sMap.tiger) return out;
    var all = Array.prototype.filter.call(doc.body.querySelectorAll('*'), function (e) {
      return !/^(SCRIPT|STYLE|NOSCRIPT|SVG|PATH|HEAD)$/i.test(e.tagName) && isShown(e);
    });
    function readSideOdds(sideWord) {
      var re = new RegExp('^[^a-z\\d]*' + sideWord + '\\b[^a-z]{0,12}$', 'i');
      for (var i = 0; i < all.length; i++) {
        var el = all[i];
        var txt = ownText(el) || (el.children.length === 0 ? flat(el.textContent) : '');
        if (!txt || txt.length > 26 || !re.test(txt)) continue;
        var p = el.parentElement;
        for (var d = 0; p && d < 3; d++, p = p.parentElement) {
          var leaves = p.querySelectorAll('*');
          for (var j = 0; j < leaves.length; j++) {
            var leaf = leaves[j];
            if (leaf.children.length !== 0 || leaf === el || !isShown(leaf)) continue;
            var lt = flat(leaf.textContent);
            if (!lt || lt.length > 20) continue;
            var ratio = lt.match(/^1\s*:\s*(\d+(?:\.\d+)?)$/);
            if (ratio) return Number((1 + Number(ratio[1])).toFixed(2));
            var h = hintOf(leaf) + ' ' + hintOf(leaf.parentElement);
            var n = parsePayout(lt);
            if (n != null && n >= 1.05 && n <= 50 && (/odds|payout|rate|ratio|multi/.test(h) || /^\d{1,2}\.\d{1,2}$/.test(lt))) {
              return n;
            }
          }
        }
      }
      return null;
    }
    var dOdds = readSideOdds('dragon');
    var tOdds = readSideOdds('tiger');
    var tieOdds = readSideOdds('tie');
    if (dOdds != null) out.detectedOdds.Dragon = dOdds;
    if (tOdds != null) out.detectedOdds.Tiger = tOdds;
    if (tieOdds != null) out.detectedOdds.Tie = tieOdds;
    if ((!sMap.dragon || !sMap.tiger) && (dOdds != null || tOdds != null)) {
      out.oddsOnly = true;
    }
    return out;
  }

  function isIgnoredProbeUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    return /nanocosmos\.de|bintu[-.]|h5live|authstream|cloudfront\.net.*\.(?:mp4|m3u8|ts|m4s)|\.(?:mp4|m3u8|ts|m4s|webm|mpd)(?:$|[?#])|google-analytics|googletagmanager|doubleclick|sentry\.io/i.test(rawUrl);
  }

  function parseNetworkJson(raw) {
    if (raw && typeof raw === 'object') return raw;
    if (typeof raw !== 'string') return null;
    var s = raw.trim();
    if (!s || s.length > 200000) return null;
    // Handle Socket.IO / Engine.IO text frames like 42["event",{...}] or 451-["event",{...}]
    if (/^\d+(?:-\d*)?\[/.test(s)) {
      s = s.replace(/^\d+(?:-\d*)?/, '');
    }
    if (s[0] !== '{' && s[0] !== '[') return null;
    try {
      var parsed = JSON.parse(s);
      if (Array.isArray(parsed) && parsed.length >= 2 && typeof parsed[0] === 'string' && parsed[1] && typeof parsed[1] === 'object') {
        return parsed[1];
      }
      return parsed;
    } catch (e) {
      return null;
    }
  }

  function extractExposureFromPayload(payload, depth, acc) {
    if (!acc) {
      acc = {
        dragonTotal: null, tigerTotal: null, tieTotal: null,
        timer: null, roundId: null, balance: null,
        dragonCard: null, tigerCard: null,
        detectedOdds: {Dragon: null, Tiger: null, Tie: null},
        hasOddsKey: false, hasTotals: false, hasOddsOnly: false
      };
    }
    depth = depth || 0;
    if (!payload || typeof payload !== 'object' || depth > 4) return acc;
    if (Array.isArray(payload)) {
      for (var ai = 0; ai < Math.min(payload.length, 20); ai++) {
        extractExposureFromPayload(payload[ai], depth + 1, acc);
      }
      acc.hasTotals = acc.dragonTotal != null && acc.tigerTotal != null;
      acc.hasOddsOnly = !acc.hasTotals && (acc.hasOddsKey || acc.detectedOdds.Dragon != null || acc.detectedOdds.Tiger != null);
      return acc;
    }
    var keys = Object.keys(payload);
    // Support exchange runner objects such as {nat: 'Dragon', nation: 'Dragon', b1: '1.95', stake: 42000}
    var runnerRaw = payload.nat || payload.nation || payload.runnerName || payload.side || payload.selectionName || payload.name || payload.label || '';
    var runnerSide = typeof runnerRaw === 'string' ? (
      /^\s*dragon\s*$/i.test(runnerRaw) ? 'Dragon' :
      /^\s*tiger\s*$/i.test(runnerRaw) ? 'Tiger' :
      /^\s*tie\s*$/i.test(runnerRaw) ? 'Tie' : ''
    ) : '';
    if (runnerSide) {
      for (var ri = 0; ri < keys.length; ri++) {
        var rk = keys[ri];
        if (rk === '__proto__' || rk === 'constructor' || rk === 'prototype') continue;
        var rkl = rk.toLowerCase();
        var rv = payload[rk];
        var rNum = (typeof rv === 'number' && isFinite(rv) && rv >= 0) ? rv : (typeof rv === 'string' && isNumText(rv) ? parseNum(rv) : null);
        if (rNum == null) continue;
        if (/^(b\d+|l\d+|back\d*|lay\d*|odds|rate|payout|price|multi|ratio)$/.test(rkl)) {
          acc.hasOddsKey = true;
          if (rNum >= 1 && rNum <= 100 && acc.detectedOdds[runnerSide] == null) acc.detectedOdds[runnerSide] = rNum;
        } else if (/^(total|stake|totalstake|pool|exposure|betamt|amount|volume|liability|netexposure|netstake|totalexposure|marketexposure)$/.test(rkl)) {
          if (runnerSide === 'Dragon' && acc.dragonTotal == null) acc.dragonTotal = rNum;
          else if (runnerSide === 'Tiger' && acc.tigerTotal == null) acc.tigerTotal = rNum;
          else if (runnerSide === 'Tie' && acc.tieTotal == null) acc.tieTotal = rNum;
        }
      }
    }
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      var v = payload[k];
      var kl = k.toLowerCase();
      var isMediaMetricKey = /bitrate|framerate|samplerate|audiorate|videorate|playbackrate|byterate|aspectratio|pixelratio|zoomratio|multimedia|multicast|codec|bandwidth|resolution/.test(kl);
      var isOddsKey = !isMediaMetricKey && (
        /(?:^|[_.\-])(odds|payout|multiplier|multi|back|lay|rate|ratio)(?:$|[_.\-\d])/.test(kl) ||
        /(?:odds|payout|multiplier|winrate|payrate)$/.test(kl) ||
        /(?:dragon|tiger|tie|bet|win|pay|side|runner).*(?:rate|ratio)$/.test(kl) ||
        /^(?:b\d+|l\d+|back\d*|lay\d*)$/.test(kl)
      );
      if (isOddsKey) acc.hasOddsKey = true;
      var isPoolKey = !isMediaMetricKey && !isOddsKey && /total|stake|pool|exposure|betamt|amount|volume|liability|totalexposure|marketexposure/.test(kl);
      var num = (typeof v === 'number' && isFinite(v) && v >= 0) ? v : (typeof v === 'string' && isNumText(v) ? parseNum(v) : null);

      if (num != null) {
        if (isPoolKey && /dragon/.test(kl) && acc.dragonTotal == null) acc.dragonTotal = num;
        else if (isPoolKey && /tiger/.test(kl) && acc.tigerTotal == null) acc.tigerTotal = num;
        else if (isPoolKey && /tie/.test(kl) && !/suited/.test(kl) && acc.tieTotal == null) acc.tieTotal = num;
        else if (isOddsKey && /dragon/.test(kl) && num >= 1 && num <= 100 && acc.detectedOdds.Dragon == null) acc.detectedOdds.Dragon = num;
        else if (isOddsKey && /tiger/.test(kl) && num >= 1 && num <= 100 && acc.detectedOdds.Tiger == null) acc.detectedOdds.Tiger = num;
        else if (isOddsKey && /tie/.test(kl) && !/suited/.test(kl) && num >= 1 && num <= 100 && acc.detectedOdds.Tie == null) acc.detectedOdds.Tie = num;
        else if (/^(timer|countdown|secondsleft|seconds_left|timeleft|time_left|time_remaining|remaintime|remaintimer|autotime|atime|lefttime|left_time|bettime|bet_time)$/.test(kl) && acc.timer == null) acc.timer = Math.max(0, Math.floor(num));
        else if (/^(balance|walletbalance|wallet_balance|availablebalance|available_balance|avail_bal|userbalance|user_balance|credits|funds)$/.test(kl) && acc.balance == null) acc.balance = num;
      }
      if ((typeof v === 'string' || typeof v === 'number') && /^(roundid|round_id|roundno|round_no|mid|marketid|market_id|gameid|game_id|period|issue|drawid)$/.test(kl) && acc.roundId == null) {
        var rStr = String(v).trim();
        if (rStr) acc.roundId = rStr.slice(0, 40);
      }
      if (typeof v === 'string' && /^(?:dragon.*card|dcard|c1|card1)$/.test(kl) && acc.dragonCard == null) {
        var dc = parseCardText(v); if (dc && dc.rank != null) acc.dragonCard = dc;
      } else if (v && typeof v === 'object' && !Array.isArray(v) && /^(?:dragon.*card|dcard|c1|card1)$/.test(kl) && acc.dragonCard == null) {
        var dco = parseCard(v); if (dco && dco.rank != null) acc.dragonCard = dco;
      }
      if (typeof v === 'string' && /^(?:tiger.*card|tcard|c2|card2)$/.test(kl) && acc.tigerCard == null) {
        var tc = parseCardText(v); if (tc && tc.rank != null) acc.tigerCard = tc;
      } else if (v && typeof v === 'object' && !Array.isArray(v) && /^(?:tiger.*card|tcard|c2|card2)$/.test(kl) && acc.tigerCard == null) {
        var tco = parseCard(v); if (tco && tco.rank != null) acc.tigerCard = tco;
      }
      if (typeof v === 'string' && (kl === 'cards' || kl === 'card') && v.indexOf(',') > -1 && acc.dragonCard == null && acc.tigerCard == null) {
        var cParts = v.split(',');
        var dcs = parseCardText(cParts[0]);
        var tcs = parseCardText(cParts[1]);
        if (dcs && dcs.rank != null) acc.dragonCard = dcs;
        if (tcs && tcs.rank != null) acc.tigerCard = tcs;
      }
      if (Array.isArray(v) && (kl === 'cards' || kl === 'card') && v.length >= 1) {
        if (acc.dragonCard == null) {
          var dca = typeof v[0] === 'string' ? parseCardText(v[0]) : (v[0] && typeof v[0] === 'object' ? parseCard(v[0]) : null);
          if (dca && dca.rank != null) acc.dragonCard = dca;
        }
        if (v.length >= 2 && acc.tigerCard == null) {
          var tca = typeof v[1] === 'string' ? parseCardText(v[1]) : (v[1] && typeof v[1] === 'object' ? parseCard(v[1]) : null);
          if (tca && tca.rank != null) acc.tigerCard = tca;
        }
      }
      if (v && typeof v === 'object') {
        if ((kl === 'totals' || kl === 'pool' || kl === 'exposure' || kl === 'stakes' || kl === 'bets') && !Array.isArray(v)) {
          var subD = v.dragon != null ? v.dragon : v.Dragon;
          var subT = v.tiger != null ? v.tiger : v.Tiger;
          var subTie = v.tie != null ? v.tie : v.Tie;
          var nD = typeof subD === 'number' ? subD : parseNum(subD);
          var nT = typeof subT === 'number' ? subT : parseNum(subT);
          var nTie = typeof subTie === 'number' ? subTie : parseNum(subTie);
          if (nD != null && isFinite(nD) && nD >= 0 && acc.dragonTotal == null) acc.dragonTotal = nD;
          if (nT != null && isFinite(nT) && nT >= 0 && acc.tigerTotal == null) acc.tigerTotal = nT;
          if (nTie != null && isFinite(nTie) && nTie >= 0 && acc.tieTotal == null) acc.tieTotal = nTie;
        }
        extractExposureFromPayload(v, depth + 1, acc);
      }
    }
    acc.hasTotals = acc.dragonTotal != null && acc.tigerTotal != null;
    acc.hasOddsOnly = !acc.hasTotals && (acc.hasOddsKey || acc.detectedOdds.Dragon != null || acc.detectedOdds.Tiger != null);
    return acc;
  }

  function findLoginForm(doc) {
    var pw = Array.prototype.filter.call(doc.querySelectorAll('input[type=password]'), isShown)[0];
    if (!pw) return null;
    var scope = pw.form || (pw.parentElement && pw.parentElement.parentElement && pw.parentElement.parentElement.parentElement) || doc.body;
    var userEl = null;
    Array.prototype.forEach.call(scope.querySelectorAll('input'), function (e) {
      var ty = (e.getAttribute('type') || 'text').toLowerCase();
      if (e !== pw && /^(text|email|tel|number)$/.test(ty) && isShown(e) && (pw.compareDocumentPosition(e) & 2)) userEl = e;
    });
    var btn = Array.prototype.filter.call(scope.querySelectorAll('button,input[type=submit],[role=button]'), function (e) {
      var t = flat(e.textContent || e.value);
      return isShown(e) && (e.getAttribute('type') === 'submit' || /^(log ?in|sign ?in|submit|enter|continue)$/i.test(t));
    })[0] || null;
    return {user: userEl, pass: pw, btn: btn};
  }

  function normalizeSharedCard(raw) {
    if (!raw) return null;
    if (typeof raw === 'string') {
      var pc = parseCardText(raw);
      return pc && pc.rank != null ? pc : null;
    }
    if (typeof raw === 'object' && typeof raw.rank === 'number' && isFinite(raw.rank) && raw.rank >= 1 && raw.rank <= 13) {
      var st = suitFromSymbolOrWord(raw.suit) || (typeof raw.suit === 'string' && SUIT_LETTER_MAP[raw.suit.trim().toUpperCase()]) || null;
      return st ? {rank: raw.rank, suit: st} : {rank: raw.rank};
    }
    return null;
  }

  function parseSharedExposure(raw, nowMs) {
    if (!raw) return null;
    var obj = raw;
    if (typeof raw === 'string') {
      try { obj = JSON.parse(raw); } catch (e) { return null; }
    }
    if (!obj || typeof obj !== 'object') return null;
    var ts = Number(obj.ts);
    var refNow = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
    if (!isFinite(ts) || ts <= 0 || refNow - ts > 15000 || ts - refNow > 5000) return null;
    var d = typeof obj.dragonTotal === 'number' ? obj.dragonTotal : parseNum(obj.dragonTotal);
    var t = typeof obj.tigerTotal === 'number' ? obj.tigerTotal : parseNum(obj.tigerTotal);
    if (d == null || t == null || !isFinite(d) || !isFinite(t) || d < 0 || t < 0) return null;
    var tieVal = typeof obj.tieTotal === 'number' ? obj.tieTotal : parseNum(obj.tieTotal);
    return {
      ts: ts,
      dragonTotal: d,
      tigerTotal: t,
      tieTotal: (tieVal != null && isFinite(tieVal) && tieVal >= 0) ? tieVal : 0,
      roundId: obj.roundId ? String(obj.roundId).slice(0, 48) : null,
      timer: (typeof obj.timer === 'number' && isFinite(obj.timer) && obj.timer >= 0) ? Math.floor(obj.timer) : null,
      dragonCard: normalizeSharedCard(obj.dragonCard),
      tigerCard: normalizeSharedCard(obj.tigerCard),
      sourceOrigin: obj.sourceOrigin ? String(obj.sourceOrigin).slice(0, 120) : '',
      hasTotals: true
    };
  }

  var core = {
    parseNum: parseNum,
    parseBalanceText: parseBalanceText,
    parseTimer: parseTimer,
    parseCard: parseCard,
    scanVisibleDealtCards: scanVisibleDealtCards,
    parsePayout: parsePayout,
    decide: decide,
    sanitizeSettings: sanitizeSettings,
    DEFAULT_SETTINGS: DEFAULT_SETTINGS,
    RANK_LABELS: RANK_LABELS,
    SIDE_BET_MARKET_KEYS: SIDE_BET_MARKET_KEYS,
    SIDE_BET_EXTENDED_SPECS: SIDE_BET_EXTENDED_SPECS,
    createSideBetSelectorConfig: createSideBetSelectorConfig,
    createExtendedSideBetSelectorConfig: createExtendedSideBetSelectorConfig,
    createEmptySideBetTotals: createEmptySideBetTotals,
    isMarketElementAvailable: isMarketElementAvailable,
    readSideBets: readSideBets,
    autoDetect: autoDetect,
    detectPageOddsOnly: detectPageOddsOnly,
    parseNetworkJson: parseNetworkJson,
    extractExposureFromPayload: extractExposureFromPayload,
    parseSharedExposure: parseSharedExposure,
    isIgnoredProbeUrl: isIgnoredProbeUrl,
    findLoginForm: findLoginForm,
    cssPath: cssPath
  };
  if (typeof module !== 'undefined' && module.exports) { module.exports = core; }
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  if (window.__HBB_MOBILE__) return;
  window.__HBB_MOBILE__ = true;
  var pageWin = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;

  // ---------- config ----------
  var SEL_KEYS = ['timer', 'balance', 'roundId', 'dragon', 'tiger', 'tie', 'dragonCard', 'tigerCard'];
  var BET_KEYS = ['amountInput', 'dragonBtn', 'tigerBtn', 'tieBtn', 'confirmBtn'];
  var SIDE_SPECS = createSideBetSelectorConfig().concat(createExtendedSideBetSelectorConfig());
  // The dashboard Auto Setup Wizard rewrites the next line with your site and dashboard address.
  var PRESET = {dashboardUrl: '', autoSetup: false}; // __HBB_PRESET__
  var cfg = {dashboardUrl: PRESET.dashboardUrl, presetDashboardUrl: PRESET.dashboardUrl, exposureApiUrl: '', tabRoles: {}, sel: {}, bet: {}, sideSel: {}, sidePayoutSel: {}, chips: '', settings: DEFAULT_SETTINGS, login: {enabled: false, user: '', pass: ''}};
  try {
    var saved = JSON.parse(store(true) || 'null');
    if (saved && typeof saved === 'object') {
      var presetChanged = Boolean(PRESET.dashboardUrl && saved.presetDashboardUrl !== PRESET.dashboardUrl);
      cfg.dashboardUrl = presetChanged
        ? String(PRESET.dashboardUrl)
        : String(saved.dashboardUrl || PRESET.dashboardUrl || '');
      cfg.presetDashboardUrl = String(PRESET.dashboardUrl || saved.presetDashboardUrl || '');
      cfg.exposureApiUrl = String(saved.exposureApiUrl || '');
      cfg.tabRoles = (saved.tabRoles && typeof saved.tabRoles === 'object') ? saved.tabRoles : {};
      if (saved.login && typeof saved.login === 'object') {
        cfg.login = {enabled: saved.login.enabled === true, user: String(saved.login.user || '').slice(0, 120), pass: String(saved.login.pass || '').slice(0, 200)};
      }
      cfg.sel = saved.sel || {}; cfg.bet = saved.bet || {};
      cfg.sideSel = (saved.sideSel && typeof saved.sideSel === 'object') ? saved.sideSel : {};
      cfg.sidePayoutSel = (saved.sidePayoutSel && typeof saved.sidePayoutSel === 'object') ? saved.sidePayoutSel : {};
      cfg.chips = String(saved.chips || '');
      cfg.settings = sanitizeSettings(saved.settings, DEFAULT_SETTINGS);
    }
  } catch (e) {}
  function save() { store(false, JSON.stringify(cfg)); }
  function tabRoleKey() { try { return location.origin + location.pathname; } catch (e) { return 'default'; } }
  function getTabRole() { return cfg.tabRoles && cfg.tabRoles[tabRoleKey()] === 'admin' ? 'admin' : 'game'; }
  function setTabRole(role) {
    if (!cfg.tabRoles || typeof cfg.tabRoles !== 'object') cfg.tabRoles = {};
    cfg.tabRoles[tabRoleKey()] = role === 'admin' ? 'admin' : 'game';
    if (role === 'admin') { rt.dryRun = true; rt.running = false; }
    save();
  }

  // runtime state (never persisted: every load is STOPPED + DRY-RUN)
  var rt = {running: false, dryRun: true, killed: false, status: 'Stopped', msgs: 0, lastTimer: null, roundId: 1,
    round: {id: null, bets: 0, spent: 0, own: {Dragon: 0, Tiger: 0, Tie: 0}, staleSig: null},
    last: null, lastSide: null, busy: false, win: null, pick: null, log: [], seenOddsOnly: false,
    netFeed: null, netMetaFeed: null, exposureApiFeed: null, netProbes: [], emitterFeed: null,
    adminSharedFeed: null, adminPublishedCount: 0,
    simRound: {id: 1, timer: 15, dragon: 4200, tiger: 6800, tie: 300}};
  var sharedBc = null;
  try {
    if (typeof BroadcastChannel === 'function') {
      sharedBc = new BroadcastChannel('hbb_admin_exposure');
      sharedBc.onmessage = function (ev) {
        if (ev && ev.data && ev.data.type === 'admin_exposure') {
          var parsedBc = parseSharedExposure(ev.data.payload, Date.now());
          if (parsedBc && getTabRole() === 'game') {
            rt.adminSharedFeed = parsedBc;
          }
        }
      };
    }
  } catch (e) {}
  var day = (function () {
    var k = new Date().toDateString(), d = null;
    try { d = JSON.parse(sessionStorage.getItem('hbb_day') || 'null'); } catch (e) {}
    return d && d.k === k ? d : {k: k, start: null};
  })();

  function log(m) { rt.log.unshift(new Date().toTimeString().slice(0, 8) + ' ' + m); rt.log.length = Math.min(rt.log.length, 40); }
  function dashOrigin() { try { return new URL(cfg.dashboardUrl).origin; } catch (e) { return ''; } }
  function dashFrameUrl() {
    try {
      var u = new URL(cfg.dashboardUrl);
      if (!u.searchParams.get('tab')) u.searchParams.set('tab', 'live');
      return u.toString();
    } catch (e) { return ''; }
  }
  function getAccessibleDocs() {
    var docs = [document];
    try {
      var frames = document.querySelectorAll('iframe');
      for (var i = 0; i < frames.length; i++) {
        if (ui.host && ui.host.contains(frames[i])) continue;
        try {
          var fw = frames[i].contentWindow;
          if (fw) installPassiveObserverOnWindow(fw);
          var d = frames[i].contentDocument;
          if (d && d.body) docs.push(d);
        } catch (e) {}
      }
    } catch (e) {}
    return docs;
  }
  function q(sel) {
    if (!sel) return null;
    var docs = getAccessibleDocs();
    for (var i = 0; i < docs.length; i++) {
      try {
        var hit = docs[i].querySelector(sel);
        if (hit) return hit;
      } catch (e) {}
    }
    return null;
  }
  function readSideBetsAcrossDocs() {
    var docs = getAccessibleDocs();
    var best = readSideBets({selectors: cfg.sideSel, payoutSelectors: cfg.sidePayoutSel}, document, window);
    for (var i = 1; i < docs.length; i++) {
      var cand = readSideBets({selectors: cfg.sideSel, payoutSelectors: cfg.sidePayoutSel}, docs[i], docs[i].defaultView || window);
      if (cand.availableCount > best.availableCount) best = cand;
    }
    return best;
  }
  function fmtCard(c) { return c ? RANK_LABELS[c.rank - 1] + (c.suit || '') : 'not found'; }
  function cardSig(d, t) { return d && t ? d.rank + (d.suit || '') + '|' + t.rank + (t.suit || '') : null; }

  // Read-only exposure bridge for backend HBBEmitter / provider API callback
  function pushEmitterTotals(data) {
    if (!data || typeof data !== 'object') return false;
    var parsed = extractExposureFromPayload(data);
    if (!parsed.hasTotals) return false;
    rt.emitterFeed = Object.assign({ts: Date.now()}, parsed);
    return true;
  }
  window.HBBExposureBridge = {pushTotals: pushEmitterTotals};
  try {
    if (pageWin && pageWin !== window) {
      if (typeof exportFunction === 'function') {
        var bridgeObj = (typeof cloneInto === 'function') ? cloneInto({}, pageWin) : {};
        exportFunction(pushEmitterTotals, bridgeObj, {defineAs: 'pushTotals'});
        pageWin.HBBExposureBridge = bridgeObj;
      } else {
        pageWin.HBBExposureBridge = {pushTotals: pushEmitterTotals};
      }
    }
    window.addEventListener('hbb:exposure', function (ev) {
      if (ev && ev.detail) pushEmitterTotals(ev.detail);
    });
  } catch (e) {}

  function safeProbeUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return '';
    try {
      var u = new URL(rawUrl, location.href);
      return u.origin + u.pathname;
    } catch (e) {
      return String(rawUrl).split('?')[0].slice(0, 80);
    }
  }

  function addNetProbe(kind, rawUrl, ext) {
    if (isIgnoredProbeUrl(rawUrl)) return;
    var mode = ext.hasTotals ? 'TOTALS_FOUND' : (ext.hasOddsOnly ? 'ODDS_ONLY' : 'META_ONLY');
    var src = safeProbeUrl(rawUrl) || kind;
    var metaParts = [];
    if (ext.timer != null) metaParts.push('timer=' + ext.timer);
    if (ext.roundId != null) metaParts.push('round=' + ext.roundId);
    if (ext.dragonCard || ext.tigerCard) metaParts.push('cards=yes');
    var summary = mode === 'TOTALS_FOUND'
      ? ('D=' + ext.dragonTotal + ', T=' + ext.tigerTotal)
      : (mode === 'ODDS_ONLY' ? 'Odds only (no pool totals)' : (metaParts.join(', ') || 'meta'));
    var entry = kind + ' ' + src + ' -> ' + summary;
    rt.netProbes = rt.netProbes.filter(function (x) { return x !== entry; });
    rt.netProbes.unshift(entry);
    if (rt.netProbes.length > 5) rt.netProbes.length = 5;
  }

  function recordNetworkPayload(raw, kind, rawUrl) {
    try {
      if (isIgnoredProbeUrl(rawUrl)) return;
      var obj = parseNetworkJson(raw);
      if (!obj || typeof obj !== 'object') return;
      if (obj.source === 'HBB' || obj.source === 'HBB-DASH') return;
      var ext = extractExposureFromPayload(obj);
      var stamp = Date.now();
      if (ext.hasTotals) {
        if (kind === 'API') {
          rt.exposureApiFeed = Object.assign({ts: stamp}, ext);
        } else {
          rt.netFeed = Object.assign({ts: stamp}, ext);
        }
        addNetProbe(kind || 'NET', rawUrl || '', ext);
      } else if (ext.hasOddsOnly || ext.timer != null || ext.dragonCard || ext.tigerCard || ext.roundId != null) {
        // Keep odds/timer/cards metadata separate so odds-only frames never wipe real totals
        rt.netMetaFeed = Object.assign({ts: stamp}, ext);
        addNetProbe(kind || 'NET', rawUrl || '', ext);
      }
    } catch (e) {}
  }

  function observeResourceEndpoints() {
    var found = [];
    try {
      if (typeof performance === 'undefined' || !performance.getEntriesByType) return found;
      var dOrig = dashOrigin();
      var entries = performance.getEntriesByType('resource') || [];
      for (var i = entries.length - 1; i >= 0 && found.length < 4; i--) {
        var en = entries[i];
        if (!en || !en.name) continue;
        if (en.initiatorType !== 'fetch' && en.initiatorType !== 'xmlhttprequest') continue;
        if (dOrig && en.name.indexOf(dOrig) === 0) continue;
        if (isIgnoredProbeUrl(en.name)) continue;
        if (/\.(?:js|css|png|jpe?g|webp|gif|svg|woff2?|ttf|ico)(?:$|[?#])/i.test(en.name)) continue;
        var cleanUrl = safeProbeUrl(en.name);
        if (cleanUrl && found.indexOf(cleanUrl) === -1) found.push(cleanUrl);
      }
    } catch (e) {}
    return found;
  }

  function wrapWindowProp(win, prop, wrapperBuilder) {
    try {
      var orig = win[prop];
      if (!orig) return;
      var wrapped = wrapperBuilder(orig);
      if (typeof exportFunction === 'function' && win !== window) {
        try {
          exportFunction(wrapped, win, {defineAs: prop});
          return;
        } catch (e) {}
      }
      win[prop] = wrapped;
    } catch (e) {}
  }

  // Strictly passive, read-only observer for fetch, XHR, WebSocket/Socket.IO, postMessage & same-origin iframes
  function installPassiveObserverOnWindow(win) {
    if (!win || win.__HBB_NET_HOOKED__) return;
    try {
      win.__HBB_NET_HOOKED__ = true;
      if (typeof win.fetch === 'function') {
        wrapWindowProp(win, 'fetch', function (origFetch) {
          return function () {
            var reqUrl = typeof arguments[0] === 'string' ? arguments[0] : (arguments[0] && arguments[0].url) || '';
            var p = origFetch.apply(this, arguments);
            try {
              p.then(function (res) {
                try {
                  if (res && res.ok && typeof res.clone === 'function') {
                    var ct = (res.headers && res.headers.get && res.headers.get('content-type')) || '';
                    if (/json|text/i.test(ct)) {
                      res.clone().text().then(function (txt) {
                        if (txt && txt.length < 200000) recordNetworkPayload(txt, 'FETCH', res.url || reqUrl);
                      }).catch(function () {});
                    }
                  }
                } catch (e) {}
              }).catch(function () {});
            } catch (e) {}
            return p;
          };
        });
      }
      if (typeof win.XMLHttpRequest === 'function' && win.XMLHttpRequest.prototype) {
        var proto = win.XMLHttpRequest.prototype;
        wrapWindowProp(proto, 'open', function (origOpen) {
          return function (method, url) {
            this.__hbbUrl = url || '';
            return origOpen.apply(this, arguments);
          };
        });
        wrapWindowProp(proto, 'send', function (origSend) {
          return function () {
            try {
              var xhr = this;
              xhr.addEventListener('load', function () {
                try {
                  if (xhr.status >= 200 && xhr.status < 300) {
                    if (!xhr.responseType || xhr.responseType === 'text') {
                      if (typeof xhr.responseText === 'string' && xhr.responseText.length < 200000) {
                        recordNetworkPayload(xhr.responseText, 'XHR', xhr.responseURL || xhr.__hbbUrl);
                      }
                    } else if (xhr.responseType === 'json' && xhr.response) {
                      recordNetworkPayload(xhr.response, 'XHR', xhr.responseURL || xhr.__hbbUrl);
                    }
                  }
                } catch (e) {}
              });
            } catch (e) {}
            return origSend.apply(this, arguments);
          };
        });
      }
      if (typeof win.WebSocket === 'function' && win.WebSocket.prototype) {
        var OrigWS = win.WebSocket;
        try {
          var wrappedWs = function (url, protocols) {
            var ws = protocols !== undefined ? new OrigWS(url, protocols) : new OrigWS(url);
            try {
              ws.addEventListener('message', function (ev) {
                if (ev && typeof ev.data === 'string' && ev.data.length < 200000) {
                  recordNetworkPayload(ev.data, 'WS', typeof url === 'string' ? url : '');
                }
              });
            } catch (e) {}
            return ws;
          };
          wrappedWs.prototype = OrigWS.prototype;
          win.WebSocket = wrappedWs;
        } catch (e) {}
      }
      if (typeof win.addEventListener === 'function') {
        win.addEventListener('message', function (ev) {
          try {
            if (!ev || ev.origin === dashOrigin()) return;
            if (ev.data && (typeof ev.data === 'object' || typeof ev.data === 'string')) {
              recordNetworkPayload(ev.data, 'MSG', ev.origin || '');
            }
          } catch (e) {}
        });
      }
    } catch (e) {}
  }
  installPassiveObserverOnWindow(window);
  if (pageWin && pageWin !== window) installPassiveObserverOnWindow(pageWin);

  function normalizeExposureApiUrl(raw) {
    var trimmed = raw ? String(raw).trim() : '';
    if (!trimmed) return '';
    if (trimmed.charAt(0) === '/') {
      var dOrigin = dashOrigin();
      if (dOrigin) return dOrigin + trimmed;
    }
    return trimmed;
  }

  function isValidExposureUrl(u) {
    var normalized = normalizeExposureApiUrl(u);
    if (!normalized) return false;
    return /^https:\/\//i.test(normalized) || /^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(normalized);
  }

  // ---------- read page ----------
  function readPage() {
    var out = {ok: true, hasPoolTotals: false, totalsSource: 'none', adminBridgeOrigin: '', oddsOnlyDetected: false, detectedOdds: null, err: [], timer: null, balance: null, dragon: null, tiger: null, tie: 0, roundRaw: null, dragonCard: null, tigerCard: null};
    function txt(k) { var el = q(cfg.sel[k]); return el ? (el.value !== undefined && el.tagName === 'INPUT' ? el.value : el.textContent) : null; }
    var nowMs = Date.now();
    var role = getTabRole();
    var em = rt.emitterFeed && (nowMs - rt.emitterFeed.ts <= 15000) ? rt.emitterFeed : null;
    var nf = rt.netFeed && (nowMs - rt.netFeed.ts <= 15000) ? rt.netFeed : null;
    var apiFeed = rt.exposureApiFeed && (nowMs - rt.exposureApiFeed.ts <= 15000) ? rt.exposureApiFeed : null;
    var nfMeta = rt.netMetaFeed && (nowMs - rt.netMetaFeed.ts <= 15000) ? rt.netMetaFeed : null;
    var adm = null;
    if (role === 'game') {
      var bcFeed = parseSharedExposure(rt.adminSharedFeed, nowMs);
      var gmFeed = parseSharedExposure(sharedExposure(true), nowMs);
      adm = bcFeed && (!gmFeed || bcFeed.ts >= gmFeed.ts) ? bcFeed : gmFeed;
    }

    function mergeMeta(src) {
      if (!src) return;
      if (out.timer == null && src.timer != null) out.timer = src.timer;
      if (out.roundRaw == null && src.roundId != null) out.roundRaw = src.roundId;
      if (out.balance == null && src.balance != null) out.balance = src.balance;
      if (!out.dragonCard && src.dragonCard) out.dragonCard = src.dragonCard;
      if (!out.tigerCard && src.tigerCard) out.tigerCard = src.tigerCard;
    }

    out.timer = parseTimer(txt('timer'));
    out.balance = parseBalanceText(txt('balance'));
    out.dragon = parseNum(txt('dragon'));
    out.tiger = parseNum(txt('tiger'));
    var tie = parseNum(txt('tie')); out.tie = tie == null ? 0 : tie;
    out.roundRaw = txt('roundId');
    out.dragonCard = cfg.sel.dragonCard ? parseCard(q(cfg.sel.dragonCard)) : null;
    out.tigerCard = cfg.sel.tigerCard ? parseCard(q(cfg.sel.tigerCard)) : null;
    if (!out.dragonCard || !out.tigerCard) {
      var scanned = scanVisibleDealtCards(getAccessibleDocs(), ui && ui.host);
      if (!out.dragonCard && scanned.dragonCard) out.dragonCard = scanned.dragonCard;
      if (!out.tigerCard && scanned.tigerCard) out.tigerCard = scanned.tigerCard;
    }

    if (em && em.hasTotals) {
      out.totalsSource = 'emitter';
      out.dragon = em.dragonTotal;
      out.tiger = em.tigerTotal;
      if (em.tieTotal != null) out.tie = em.tieTotal;
      mergeMeta(em);
      mergeMeta(nfMeta);
    } else if (nf && nf.hasTotals) {
      out.totalsSource = 'exposure_api';
      out.dragon = nf.dragonTotal;
      out.tiger = nf.tigerTotal;
      if (nf.tieTotal != null) out.tie = nf.tieTotal;
      mergeMeta(nf);
      mergeMeta(nfMeta);
    } else if (apiFeed && apiFeed.hasTotals) {
      out.totalsSource = 'exposure_api';
      out.dragon = apiFeed.dragonTotal;
      out.tiger = apiFeed.tigerTotal;
      if (apiFeed.tieTotal != null) out.tie = apiFeed.tieTotal;
      mergeMeta(apiFeed);
      mergeMeta(nfMeta);
    } else if (adm && adm.hasTotals) {
      out.totalsSource = 'exposure_api';
      out.adminBridgeOrigin = adm.sourceOrigin || 'admin_tab';
      out.dragon = adm.dragonTotal;
      out.tiger = adm.tigerTotal;
      if (adm.tieTotal != null) out.tie = adm.tieTotal;
      mergeMeta(adm);
      mergeMeta(nfMeta);
    } else if (out.dragon != null && out.tiger != null) {
      out.totalsSource = 'dom';
      mergeMeta(nfMeta);
    } else {
      out.totalsSource = 'none';
      mergeMeta(nfMeta);
      if (nfMeta && nfMeta.hasOddsOnly) {
        out.oddsOnlyDetected = true;
        out.detectedOdds = nfMeta.detectedOdds;
      }
      if (!out.oddsOnlyDetected) {
        var docs = getAccessibleDocs();
        for (var di = 0; di < docs.length; di++) {
          var domOdds = detectPageOddsOnly(docs[di], cfg.sel);
          if (domOdds.oddsOnly) {
            out.oddsOnlyDetected = true;
            out.detectedOdds = domOdds.detectedOdds;
            break;
          }
        }
      }
    }

    // When account ID has 0 points / no balance or balance is not yet parsed, default balance to 0 so card reading and live tracking continue uninterrupted
    if (out.balance == null) {
      out.balance = 0;
    }
    out.hasPoolTotals = out.totalsSource !== 'none' && out.dragon != null && out.tiger != null;
    if (out.totalsSource === 'none') {
      ['timer', 'dragon', 'tiger'].forEach(function (k) { if (out[k] == null) { out.ok = false; out.err.push(k); } });
    } else {
      if (out.timer == null) { out.ok = false; out.err.push('timer'); }
    }
    return out;
  }

  // ---------- bridge ----------
  function allTargets() {
    var out = [];
    function pushWin(w) {
      try {
        if (w && !w.closed && out.indexOf(w) === -1) out.push(w);
      } catch (e) {}
    }
    pushWin(rt.win);
    pushWin(window.opener);
    pushWin(ui.frame && ui.frame.contentWindow);
    return out;
  }
  function target() {
    if (rt.win && !rt.win.closed) return rt.win;
    if (window.opener && !window.opener.closed) return window.opener;
    if (ui.frame && ui.frame.contentWindow) return ui.frame.contentWindow;
    return null;
  }
  function isTrustedDashSource(src) {
    if (!src) return false;
    if (src === target()) return true;
    if (ui.frame && ui.frame.contentWindow === src) return true;
    if (rt.win && !rt.win.closed && rt.win === src) return true;
    if (window.opener && !window.opener.closed && window.opener === src) return true;
    return false;
  }
  function send(msg, preferredTarget) {
    var o = dashOrigin();
    if (!o) return false;
    msg.source = 'HBB';
    if (preferredTarget) {
      try {
        if (preferredTarget.closed) return false;
        preferredTarget.postMessage(msg, o);
        return true;
      } catch (e) {
        return false;
      }
    }
    var list = allTargets();
    var sentAny = false;
    for (var i = 0; i < list.length; i++) {
      try {
        list[i].postMessage(msg, o);
        sentAny = true;
      } catch (e) {}
    }
    if (!sentAny) {
      try {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage(msg, o);
          sentAny = true;
        }
      } catch (e) {}
    }
    return sentAny;
  }
  window.addEventListener('message', function (ev) {
    var o = dashOrigin();
    if (!o || ev.origin !== o || !isTrustedDashSource(ev.source)) return;
    var d = ev.data;
    if (!d || d.source !== 'HBB-DASH') return;
    if (d.type === 'ping') {
      var nowPing = Date.now();
      send({
        type: 'pong',
        timestamp: nowPing,
        pingTs: d.ts || nowPing,
        roundId: rt.round.id,
        balance: rt.last && rt.last.p ? rt.last.p.balance : 0,
        msgs: rt.msgs
      }, ev.source);
      tick().catch(function () {});
      return;
    }
    if (d.type === 'settings') {
      cfg.settings = sanitizeSettings(d.payload, cfg.settings);
      save();
      log('Settings received');
      if (lastAutoSetupReport && !rt.reportSentToDash) {
        if (send(lastAutoSetupReport, ev.source)) rt.reportSentToDash = true;
      }
    }
    else if (d.type === 'start') { if (!rt.killed) { rt.running = true; log('START from dashboard'); } else log('START ignored: killed'); }
    else if (d.type === 'stop') { rt.running = false; log('STOP from dashboard'); }
    else if (d.type === 'dryRun') {
      if (d.dryRun) {
        rt.dryRun = true;
        log('Dry-Run ON (from dashboard)');
      } else {
        var pDash = readPage();
        var hasBetCtrls = !!(cfg.bet.dragonBtn && cfg.bet.tigerBtn && (cfg.bet.amountInput || cfg.chips));
        if (!rt.killed && getTabRole() !== 'admin' && pDash.hasPoolTotals && hasBetCtrls) {
          rt.dryRun = false;
          log('Dry-Run OFF (LIVE armed from dashboard)');
        } else {
          rt.dryRun = true;
          log('LIVE toggle ignored: requires pool totals and bet controls');
        }
      }
    }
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
  function findDynamicStakeInput() {
    var docs = getAccessibleDocs();
    for (var di = 0; di < docs.length; di++) {
      var list = docs[di].querySelectorAll('input');
      for (var ii = 0; ii < list.length; ii++) {
        var e = list[ii];
        if (!isShown(e)) continue;
        var ty = (e.getAttribute('type') || 'text').toLowerCase();
        if (!/^(number|tel|text)$/.test(ty)) continue;
        var meta = (hintOf(e) + ' ' + hintOf(e.parentElement) + ' ' + (e.getAttribute('placeholder') || '').toLowerCase()).trim();
        if (/\b(user|username|pass|password|login|email|search|promo|coupon)\b/.test(meta)) continue;
        if (/amount|stake|bet|wager|betslip|place/.test(meta) || ty === 'number') return e;
      }
    }
    return null;
  }
  function findDynamicConfirmBtn() {
    var docs = getAccessibleDocs();
    for (var di = 0; di < docs.length; di++) {
      var btns = docs[di].querySelectorAll('button,[role=button],input[type=button],input[type=submit]');
      for (var bi = 0; bi < btns.length; bi++) {
        var b = btns[bi];
        if (isShown(b) && /^(confirm( bet)?|place bet|bet now|confirm & bet|confirm and bet|submit bet)$/i.test(flat(b.textContent || b.value))) {
          return b;
        }
      }
    }
    return null;
  }
  async function fillAmountOrChips(amount) {
    var input = q(cfg.bet.amountInput);
    if (input) { setInput(input, amount); return true; }
    var chips; try { chips = JSON.parse(cfg.chips || '{}'); } catch (e) { chips = {}; }
    var vals = Object.keys(chips).map(Number).filter(function (n) { return n > 0; }).sort(function (a, b) { return b - a; });
    if (!vals.length) return false;
    var left = amount, clicks = 0;
    for (var i = 0; i < vals.length; i++) {
      var chip = q(chips[vals[i]]);
      if (!chip) throw new Error('chip ' + vals[i] + ' missing');
      while (left >= vals[i] - 1e-9 && clicks < 60) { chip.click(); left -= vals[i]; clicks++; await wait(60); }
    }
    if (left > 1e-9 || clicks >= 60) throw new Error('cannot compose amount ' + amount + ' from chips');
    return true;
  }
  async function placeLive(side, amount) {
    var btn = q(cfg.bet[side.toLowerCase() + 'Btn']);
    if (!btn) throw new Error('side button missing');
    var hasAmountBefore = !!q(cfg.bet.amountInput);
    var hasChipsBefore = false;
    if (!hasAmountBefore) {
      try { hasChipsBefore = Object.keys(JSON.parse(cfg.chips || '{}')).length > 0; } catch (e) {}
    }
    if (hasAmountBefore || hasChipsBefore) {
      var confirmBefore = cfg.bet.confirmBtn ? q(cfg.bet.confirmBtn) : null;
      if (cfg.bet.confirmBtn && !confirmBefore) throw new Error('confirm button missing');
      await fillAmountOrChips(amount);
      await wait(120); btn.click();
      if (confirmBefore) { await wait(150); confirmBefore.click(); }
      return;
    }
    // Exchange betslips mount stake input + confirm button only after clicking Dragon/Tiger
    btn.click();
    await wait(180);
    var filled = await fillAmountOrChips(amount);
    if (!filled) {
      var dynInput = findDynamicStakeInput();
      if (dynInput) { setInput(dynInput, amount); filled = true; }
    }
    if (!filled) throw new Error('no amount input or chips configured');
    var confirmDynamic = cfg.bet.confirmBtn ? q(cfg.bet.confirmBtn) : findDynamicConfirmBtn();
    if (cfg.bet.confirmBtn && !confirmDynamic) throw new Error('confirm button missing');
    if (confirmDynamic) { await wait(120); confirmDynamic.click(); }
  }

  async function tick(isPeriodic) {
    var p = readPage(), now = Date.now(), role = getTabRole();
    // Admin Exposure Panel tab is strictly read-only: never places bets, always shares fresh totals cross-tab
    if (role === 'admin') {
      rt.dryRun = true;
      rt.running = false;
      if (p.hasPoolTotals && p.dragon != null && p.tiger != null) {
        var pubPayload = {
          ts: now,
          dragonTotal: p.dragon,
          tigerTotal: p.tiger,
          tieTotal: p.tie || 0,
          roundId: p.roundRaw ? String(p.roundRaw).trim().slice(0, 48) : null,
          timer: p.timer,
          dragonCard: p.dragonCard || null,
          tigerCard: p.tigerCard || null,
          sourceOrigin: location.origin
        };
        sharedExposure(false, pubPayload);
        try { if (sharedBc) sharedBc.postMessage({type: 'admin_exposure', payload: pubPayload}); } catch (e) {}
        rt.adminPublishedCount++;
      }
      rt.status = p.hasPoolTotals
        ? 'ADMIN EXPOSURE SOURCE (D=' + p.dragon + ', T=' + p.tiger + ')'
        : 'ADMIN TAB (Pick or auto-detect Dragon/Tiger pool totals)';
      rt.last = {p: p, loss: 0, simActive: false, effectiveTimer: p.timer, simTot: null, cards: null};
      render();
      return;
    }

    // Always enforce Dry-Run when pool totals are missing (odds-only customer page)
    if (!p.hasPoolTotals) {
      rt.dryRun = true;
    }

    // Simulation mode fallback ONLY when Dry-Run is active & running on a customer odds-only page without site pool totals
    var simActive = !p.hasPoolTotals && rt.dryRun && rt.running && !rt.killed;
    if (simActive && isPeriodic) {
      rt.simRound.timer -= 1;
      if (rt.simRound.timer <= 0) {
        rt.simRound.id += 1;
        rt.simRound.timer = 15;
        rt.simRound.dragon = Math.round((2500 + Math.random() * 8500) / 100) * 100;
        rt.simRound.tiger = Math.round((2500 + Math.random() * 8500) / 100) * 100;
        rt.simRound.tie = Math.round((200 + Math.random() * 800) / 50) * 50;
      } else if (rt.simRound.timer > 3) {
        rt.simRound.dragon += Math.random() < 0.5 ? 200 : 0;
        rt.simRound.tiger += Math.random() < 0.5 ? 300 : 0;
      }
    }

    var effectiveTimer = p.timer != null ? p.timer : (simActive ? rt.simRound.timer : null);

    // round tracking
    var rid = p.roundRaw && String(p.roundRaw).trim() ? String(p.roundRaw).trim().slice(0, 40) : null;
    if (!rid) {
      if (simActive && p.timer == null) {
        rid = 'SIM-' + rt.simRound.id;
      } else {
        if (rt.lastTimer != null && effectiveTimer != null && effectiveTimer > rt.lastTimer + 5) rt.roundId++;
        rid = (simActive ? 'SIM-' : '') + String(rt.roundId);
      }
    }
    rt.lastTimer = effectiveTimer;
    var prevRoundId = rt.round.id;
    var rawSig = cardSig(p.dragonCard, p.tigerCard);
    if (rt.round.id !== rid) {
      rt.round = {id: rid, bets: 0, spent: 0, own: {Dragon: 0, Tiger: 0, Tie: 0}, staleSig: prevRoundId !== null ? rawSig : null};
      rt.lastSide = null;
    }
    // Stale check across round transitions
    var isStale = !!(rawSig && rt.round.staleSig && rawSig === rt.round.staleSig);
    if (!isStale && rt.round.staleSig && (rawSig !== rt.round.staleSig || (!p.dragonCard && !p.tigerCard))) {
      rt.round.staleSig = null;
    }
    // Transmit cards as soon as detected (even single card deal or when balance/points is 0)
    var sendDragonCard = !isStale && p.dragonCard ? p.dragonCard : null;
    var sendTigerCard = !isStale && p.tigerCard ? p.tigerCard : null;
    var sideRead = readSideBetsAcrossDocs();
    rt.lastSide = sideRead;
    // daily loss
    if (p.balance != null) {
      if (day.start == null) day.start = p.balance;
      try { sessionStorage.setItem('hbb_day', JSON.stringify(day)); } catch (e) {}
    }
    var loss = p.balance != null && day.start != null ? Math.max(0, day.start - p.balance) : 0;
    var S = cfg.settings;
    rt.status = rt.killed
      ? 'KILLED'
      : simActive
        ? 'Dry-Run Simulation (No site pool totals)'
        : !p.hasPoolTotals
          ? 'Simulation / Dry-Run Ready (Odds-Only Page)'
          : !p.ok
            ? 'Selector error: ' + p.err.join(',')
            : rt.running
              ? (rt.dryRun ? 'Running (dry-run)' : (p.balance <= 0 ? 'LIVE (0 Pts Observer)' : 'LIVE running'))
              : 'Stopped';
    var tot = p.hasPoolTotals
      ? {Dragon: p.dragon, Tiger: p.tiger, Tie: p.tie}
      : simActive
        ? {Dragon: rt.simRound.dragon, Tiger: rt.simRound.tiger, Tie: rt.simRound.tie}
        : {Dragon: 0, Tiger: 0, Tie: 0};
    rt.last = {p: p, loss: loss, simActive: simActive, effectiveTimer: effectiveTimer, simTot: simActive ? tot : null, cards: (sendDragonCard || sendTigerCard) ? {dragon: sendDragonCard, tiger: sendTigerCard} : null};
    var connOk = !!(dashOrigin() && allTargets().length > 0);
    var liveReport = buildLiveAutoSetupSummary(p, sideRead);
    send({
      type: 'state',
      timestamp: now,
      roundId: rid,
      timer: effectiveTimer || 0,
      balance: p.balance || 0,
      dragonTotal: tot.Dragon,
      tigerTotal: tot.Tiger,
      tieTotal: tot.Tie,
      totalsSource: p.totalsSource,
      oddsOnlyDetected: p.oddsOnlyDetected || !p.hasPoolTotals,
      detectedOdds: p.detectedOdds,
      running: rt.running && !rt.killed && (p.hasPoolTotals ? p.ok : rt.dryRun),
      dryRun: rt.dryRun,
      statusText: rt.status.slice(0, 90),
      dragonCard: sendDragonCard,
      tigerCard: sendTigerCard,
      sideBetTotals: sideRead.totals,
      marketAvailability: sideRead.availability,
      sideBetPayouts: sideRead.payouts,
      autoSetupReport: liveReport,
      freshnessMs: Math.max(0, Date.now() - sideRead.readAt),
      connectionStatus: connOk ? 'connected' : 'awaiting_dashboard'
    });
    if (lastAutoSetupReport && !rt.reportSentToDash && connOk) {
      if (send(lastAutoSetupReport)) rt.reportSentToDash = true;
    }
    rt.msgs++;
    // Simulated Dry-Run decision when site has no pool totals (zero real clicks ever)
    if (simActive && rt.dryRun && !rt.busy && effectiveTimer > 0 && effectiveTimer <= S.lastNSeconds && rt.round.bets < S.maxBetsPerRound) {
      var simBalance = p.balance >= S.minBalance + S.betStep ? p.balance : 10000;
      var simDec = decide(tot, S, simBalance, S.maxBetPerRound - rt.round.spent);
      if (simDec) {
        rt.round.bets++; rt.round.spent += simDec.amount; rt.round.own[simDec.side] += simDec.amount;
        log('[sim-dry] ' + simDec.side + ' ' + simDec.amount + ' (' + simDec.reason + ')');
        send({type: 'bet', side: simDec.side, amount: simDec.amount, roundId: rid, time: new Date().toTimeString().slice(0, 8), reason: '[SIM] ' + simDec.reason, verification: 'dry-run'});
      }
    }
    // Real pool decision (strictly requires real pool totals from HBBEmitter, Exposure API, or DOM)
    if (rt.running && !rt.killed && p.ok && p.hasPoolTotals && !rt.busy && p.timer > 0 && p.timer <= S.lastNSeconds) {
      if (loss >= S.maxDailyLoss) { rt.running = false; log('Daily loss limit reached: stopped'); render(); return; }
      if (rt.round.bets >= S.maxBetsPerRound) return;
      var players = {Dragon: Math.max(0, tot.Dragon - rt.round.own.Dragon), Tiger: Math.max(0, tot.Tiger - rt.round.own.Tiger), Tie: Math.max(0, tot.Tie - rt.round.own.Tie)};
      var evalBal = rt.dryRun && p.balance < S.minBalance + S.betStep ? 10000 : p.balance;
      var dec = decide(players, S, evalBal, S.maxBetPerRound - rt.round.spent);
      if (!dec) return;
      rt.busy = true;
      try {
        var verification = 'dry-run';
        if (!rt.dryRun) {
          await placeLive(dec.side, dec.amount);
          await wait(900);
          var after = parseBalanceText((q(cfg.sel.balance) || {}).textContent);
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
  function selectorFor(el) { return cssPath(el, (el && el.ownerDocument) || document); }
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
      if (getTabRole() === 'admin') { log('Admin Exposure tab never bets — open your Game Table tab to Start.'); return render(); }
      if (rt.killed) { log('Reset kill first'); return render(); }
      var p = readPage();
      if (!rt.dryRun) {
        if (!p.hasPoolTotals) { log('Cannot start LIVE: no pool totals (connect Admin Tab, HBBEmitter or Exposure API)'); return render(); }
        if (!p.ok) { log('Cannot start LIVE: fix selectors (' + p.err.join(',') + ')'); return render(); }
        if (!dashOrigin()) { log('Cannot start LIVE without dashboard URL'); return render(); }
      } else if (!p.hasPoolTotals) {
        log('Started Dry-Run Simulation (live balance' + (p.timer != null ? ' + live timer' : ' + 15s sim timer') + ')');
      } else {
        log('Started (Dry-Run)');
      }
      rt.running = true; render();
    };
    el.querySelector('[data-a=stop]').onclick = function () { rt.running = false; log('Stopped'); render(); };
    el.querySelector('[data-a=unkill]').onclick = function () { rt.killed = false; log('Kill reset (still stopped, dry-run)'); render(); };
    el.querySelector('[data-a=dry]').onclick = function () {
      if (getTabRole() === 'admin') { log('Admin Exposure tab stays read-only.'); return render(); }
      if (!rt.dryRun) { rt.dryRun = true; rt.running = false; log('Dry-run ON'); return render(); }
      var pNow = readPage();
      if (!pNow.hasPoolTotals) {
        log('Cannot disable Dry-Run: Odds-only page (Dragon/Tiger pool totals unavailable). Connect Admin Tab, HBBEmitter or Exposure API.');
        return render();
      }
      var need = ['dragonBtn', 'tigerBtn'].some(function (k) { return !cfg.bet[k]; }) || (!cfg.bet.amountInput && !cfg.chips);
      if (need) { log('Configure bet buttons and amount input/chips first (Setup tab)'); return render(); }
      var a = window.prompt('LIVE places real bets on this page. Only on a table you own or have permission to automate.\nType exactly: I CONFIRM LIVE');
      if (a === 'I CONFIRM LIVE') { rt.dryRun = false; rt.running = false; log('Dry-run OFF (LIVE armed, press Start)'); } else log('Live not enabled');
      render();
    };
  }

  function buildSetup() {
    var el = ui.p.set, h = '<div class="card"><b>Tab Role (Cross-Tab Admin Exposure Bridge)</b><br><span style="color:#94a3b8">Is tab ko <b>Game Table</b> rakhein; agar aapke paas doosre tab/domain par Admin/Exposure Panel khula hai toh us tab par <b>Admin Exposure Panel</b> chunein — asli totals apne-aap is Game tab par aayenge.</span>' +
      '<div class="row" style="margin-top:6px"><button class="b" data-role="game">Game Table (Betting)</button><button class="b" data-role="admin">Admin Exposure Panel</button></div>' +
      '<div class="mono" data-k="roleInfo" style="margin-top:4px;color:#38bdf8"></div></div>' +
      '<div class="card"><b>Auto Setup</b><br>Open the game or admin table page, then tap the button. It finds timer, balance, Dragon/Tiger/Tie totals, side bets, bet buttons and cards. If this customer page only shows Odds (no total stakes), use an <b>Admin Exposure Panel tab</b>, backend <b>HBBEmitter</b>, or the <b>Dashboard Exposure API</b> below.</div>' +
      '<button class="b go" data-a="auto" style="width:100%">Auto Setup (detect everything)</button><div class="card mono" data-k="autoRep">Not run yet.</div>' +
      '<div class="card" data-k="missingPicks"></div>' +
      '<div class="card mono" data-k="netProbe">Network Probe (Fetch/XHR/WS/Iframe): listening...</div>' +
      '<label>Dashboard URL (https, your deployed HBB app)</label><input data-f="dashboardUrl" inputmode="url" placeholder="https://your-dashboard.example/">' +
      '<label>Exposure API URL (read-only GET JSON for Dragon/Tiger totals)</label><input data-f="exposureApiUrl" inputmode="url" placeholder="https://your-dashboard.example/api/exposure/live">' +
      '<div class="row" style="margin-top:6px"><button class="b" data-a="useDashExposure">Use Dashboard Exposure API (/api/exposure/live)</button></div>' +
      '<div class="card" data-k="origin"></div><h4>Read selectors (tap Pick, then tap the number on the page)</h4>';
    SEL_KEYS.forEach(function (k) {
      var opt = k === 'roundId' || k === 'tie' || k === 'dragonCard' || k === 'tigerCard';
      h += '<label>' + k + (opt ? ' (optional)' : '') + '</label><div class="sf"><input data-g="sel" data-f="' + k + '"><button class="b" data-pick="sel:' + k + '">Pick</button></div>';
    });
    h += '<details class="card"><summary><b>Side Bet Selectors (40 markets: Big/Small/Even/Odd/Red/Black/Pair/Suited Tie/Ranks · read-only, optional)</b></summary><p class="mono">Leave empty for markets not present on your table. Missing markets stay null (never 0) and zero bet clicks are ever made on side bets.</p>';
    SIDE_SPECS.forEach(function (sp) {
      h += '<label>' + esc(sp.label) + ' (' + esc(sp.key) + ')</label><div class="sf"><input data-g="sideSel" data-f="' + esc(sp.key) + '" placeholder="Unconfigured total selector"><button class="b" data-pick="side:' + esc(sp.key) + '">Pick</button></div>';
    });
    h += '</details>';
    h += '<h4>Bet controls (only needed for LIVE)</h4>';
    BET_KEYS.forEach(function (k) { h += '<label>' + k + '</label><div class="sf"><input data-g="bet" data-f="' + k + '"><button class="b" data-pick="bet:' + k + '">Pick</button></div>'; });
    h += '<h4>Auto login (optional)</h4><div class="card warn">ID and password are stored ONLY in this browser (userscript storage, not encrypted). They are never sent to the dashboard. Use it only on your own device.</div>' +
      '<label><input type="checkbox" data-l="enabled" style="width:auto;min-height:0"> Log in automatically when the login form shows (max 2 tries per session)</label>' +
      '<label>User ID</label><input data-l="user" autocomplete="off"><label>Password</label><input data-l="pass" type="password" autocomplete="off">';
    h += '<label>Chips JSON if no amount input, e.g. {"10":".chip10","100":".chip100"}</label><textarea rows="3" data-f="chips"></textarea>' +
      '<div class="row"><button class="b go" data-a="save">Save</button><button class="b" data-a="test">Test read</button></div><div class="card mono" data-k="test"></div>' +
      '<div class="card mono" data-k="settings"></div>';
    el.innerHTML = h;
    el.querySelector('[data-f=dashboardUrl]').value = cfg.dashboardUrl;
    el.querySelector('[data-f=exposureApiUrl]').value = cfg.exposureApiUrl || '';
    el.querySelector('[data-f=chips]').value = cfg.chips;
    el.querySelector('[data-l=enabled]').checked = cfg.login.enabled;
    el.querySelector('[data-l=user]').value = cfg.login.user;
    el.querySelector('[data-l=pass]').value = cfg.login.pass;
    Array.prototype.forEach.call(el.querySelectorAll('[data-role]'), function (btn) {
      btn.onclick = function () {
        var r = btn.getAttribute('data-role');
        setTabRole(r);
        log('Tab Role set to: ' + (r === 'admin' ? 'Admin Exposure Panel (read-only publisher)' : 'Game Table'));
        render(true);
      };
    });
    el.querySelector('[data-a=useDashExposure]').onclick = function () {
      var o = dashOrigin();
      if (!o) { el.querySelector('[data-k=test]').textContent = 'Set Dashboard URL first.'; return; }
      var apiUrl = o + '/api/exposure/live';
      cfg.exposureApiUrl = apiUrl;
      el.querySelector('[data-f=exposureApiUrl]').value = apiUrl;
      save();
      log('Exposure API set to Dashboard Relay: ' + apiUrl);
      el.querySelector('[data-k=test]').textContent = 'Connected to Dashboard Exposure API: ' + apiUrl;
      render(true);
    };
    el.querySelector('[data-a=auto]').onclick = function () { runAutoSetup(true); };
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
      cfg.dashboardUrl = u;
      var rawExU = el.querySelector('[data-f=exposureApiUrl]').value.trim();
      var exU = normalizeExposureApiUrl(rawExU);
      if (exU && !isValidExposureUrl(exU)) { el.querySelector('[data-k=test]').textContent = 'Exposure API URL must be https (or localhost).'; return; }
      el.querySelector('[data-f=exposureApiUrl]').value = exU;
      cfg.exposureApiUrl = exU; cfg.chips = el.querySelector('[data-f=chips]').value;
      cfg.login = {enabled: el.querySelector('[data-l=enabled]').checked, user: el.querySelector('[data-l=user]').value.trim().slice(0, 120), pass: el.querySelector('[data-l=pass]').value.slice(0, 200)};
      Array.prototype.forEach.call(el.querySelectorAll('input[data-g]'), function (i) { cfg[i.getAttribute('data-g')][i.getAttribute('data-f')] = i.value.trim(); });
      save(); buildDash(); render(true); el.querySelector('[data-k=test]').textContent = 'Saved.';
    };
    el.querySelector('[data-a=test]').onclick = function () {
      var p = readPage();
      var sb = readSideBetsAcrossDocs();
      el.querySelector('[data-k=test]').textContent =
        'dragonCard: ' + fmtCard(p.dragonCard) + ' | tigerCard: ' + fmtCard(p.tigerCard) + '\n' +
        'sideBets active: ' + sb.availableCount + '/' + sb.totalCount +
        (sb.diagnostics.length ? '\nside diagnostics: ' + sb.diagnostics.slice(0, 6).join(' ; ') : '') + '\n' +
        JSON.stringify(p, null, 1);
    };
  }

  function buildDash() {
    var el = ui.p.dash, o = dashOrigin(), fUrl = dashFrameUrl();
    if (!o || !fUrl) { el.innerHTML = '<div class="card">Set the Dashboard URL in Setup first.</div>'; ui.frame = null; return; }
    el.innerHTML = '<div class="card">In the dashboard, Live / Import tab: lock origin <b>' + esc(location.origin) + '</b>. Keep Dry-Run ON.</div>' +
      '<div class="row"><button class="b" data-a="open">Open in new tab</button><button class="b" data-a="reload">Reload</button></div><iframe title="HBB dashboard" referrerpolicy="no-referrer"></iframe>';
    ui.frame = el.querySelector('iframe'); ui.frame.src = fUrl;
    el.querySelector('[data-a=open]').onclick = function () { rt.win = window.open(fUrl, 'hbb_dash'); log(rt.win ? 'Dashboard tab opened' : 'Popup blocked'); render(); };
    el.querySelector('[data-a=reload]').onclick = function () { ui.frame.src = fUrl; };
  }

  function render(full) {
    if (!ui.root) return;
    var $ = function (k) { return ui.root.querySelector('[data-k=' + k + ']'); };
    ui.dot.style.background = rt.killed ? '#ef4444' : rt.running ? (rt.dryRun ? '#38bdf8' : '#ef4444') : '#64748b';
    $('mode').textContent = rt.dryRun ? '- DRY-RUN' : '- LIVE';
    $('mode').style.color = rt.dryRun ? '#34d399' : '#ef4444';
    var role = getTabRole();
    var l = rt.last, p = l && l.p;
    var cards = l && l.cards;
    var cardsText = cards && (cards.dragon || cards.tiger)
      ? 'Dragon ' + fmtCard(cards.dragon) + ' vs Tiger ' + fmtCard(cards.tiger)
      : 'Cards: not visible';
    var sideInfo = rt.lastSide
      ? 'Side bets: ' + rt.lastSide.availableCount + '/' + rt.lastSide.totalCount + ' active'
      : 'Side bets: awaiting read (0/35)';
    var shownTimer = l && l.effectiveTimer != null ? l.effectiveTimer + (p && p.timer != null ? 's' : 's (sim)') : (p && p.timer != null ? p.timer + 's' : 'Auto (Dry-Run)');
    var shownD = p && p.dragon != null ? p.dragon : (l && l.simTot ? l.simTot.Dragon + ' (sim)' : 'Odds only');
    var shownT = p && p.tiger != null ? p.tiger : (l && l.simTot ? l.simTot.Tiger + ' (sim)' : 'Odds only');
    $('status').innerHTML = '<b>' + esc(rt.status) + '</b><br>Timer ' + esc(shownTimer) + ' | Balance ' + (p && p.balance != null ? p.balance : '?') +
      '<br>D ' + esc(shownD) + ' | T ' + esc(shownT) + ' | Tie ' + (p ? p.tie : '?') +
      '<br>' + esc(cardsText) + ' | ' + esc(sideInfo) +
      '<br>Round ' + esc(rt.round.id) + ': bets ' + rt.round.bets + ', spent ' + rt.round.spent + ' | Day loss ' + (l ? l.loss : 0) + ' / ' + cfg.settings.maxDailyLoss;
    var live = $('live'); live.className = 'card' + (rt.dryRun ? '' : ' warn');
    live.innerHTML = role === 'admin'
      ? '<span class="ok"><b>ADMIN EXPOSURE SOURCE:</b> Sharing real Dragon/Tiger totals cross-tab to your Game Table (published ' + rt.adminPublishedCount + ' updates). This tab never places bets.</span>'
      : !p || !p.hasPoolTotals
        ? '<span class="ok"><b>Simulation / Dry-Run Only:</b> Customer page shows Odds only (no total stakes). Press <b>Start</b> for safe Dry-Run Simulation, or connect <b>Admin Tab Bridge</b>, <b>HBBEmitter</b>, or <b>Exposure API</b> for real pool totals.</span>'
        : rt.dryRun
          ? '<span class="ok">DRY-RUN: no clicks are made, bets are only reported (source: ' + esc(p.adminBridgeOrigin ? 'Admin Tab (' + p.adminBridgeOrigin + ')' : p.totalsSource) + ').</span>'
          : '<b>LIVE ARMED: real clicks on this page.</b>';
    $('log').textContent = rt.log.join('\n') || 'Log is empty.';
    ui.root.querySelector('[data-a=dry]').textContent = rt.dryRun ? 'Turn Dry-run OFF' : 'Back to Dry-run';
    $('origin').textContent = 'Dashboard origin: ' + (dashOrigin() || 'not set') + ' | Lock THIS in dashboard: ' + location.origin + ' | msgs sent: ' + rt.msgs;
    var ri = ui.root.querySelector('[data-k=roleInfo]');
    if (ri) {
      ri.textContent = role === 'admin'
        ? 'Active Role: ADMIN EXPOSURE PANEL (' + location.origin + ') -> publishing totals (' + rt.adminPublishedCount + ' sent)'
        : 'Active Role: GAME TABLE (' + location.origin + ') -> ' + (p && p.adminBridgeOrigin ? 'receiving real totals from ' + p.adminBridgeOrigin : 'reading local / API / HBBEmitter');
    }
    Array.prototype.forEach.call(ui.root.querySelectorAll('[data-role]'), function (btn) {
      btn.classList.toggle('go', btn.getAttribute('data-role') === role);
    });
    var rep = ui.root.querySelector('[data-k=autoRep]'); if (rep) rep.textContent = autoRepText;
    var mp = ui.root.querySelector('[data-k=missingPicks]');
    if (mp) {
      var isOddsOnlyMode = Boolean((p && p.oddsOnlyDetected && !p.hasPoolTotals) || (lastAutoSetupReport && lastAutoSetupReport.oddsOnlyDetected && !(p && p.hasPoolTotals)) || (rt.seenOddsOnly && !(p && p.hasPoolTotals)));
      if (p && p.oddsOnlyDetected) rt.seenOddsOnly = true;
      if (p && p.hasPoolTotals) rt.seenOddsOnly = false;
      var missMain = [];
      ['timer', 'balance', 'dragon', 'tiger', 'tie'].forEach(function (k) {
        var coveredByApi = Boolean(p && p.hasPoolTotals && (k === 'dragon' || k === 'tiger' || k === 'tie'));
        var unpickableOddsOnly = isOddsOnlyMode && (k === 'dragon' || k === 'tiger' || k === 'tie');
        if (!cfg.sel[k] && !coveredByApi && !unpickableOddsOnly) missMain.push({group: 'sel', key: k, label: k});
      });
      ['dragonBtn', 'tigerBtn', 'tieBtn'].forEach(function (k) {
        if (!cfg.bet[k]) missMain.push({group: 'bet', key: k, label: k});
      });
      if (!cfg.bet.amountInput && !cfg.chips) {
        missMain.push({group: 'bet', key: 'amountInput', label: 'amountInput'});
      }
      var missSide = [];
      if (!isOddsOnlyMode || (p && p.hasPoolTotals)) {
        SIDE_SPECS.forEach(function (sp) {
          if (!cfg.sideSel[sp.key]) missSide.push({group: 'side', key: sp.key, label: sp.label});
        });
      }
      var hasTotalsOk = Boolean(p && p.hasPoolTotals);
      var hasBetCtrlsOk = Boolean(cfg.bet.dragonBtn && cfg.bet.tigerBtn && (cfg.bet.amountInput || cfg.chips));
      var hasDashConnOk = Boolean(dashOrigin() && rt.msgs > 0);
      var liveChecklist =
        '<div class="card" style="margin-bottom:6px;background:#09111f"><b>LIVE Setup Checklist (3 steps):</b><br>' +
        (hasTotalsOk ? '✅' : '❌') + ' 1. Pool Totals (' + (hasTotalsOk ? esc(p.adminBridgeOrigin ? 'Admin Tab: ' + p.adminBridgeOrigin : p.totalsSource) : 'connect Admin Tab, HBBEmitter or Exposure API URL below') + ')<br>' +
        (hasBetCtrlsOk ? '✅' : '❌') + ' 2. Bet Controls (dragonBtn, tigerBtn &amp; chips/amount)<br>' +
        (hasDashConnOk ? '✅' : '⏳') + ' 3. Dashboard Bridge (' + (dashOrigin() || 'set Dashboard URL') + ')</div>';
      var oddsBanner = isOddsOnlyMode && !hasTotalsOk
        ? '<div class="card warn" style="margin-bottom:6px"><b>Customer Page (Odds Only):</b> Total stakes for Dragon/Tiger/Tie are not on this page — do not Pick odds. Open your <b>Admin Exposure Panel</b> tab (set Role = Admin above), click <b>Use Dashboard Exposure API</b> below, or connect <b>HBBEmitter</b>.</div>'
        : '';
      if (!missMain.length && !missSide.length) {
        mp.innerHTML = liveChecklist + oddsBanner + '<span class="ok">' +
          (isOddsOnlyMode && !hasTotalsOk
            ? 'All Pickable bet controls &amp; selectors detected. (40 optional side-bet total selectors stay collapsed below.)'
            : 'All Pickable selectors detected.') +
          '</span>';
      } else {
        var mh = liveChecklist + oddsBanner + '<b>Missing selectors (Pick fallback)</b><div class="row" style="flex-wrap:wrap">';
        missMain.concat(missSide.slice(0, 12)).forEach(function (item) {
          mh += '<button class="b" style="flex:0 1 auto;min-height:34px;font-size:12px" data-mpick="' + esc(item.group + ':' + item.key) + '">Pick ' + esc(item.label) + '</button>';
        });
        if (missSide.length > 12) {
          mh += '<span class="mono" style="align-self:center">+' + (missSide.length - 12) + ' more side bets in list below</span>';
        }
        mh += '</div>';
        mp.innerHTML = mh;
        Array.prototype.forEach.call(mp.querySelectorAll('[data-mpick]'), function (btn) {
          btn.onclick = function () {
            var rawPick = btn.getAttribute('data-mpick'), idx = rawPick.indexOf(':');
            rt.pick = {group: rawPick.slice(0, idx), key: rawPick.slice(idx + 1)};
            ui.sheet.style.display = 'none';
            log('Pick mode: tap the element for ' + rt.pick.key);
          };
        });
      }
    }
    $('settings').textContent = 'Active bot settings (from dashboard):\n' + JSON.stringify(cfg.settings);
    var np = ui.root.querySelector('[data-k=netProbe]');
    if (np) {
      if (rt.netProbes.length) {
        np.textContent = 'Network Probe (Fetch/XHR/WS/Iframe):\n' + rt.netProbes.join('\n');
      } else {
        var resUrls = observeResourceEndpoints();
        np.textContent = resUrls.length
          ? 'Network Probe (Fetch/XHR/WS/Iframe): no game JSON payloads captured yet.\nActive endpoints: ' + resUrls.join(', ')
          : 'Network Probe (Fetch/XHR/WS/Iframe): listening for game API/WS payloads...';
      }
    }
    if (full) {
      Array.prototype.forEach.call(ui.root.querySelectorAll('[data-t]'), function (b) { b.classList.toggle('on', b.getAttribute('data-t') === ui.tab); });
      Object.keys(ui.p).forEach(function (k) { ui.p[k].style.display = k === ui.tab ? '' : 'none'; });
      if (ui.tab === 'set') Array.prototype.forEach.call(ui.p.set.querySelectorAll('input[data-g]'), function (i) { i.value = (cfg[i.getAttribute('data-g')] || {})[i.getAttribute('data-f')] || ''; });
    }
  }

  // ---------- auto setup + auto login runtime ----------
  var autoRepText = 'Not run yet.';
  var lastAutoSetupReport = null;
  var lastAutoRunAt = 0;
  var lastAutoSetupSig = '';
  var autoSetupRetries = 0;

  function hasCoreSetupComplete() {
    return Boolean(
      cfg.sel.timer && cfg.sel.balance && cfg.sel.dragon && cfg.sel.tiger && cfg.sel.tie &&
      cfg.bet.dragonBtn && cfg.bet.tigerBtn && cfg.bet.tieBtn
    );
  }

  function hasBrokenSelector() {
    var i, k;
    for (i = 0; i < SEL_KEYS.length; i++) {
      k = SEL_KEYS[i];
      if (cfg.sel[k] && !q(cfg.sel[k])) return true;
    }
    for (i = 0; i < BET_KEYS.length; i++) {
      k = BET_KEYS[i];
      if (cfg.bet[k] && !q(cfg.bet[k])) return true;
    }
    for (i = 0; i < SIDE_SPECS.length; i++) {
      k = SIDE_SPECS[i].key;
      if (cfg.sideSel[k] && !q(cfg.sideSel[k])) return true;
    }
    return false;
  }

  function buildLiveAutoSetupSummary(p, sb) {
    var missingAll = [];
    ['timer', 'balance', 'dragon', 'tiger', 'tie'].forEach(function (k) {
      var coveredByApi = p && p.hasPoolTotals && (k === 'dragon' || k === 'tiger' || k === 'tie');
      if (!cfg.sel[k] && !coveredByApi) missingAll.push(k);
    });
    ['dragonBtn', 'tigerBtn', 'tieBtn'].forEach(function (k) {
      if (!cfg.bet[k]) missingAll.push(k);
    });
    if (!cfg.bet.amountInput && !cfg.chips) missingAll.push('amountInput');
    var sideMissingKeys = [];
    SIDE_SPECS.forEach(function (sp) {
      if (!sb.availability[sp.key] || !sb.availability[sp.key].available) sideMissingKeys.push(sp.key);
    });
    var foundItems = []
      .concat(Object.keys(cfg.sel).filter(function (k) { return Boolean(cfg.sel[k]); }))
      .concat(p && p.hasPoolTotals && !cfg.sel.dragon ? ['dragon', 'tiger'] : [])
      .concat(Object.keys(cfg.bet).filter(function (k) { return Boolean(cfg.bet[k]); }))
      .concat(cfg.chips ? ['chips'] : [])
      .concat(SIDE_SPECS.filter(function (sp) { return Boolean(sb.availability[sp.key] && sb.availability[sp.key].available); }).map(function (sp) { return sp.key; }));
    return {
      timestamp: Date.now(),
      found: foundItems,
      missing: missingAll,
      readOk: p.ok,
      readError: p.err,
      sideDetectedCount: sb.availableCount,
      sideTotalCount: sb.totalCount,
      sideMissing: sideMissingKeys,
      totalsSource: p.totalsSource || 'none',
      oddsOnlyDetected: Boolean(p.oddsOnlyDetected || !p.hasPoolTotals),
      detectedOdds: p.detectedOdds || undefined,
      mainFound: {
        timer: Boolean(cfg.sel.timer || p.timer != null),
        balance: Boolean(cfg.sel.balance),
        dragon: Boolean(cfg.sel.dragon || (p.hasPoolTotals && p.dragon != null)),
        tiger: Boolean(cfg.sel.tiger || (p.hasPoolTotals && p.tiger != null)),
        tie: Boolean(cfg.sel.tie),
        dragonBtn: Boolean(cfg.bet.dragonBtn),
        tigerBtn: Boolean(cfg.bet.tigerBtn),
        tieBtn: Boolean(cfg.bet.tieBtn),
        amountInput: Boolean(cfg.bet.amountInput),
        chips: Boolean(cfg.chips),
        confirmBtn: Boolean(cfg.bet.confirmBtn)
      }
    };
  }

  function runAutoSetup(isManual) {
    lastAutoRunAt = Date.now();
    var docs = getAccessibleDocs();
    var merged = {sel: {}, bet: {}, sideSel: {}, chips: '', found: [], sideFound: [], sideMissing: [], sideExtendedFound: [], sideExtendedMissing: [], missing: [], oddsOnlyDetected: false, detectedOdds: {Dragon: null, Tiger: null, Tie: null}};
    for (var di = 0; di < docs.length; di++) {
      var dr = autoDetect(docs[di]);
      Object.keys(dr.sel).forEach(function (k) { if (!merged.sel[k]) { merged.sel[k] = dr.sel[k]; } });
      Object.keys(dr.bet).forEach(function (k) { if (!merged.bet[k]) { merged.bet[k] = dr.bet[k]; } });
      Object.keys(dr.sideSel || {}).forEach(function (k) { if (!merged.sideSel[k]) merged.sideSel[k] = dr.sideSel[k]; });
      if (!merged.chips && dr.chips) merged.chips = dr.chips;
      dr.found.forEach(function (f) {
        if (!merged.found.some(function (x) { return x.key === f.key; })) merged.found.push(f);
      });
      if (dr.oddsOnlyDetected) merged.oddsOnlyDetected = true;
      if (dr.detectedOdds) {
        if (merged.detectedOdds.Dragon == null && dr.detectedOdds.Dragon != null) merged.detectedOdds.Dragon = dr.detectedOdds.Dragon;
        if (merged.detectedOdds.Tiger == null && dr.detectedOdds.Tiger != null) merged.detectedOdds.Tiger = dr.detectedOdds.Tiger;
        if (merged.detectedOdds.Tie == null && dr.detectedOdds.Tie != null) merged.detectedOdds.Tie = dr.detectedOdds.Tie;
      }
      if (!merged.sideFound.length && dr.sideFound.length) merged.sideFound = dr.sideFound;
      if (!merged.sideExtendedFound.length && dr.sideExtendedFound.length) merged.sideExtendedFound = dr.sideExtendedFound;
    }
    var r = merged, i;
    Object.keys(r.sel).forEach(function (k) { cfg.sel[k] = r.sel[k]; });
    Object.keys(r.bet).forEach(function (k) { cfg.bet[k] = r.bet[k]; });
    Object.keys(r.sideSel || {}).forEach(function (k) { cfg.sideSel[k] = r.sideSel[k]; });
    // Clear stale selectors that disappeared from DOM so re-detect stays honest
    SEL_KEYS.forEach(function (k) {
      if (!r.sel[k] && cfg.sel[k] && !q(cfg.sel[k])) delete cfg.sel[k];
    });
    BET_KEYS.forEach(function (k) {
      if (!r.bet[k] && cfg.bet[k] && !q(cfg.bet[k])) delete cfg.bet[k];
    });
    if (r.chips) {
      cfg.chips = r.chips;
    } else if (cfg.chips) {
      try {
        var parsedChips = JSON.parse(cfg.chips);
        var anyChipInDom = Object.keys(parsedChips || {}).some(function (ck) { return parsedChips[ck] && q(parsedChips[ck]); });
        if (!anyChipInDom) cfg.chips = '';
      } catch (err) { cfg.chips = ''; }
    }
    SIDE_SPECS.forEach(function (sp) {
      if (cfg.sideSel[sp.key] && !q(cfg.sideSel[sp.key])) delete cfg.sideSel[sp.key];
    });
    save();
    var p = readPage(), lines = [];
    var sb = readSideBetsAcrossDocs();
    rt.lastSide = sb;
    if (p.oddsOnlyDetected || r.oddsOnlyDetected) rt.seenOddsOnly = true;
    if (p.hasPoolTotals) rt.seenOddsOnly = false;
    for (i = 0; i < r.found.length; i++) lines.push('OK  ' + r.found[i].key + ' -> "' + r.found[i].preview + '" (' + r.found[i].why + ')');
    var missingAll = [];
    ['timer', 'balance', 'dragon', 'tiger', 'tie'].forEach(function (k) {
      if (!cfg.sel[k] && !(p.hasPoolTotals && (k === 'dragon' || k === 'tiger' || k === 'tie'))) missingAll.push(k);
    });
    ['dragonBtn', 'tigerBtn', 'tieBtn'].forEach(function (k) {
      if (!cfg.bet[k]) missingAll.push(k);
    });
    if (!cfg.bet.amountInput && !cfg.chips) missingAll.push('amountInput');
    var isOddsOnlyReport = Boolean((p.oddsOnlyDetected || r.oddsOnlyDetected || rt.seenOddsOnly) && !p.hasPoolTotals);
    if (isOddsOnlyReport) {
      lines.push('NOTE: Customer page shows ODDS only (no Dragon/Tiger/Tie total stakes to Pick). Use Admin Tab Bridge, HBBEmitter, or Exposure API URL; Dry-Run Simulation can Start immediately.');
      if (!cfg.exposureApiUrl && dashOrigin()) {
        cfg.exposureApiUrl = dashOrigin() + '/api/exposure/live';
        save();
        log('Auto-bound Exposure API to Dashboard Relay: ' + cfg.exposureApiUrl);
      }
    }
    missingAll.forEach(function (k) { lines.push('MISSING ' + k + ((isOddsOnlyReport && (k === 'dragon' || k === 'tiger' || k === 'tie')) ? ' -> needs HBBEmitter / Exposure API (not Pickable on customer page)' : ' -> use Pick')); });
    lines.push('Side bets detected: ' + sb.availableCount + '/' + sb.totalCount);
    lines.push(p.ok ? 'READ OK: timer ' + p.timer + 's, balance ' + p.balance + ', D ' + p.dragon + ', T ' + p.tiger + ', Tie ' + p.tie : 'Dry-Run Ready (missing DOM: ' + p.err.join(',') + ')');
    if (r.found.some(function (f) { return f.group === 'bet'; })) lines.push('NOTE: bet buttons were found but never test-clicked. Stay in Dry-Run and test LIVE with the smallest bet first.');
    autoRepText = lines.join('\n');

    var sideMissingKeys = [];
    SIDE_SPECS.forEach(function (sp) {
      if (!sb.availability[sp.key] || !sb.availability[sp.key].available) sideMissingKeys.push(sp.key);
    });
    var foundItems = r.found.map(function (f) { return f.key; })
      .concat(p.hasPoolTotals && !cfg.sel.dragon ? ['dragon', 'tiger'] : [])
      .concat((r.sideFound || []).map(function (f) { return f.key; }))
      .concat((r.sideExtendedFound || []).map(function (f) { return f.key; }));
    lastAutoSetupReport = {
      type: 'autosetup-report',
      timestamp: Date.now(),
      found: foundItems,
      missing: missingAll,
      readOk: p.ok,
      'read-ok': p.ok,
      readError: p.err,
      sideDetectedCount: sb.availableCount,
      sideTotalCount: sb.totalCount,
      sideMissing: sideMissingKeys,
      totalsSource: p.totalsSource || 'none',
      oddsOnlyDetected: Boolean(p.oddsOnlyDetected || r.oddsOnlyDetected || !p.hasPoolTotals),
      detectedOdds: p.detectedOdds || r.detectedOdds || undefined,
      mainFound: {
        timer: Boolean(cfg.sel.timer || p.timer != null),
        balance: Boolean(cfg.sel.balance),
        dragon: Boolean(cfg.sel.dragon || (p.hasPoolTotals && p.dragon != null)),
        tiger: Boolean(cfg.sel.tiger || (p.hasPoolTotals && p.tiger != null)),
        tie: Boolean(cfg.sel.tie),
        dragonBtn: Boolean(cfg.bet.dragonBtn),
        tigerBtn: Boolean(cfg.bet.tigerBtn),
        tieBtn: Boolean(cfg.bet.tieBtn),
        amountInput: Boolean(cfg.bet.amountInput),
        chips: Boolean(cfg.chips),
        confirmBtn: Boolean(cfg.bet.confirmBtn)
      }
    };
    rt.reportSentToDash = send(lastAutoSetupReport);
    var sig = foundItems.join(',') + '|' + missingAll.join(',') + '|' + sb.availableCount;
    if (isManual || sig !== lastAutoSetupSig) {
      lastAutoSetupSig = sig;
      log('Auto setup: ' + foundItems.length + ' found (' + sb.availableCount + '/' + sb.totalCount + ' side), ' + missingAll.length + ' missing');
    }
    if (ui.root) { render(true); }
    return r;
  }
  function tryLogin() {
    if (!cfg.login.enabled || !cfg.login.user || !cfg.login.pass) return;
    var f = findLoginForm(document);
    if (!f || !f.user) return;
    var n = 0;
    try { n = Number(sessionStorage.getItem('hbb_login_tries') || 0); } catch (e) {}
    if (n >= 2) { log('Auto-login skipped: already tried twice this session'); return; }
    try { sessionStorage.setItem('hbb_login_tries', String(n + 1)); } catch (e) {}
    setInput(f.user, cfg.login.user); setInput(f.pass, cfg.login.pass);
    setTimeout(function () {
      if (f.btn) f.btn.click();
      else if (f.pass.form && f.pass.form.requestSubmit) f.pass.form.requestSubmit();
    }, 400);
    log('Auto-login submitted for ' + cfg.login.user.slice(0, 2) + '***');
  }
  function onDomReady(cb) {
    if (document.body) { cb(); return; }
    var ran = false;
    function fire() {
      if (ran || !document.body) return;
      ran = true;
      cb();
    }
    document.addEventListener('DOMContentLoaded', fire);
    window.addEventListener('load', fire);
    var waitBody = setInterval(function () {
      if (document.body) {
        clearInterval(waitBody);
        fire();
      }
    }, 50);
  }

  onDomReady(function () {
    [1500, 6000].forEach(function (ms) { setTimeout(function () { try { tryLogin(); } catch (e) { log('Auto-login error: ' + (e && e.message)); } }, ms); });

    buildUI(); render(true);
    if (PRESET.autoSetup) {
      try { runAutoSetup(true); } catch (e) { log('Auto setup error: ' + (e && e.message)); }
      [2500, 9000, 22000].forEach(function (ms) {
        setTimeout(function () {
          if (!hasCoreSetupComplete() || hasBrokenSelector()) {
            try { runAutoSetup(false); } catch (e) { log('Auto setup error: ' + (e && e.message)); }
          }
        }, ms);
      });
    }
    var mutationTimer = null;
    var autoDetectTimer = null;
    if (typeof MutationObserver === 'function' && document.body) {
      try {
        var observer = new MutationObserver(function (mutations) {
          var relevant = false;
          for (var i = 0; i < mutations.length; i++) {
            var t = mutations[i].target;
            if (!ui.host || (t !== ui.host && !ui.host.contains(t))) { relevant = true; break; }
          }
          if (!relevant) return;
          if (!mutationTimer) {
            mutationTimer = setTimeout(function () {
              mutationTimer = null;
              tick(false).catch(function () {});
            }, 180);
          }
          if (!autoDetectTimer && (PRESET.autoSetup || Object.keys(cfg.sel).length > 0)) {
            autoDetectTimer = setTimeout(function () {
              autoDetectTimer = null;
              if (Date.now() - lastAutoRunAt < 5000) return;
              var broken = hasBrokenSelector();
              if (broken || (PRESET.autoSetup && !hasCoreSetupComplete() && autoSetupRetries < 3)) {
                autoSetupRetries++;
                try { runAutoSetup(false); } catch (e) { log('Auto re-detect error: ' + (e && e.message)); }
              }
            }, 800);
          }
        });
        observer.observe(document.body, {childList: true, subtree: true, characterData: true, attributes: true});
      } catch (e) {}
    }
    setInterval(function () {
      var normalizedCfgEx = normalizeExposureApiUrl(cfg.exposureApiUrl);
      var pollUrl = isValidExposureUrl(normalizedCfgEx)
        ? normalizedCfgEx
        : (getTabRole() === 'game' && dashOrigin() ? dashOrigin() + '/api/exposure/live' : '');
      if (pollUrl) {
        pollExposureUrl(pollUrl);
      }
      tick(true).catch(function (e) { rt.running = false; log('Error: ' + (e && e.message)); });
    }, 1000);
  });

  var exposureFetchBlocked = false;
  function pollExposureUrl(pollUrl) {
    if (!pollUrl) return;
    if (!exposureFetchBlocked && typeof fetch === 'function') {
      fetch(pollUrl, {method: 'GET', cache: 'no-store'})
        .then(function (r) { return r && r.ok ? r.json() : null; })
        .then(function (j) { if (j) recordNetworkPayload(j, 'API', pollUrl); })
        .catch(function () {
          exposureFetchBlocked = true;
          pollExposureWithGm(pollUrl);
        });
      return;
    }
    pollExposureWithGm(pollUrl);
  }
  function pollExposureWithGm(pollUrl) {
    if (typeof GM_xmlhttpRequest !== 'function') return;
    try {
      GM_xmlhttpRequest({
        method: 'GET',
        url: pollUrl,
        headers: {'Cache-Control': 'no-cache'},
        onload: function (res) {
          try {
            if (res && res.status >= 200 && res.status < 300 && res.responseText) {
              recordNetworkPayload(res.responseText, 'API', pollUrl);
            }
          } catch (e) {}
        }
      });
    } catch (e) {}
  }
})();
