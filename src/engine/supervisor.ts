/**
 * Auto-Supervisor (pure logic, no DOM).
 *
 * Runs on a 1-second tick and keeps the bot healthy on its own:
 *  - LIVE connection stale  -> pings the bridge to wake it up (auto-reconnect)
 *  - stale for too long     -> sends 'stop' so the site userscript stops betting on old totals
 *  - data fresh again       -> sends 'start' again, but ONLY if the supervisor stopped it
 *  - critical anomaly       -> sends 'stop' (LIVE) / turns bot OFF (SIMULATION); never auto-resumes
 *
 * It never raises any user limit and never resumes something the user stopped.
 */
import type {SimulationSnapshot} from '../types.ts';
import {AnomalyDetector, type Anomaly} from './anomaly.ts';

export interface SupervisorEngine {
  getSnapshot(): SimulationSnapshot;
  pingLiveBridge(): {sent: boolean; ts: number};
  sendLiveCommand(type: 'start' | 'stop' | 'kill'): boolean;
  setBotEnabled(enabled: boolean): void;
}

export interface SupervisorConfig {
  enabled: boolean;
  autoReconnect: boolean;
  pingEverySec: number;
  pauseOnStale: boolean;
  staleStopAfterSec: number;
  autoResume: boolean;
  freshChecksToResume: number;
  pauseOnCriticalAnomaly: boolean;
}

export const DEFAULT_SUPERVISOR_CONFIG: SupervisorConfig = {
  enabled: true,
  autoReconnect: true,
  pingEverySec: 3,
  pauseOnStale: true,
  staleStopAfterSec: 10,
  autoResume: true,
  freshChecksToResume: 3,
  pauseOnCriticalAnomaly: true,
};

export type SupervisorState = 'off' | 'watching' | 'reconnecting' | 'paused-stale' | 'paused-anomaly';

export interface SupervisorEvent {
  at: number;
  text: string;
  level: 'info' | 'warn' | 'action';
}

export interface SupervisorStatus {
  state: SupervisorState;
  headline: string;
  anomalies: Anomaly[];
  events: SupervisorEvent[];
  samples: number;
  pings: number;
}

export class AutoSupervisor {
  config: SupervisorConfig;
  readonly detector = new AnomalyDetector();
  private engine: SupervisorEngine;
  private events: SupervisorEvent[] = [];
  private staleSince: number | null = null;
  private lastPingAt = 0;
  private pings = 0;
  private freshStreak = 0;
  private pausedByStale = false;
  private pausedByAnomaly = false;
  /** True once we have seen the bot actually stopped after our pause. */
  private sawStoppedAfterPause = false;
  private lastStopAt = 0;
  /** True after the USER sent stop / kill (Live panel, Bot OFF, KILL) until the user starts again. */
  private userStopped = false;
  private anomalies: Anomaly[] = [];
  private reportedCritical = new Set<string>();
  private state: SupervisorState = 'watching';

  constructor(engine: SupervisorEngine, config: Partial<SupervisorConfig> = {}) {
    this.engine = engine;
    this.config = {...DEFAULT_SUPERVISOR_CONFIG, ...config};
  }

  setConfig(partial: Partial<SupervisorConfig>): void {
    this.config = {...this.config, ...partial};
    this.log('info', 'Supervisor settings badli gayi.');
  }

  /**
   * Call when the USER (not the supervisor) sends a live command. A user stop/kill
   * cancels any stale pause and blocks auto-resume until the user starts again.
   */
  noteUserCommand(type: 'start' | 'stop' | 'kill'): void {
    if (type === 'start') {
      this.userStopped = false;
      return;
    }
    this.userStopped = true;
    if (this.pausedByStale) {
      this.pausedByStale = false;
      this.log('info', 'Aapne bot roka — Supervisor ise khud dobara Start nahi karega.');
    }
  }

  /** Call when a new snapshot arrives (cheap). */
  observe(snap: SimulationSnapshot): void {
    if (this.detector.observe(snap)) {
      this.anomalies = this.detector.analyze();
    }
  }

