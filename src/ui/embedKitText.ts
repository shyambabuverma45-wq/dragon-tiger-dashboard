export const EMITTER_SCRIPT = `(function (global) {
  'use strict';
  function start(opts) {
    var target = opts.dashboardWindow, origin = opts.dashboardOrigin, every = opts.intervalMs || 1000;
    if (!target || !origin || origin === '*') throw new Error('dashboardWindow and an exact dashboardOrigin are required.');
    function send(msg) { msg.source = 'HBB'; target.postMessage(msg, origin); }
    function pushState() {
      var s = opts.getState();
      send({type:'state', timestamp:Date.now(), roundId:s.roundId, timer:Number(s.timer)||0, balance:Number(s.balance)||0,
        dragonTotal:Number(s.dragonTotal)||0, tigerTotal:Number(s.tigerTotal)||0, tieTotal:Number(s.tieTotal)||0,
        dragonCard:s.dragonCard||null, tigerCard:s.tigerCard||null,
        totalsSource:s.totalsSource||'emitter', oddsOnlyDetected:false,
        running:s.running!==false, dryRun:s.dryRun!==false, statusText:String(s.statusText||'HBBEmitter Connected').slice(0,90)});
    }
    function onMessage(ev) {
      if (ev.origin !== origin || ev.source !== target) return;
      var d = ev.data;
      if (!d || d.source !== 'HBB-DASH') return;
      if (d.type === 'ping') { send({type:'pong', timestamp:Date.now(), pingTs:d.ts||Date.now(), roundId:(opts.getState()||{}).roundId||'-'}); }
      else if (d.type === 'settings') { opts.onSettings && opts.onSettings(d.payload); }
      else if (d.type==='start'||d.type==='stop'||d.type==='kill') { opts.onCommand && opts.onCommand(d.type); }
    }
    global.addEventListener('message', onMessage);
    pushState();
    var timer = setInterval(pushState, every);
    return {
      pushNow: pushState,
      reportBet: function (b) {
        send({type:'bet', side:b.side, amount:b.amount, roundId:b.roundId, time:new Date().toTimeString().slice(0,8),
          reason:b.reason||'house hedge', verification:b.verification||(opts.getState().dryRun===false?'live':'dry-run')});
      },
      stop: function () { clearInterval(timer); global.removeEventListener('message', onMessage); }
    };
  }
  global.HBBEmitter = { start: start };
})(window);`;

export const INTEGRATION_SNIPPET = `// Backend / Exposure API se milne wale kul stake (dragonTotal, tigerTotal) bhejein:
const hbb = HBBEmitter.start({
  dashboardWindow: window.open('https://YOUR-DASHBOARD-HOST/?tab=live') || document.getElementById('dash').contentWindow,
  dashboardOrigin: 'https://YOUR-DASHBOARD-HOST',
  getState: () => ({
    roundId,
    timer,
    balance,
    dragonTotal, // sabhi players ka kul Dragon stake (Exposure API / backend se)
    tigerTotal,  // sabhi players ka kul Tiger stake (Exposure API / backend se)
    tieTotal,
    totalsSource: 'emitter',
    running: true,
    dryRun: true, // pehle 10 rounds Dry-Run test karein
    statusText: 'Exposure API Connected'
  }),
  onCommand: (type) => { /* 'start' | 'stop' | 'kill' */ },
  onSettings: (payload) => { /* optional */ }
});
// Jab aapka backend server-side hedge bet lagaye:
hbb.reportBet({ side: 'Dragon', amount: 275, roundId, reason: 'hedge' });`;