  /** Call once per second. `now` in ms. */
  tick(now: number): SupervisorStatus {
    const snap = this.engine.getSnapshot();
    this.observe(snap);

    if (!this.config.enabled) {
      this.state = 'off';
      return this.status('Supervisor OFF hai.');
    }

    // --- anomalies -----------------------------------------------------------
    const critical = this.anomalies.filter((a) => a.severity === 'critical');
    // Re-arm checks that have cleared, so a NEW occurrence (e.g. another 13-streak) pauses again.
    for (const id of this.reportedCritical) {
      if (!critical.some((a) => a.id === id)) this.reportedCritical.delete(id);
    }
    for (const a of critical) {
      if (this.reportedCritical.has(a.id)) continue;
      this.reportedCritical.add(a.id);
      this.log('warn', `Critical: ${a.title}`);
      if (this.config.pauseOnCriticalAnomaly && !this.pausedByAnomaly) {
        if (snap.mode === 'LIVE') {
          if (snap.live.running && this.engine.sendLiveCommand('stop')) {
            this.pausedByAnomaly = true;
            this.sawStoppedAfterPause = false;
            this.lastStopAt = now;
            this.log('action', 'LIVE bot roka gaya (stop bheja). Jaanch ke baad khud Start karein.');
          }
        } else if (snap.botEnabled) {
          this.engine.setBotEnabled(false);
          this.pausedByAnomaly = true;
          this.sawStoppedAfterPause = false;
          this.log('action', 'Bot OFF kiya gaya. Jaanch ke baad khud ON karein.');
        }
      }
    }
    if (this.pausedByAnomaly) {
      // Clears once the user turns it back on themselves.
      const running = snap.mode === 'LIVE' ? snap.live.running : snap.botEnabled;
      if (!running) this.sawStoppedAfterPause = true;
      if (running && !this.sawStoppedAfterPause && snap.mode === 'LIVE' && now - this.lastStopAt >= 5000) {
        // Our stop has not landed yet — send it again.
        this.lastStopAt = now;
        this.engine.sendLiveCommand('stop');
      }
      if (running && this.sawStoppedAfterPause) {
        this.pausedByAnomaly = false;
        this.log('info', 'Aapne bot dobara chalu kiya — anomaly pause hata.');
      } else {
        this.state = 'paused-anomaly';
        return this.status(`Anomaly ki wajah se ruka hua: ${critical[0]?.title ?? 'jaanch karein'}`);
      }
    }

    // --- LIVE connection health ---------------------------------------------
    if (snap.mode !== 'LIVE') {
      this.resetLiveTracking();
      this.state = 'watching';
      return this.status('Simulation: results aur anomalies par nazar.');
    }

    const healthy = snap.live.connected && !snap.live.stale;
    if (!healthy) {
      this.freshStreak = 0;
      const awaitingFirstConnection =
        snap.live.lastMessageAt === null && !snap.live.stale && !snap.live.running;
      if (awaitingFirstConnection) {
        this.staleSince = null;
        if (this.config.autoReconnect && now - this.lastPingAt >= this.config.pingEverySec * 1000) {
          this.lastPingAt = now;
          const r = this.engine.pingLiveBridge();
          this.pings += 1;
          if (!r.sent && this.pings === 5) {
            this.log(
              'info',
              'Game tab abhi connect nahi hua — Live / Import tab me "गेम साइट खोलें (लिंक टैब)" dabakar site kholein.'
            );
          }
        }
        this.state = 'reconnecting';
        return this.status(
          'Game tab ke connect hone ka intezaar — Live / Import tab se Linked Tab kholein.'
        );
      }

      if (this.staleSince === null) {
        this.staleSince = now;
        this.log('warn', 'Live data aana band / purana ho gaya.');
      }
      if (this.config.autoReconnect && now - this.lastPingAt >= this.config.pingEverySec * 1000) {
        this.lastPingAt = now;
        const r = this.engine.pingLiveBridge();
        this.pings += 1;
        if (!r.sent && this.pings % 10 === 1) {
          this.log('warn', 'Ping nahi gaya — site tab band hai ya bridge setup nahi. Live / Import tab dekhein.');
        }
      }
      const staleFor = (now - this.staleSince) / 1000;
      if (
        this.config.pauseOnStale &&
        !this.pausedByStale &&
        snap.live.running &&
        staleFor >= this.config.staleStopAfterSec
      ) {
        if (this.engine.sendLiveCommand('stop')) {
          this.pausedByStale = true;
          this.sawStoppedAfterPause = false;
          this.log('action', `${Math.round(staleFor)}s se data nahi — purane totals par bet rokne ke liye stop bheja.`);
        }
      }
      this.state = this.pausedByStale ? 'paused-stale' : 'reconnecting';
      return this.status(
        this.pausedByStale
          ? 'Data nahi aa raha — bot roka hua, reconnect ki koshish jaari.'
          : `Reconnect ki koshish (${Math.round(staleFor)}s)...`,
      );
    }

    // healthy
    if (this.staleSince !== null) {
      this.log('info', `Live data wapas aa gaya (${Math.round((now - this.staleSince) / 1000)}s baad).`);
      this.staleSince = null;
    }
    if (this.pausedByStale) {
      this.freshStreak += 1;
      if (snap.live.running) {
        // Data is fresh and the bot is running (user restarted it, or our stop
        // never reached the site) — betting on fresh totals is fine.
        this.pausedByStale = false;
      } else if (
        this.userStopped ||
        !snap.botEnabled ||
        snap.killEngaged ||
        snap.dailyLossLimitHit ||
        snap.lowBalanceHalted
      ) {
        // User turned the bot OFF / pressed KILL (or a safety limit hit) while we were paused: never restart.
        this.pausedByStale = false;
        this.log('info', 'Bot aapne (ya safety limit ne) band kiya hai — Supervisor dobara Start nahi karega.');
      } else if (
        this.config.autoResume &&
        !snap.live.running &&
        this.freshStreak >= this.config.freshChecksToResume
      ) {
        if (this.engine.sendLiveCommand('start')) {
          this.pausedByStale = false;
          this.log('action', 'Data theek hai — bot khud dobara Start kiya.');
        }
      } else if (!this.config.autoResume) {
        this.state = 'paused-stale';
        return this.status('Data wapas aa gaya. Auto-resume OFF hai — khud Start karein.');
      }
    }
    this.state = 'watching';
    return this.status('Sab theek — live data taaza hai.');
  }

  private resetLiveTracking(): void {
    this.staleSince = null;
    this.freshStreak = 0;
    this.pausedByStale = false;
  }

  resetAnomalies(): void {
    this.detector.reset();
    this.anomalies = [];
    this.reportedCritical.clear();
    this.pausedByAnomaly = false;
    this.log('info', 'Anomaly data reset kiya gaya.');
  }

  private log(level: SupervisorEvent['level'], text: string): void {
    this.events.unshift({at: Date.now(), level, text});
    if (this.events.length > 40) this.events.length = 40;
  }

  private status(headline: string): SupervisorStatus {
    return {
      state: this.state,
      headline,
      anomalies: [...this.anomalies],
      events: [...this.events],
      samples: this.detector.size,
      pings: this.pings,
    };
  }
}
