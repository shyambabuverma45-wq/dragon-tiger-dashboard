import * as THREE from 'three';
import * as xb from 'xrblocks';

import type {DragonTigerEngine} from '../engine/DragonTigerEngine.ts';
import type {PlayingCard, SimulationSnapshot} from '../types.ts';
import {renderExposureChart} from '../utils/chartRenderer.ts';

const AUDIT_POOL_SIZE = 12;

function formatCurrency(val: number, signed = false): string {
  const abs = Math.abs(Math.round(val * 100) / 100);
  const formatted = `$${abs.toLocaleString('en-US', {
    maximumFractionDigits: 2,
  })}`;
  if (val < 0) return `-${formatted}`;
  if (signed && val > 0) return `+${formatted}`;
  return formatted;
}

function drawPlayingCardCanvas(
  canvas: HTMLCanvasElement,
  card: PlayingCard | null,
  sideLabel: 'DRAGON' | 'TIGER',
  accentHex: string,
  isWinner: boolean
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  ctx.fillStyle = card ? '#f8fafc' : '#111827';
  ctx.beginPath();
  ctx.roundRect(4, 4, w - 8, h - 8, 22);
  ctx.fill();

  ctx.lineWidth = isWinner ? 10 : 5;
  ctx.strokeStyle = isWinner ? '#22c55e' : accentHex;
  ctx.stroke();

  if (!card) {
    ctx.strokeStyle = 'rgba(255,255,255,0.16)';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.roundRect(18, 18, w - 36, h - 36, 14);
    ctx.stroke();

    ctx.fillStyle = accentHex;
    ctx.font = '700 28px "Segoe UI", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(sideLabel, w / 2, h / 2 - 14);

    ctx.fillStyle = '#94a3b8';
    ctx.font = '500 18px "Segoe UI", sans-serif';
    ctx.fillText('BETTING OPEN', w / 2, h / 2 + 22);
    return;
  }

  const isRed = card.suit === '♥' || card.suit === '♦';
  const ink = isRed ? '#dc2626' : '#0f172a';

  ctx.fillStyle = ink;
  ctx.font = '700 44px "Segoe UI", sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText(card.label, 24, 22);
  ctx.font = '400 34px "Segoe UI", sans-serif';
  ctx.fillText(card.suit, 24, 70);

  ctx.font = '400 96px "Segoe UI", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(card.suit, w / 2, h / 2 + 6);

  ctx.fillStyle = isWinner ? '#16a34a' : '#475569';
  ctx.font = '700 20px "Segoe UI", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  ctx.fillText(isWinner ? `${sideLabel} WINS` : sideLabel, w / 2, h - 18);
}

export class DragonTigerXRScene extends xb.Script {
  private engine: DragonTigerEngine;
  private onXRStart?: () => void;
  private onXREnd?: () => void;
  private unsubscribe: (() => void) | null = null;
  private latestSnapshot: SimulationSnapshot | null = null;
  private dirty = false;

  // 3D Table & Chips & Cards
  private tableGroup = new THREE.Group();
  private dragonChipStack!: THREE.Mesh;
  private dragonBotChipStack!: THREE.Mesh;
  private tigerChipStack!: THREE.Mesh;
  private tigerBotChipStack!: THREE.Mesh;
  private tieChipStack!: THREE.Mesh;

  private dragonCardMesh!: THREE.Mesh;
  private tigerCardMesh!: THREE.Mesh;
  private dragonCardCanvas!: HTMLCanvasElement;
  private tigerCardCanvas!: HTMLCanvasElement;
  private dragonCardTexture!: THREE.CanvasTexture;
  private tigerCardTexture!: THREE.CanvasTexture;
  private lastRenderedResultId: string | number = -1;
  private lastRenderedPhase = '';

  // Chart Texture
  private chartCanvas!: HTMLCanvasElement;
  private chartTexture!: THREE.CanvasTexture;

  // Spatial UI Cards & Mounted Elements
  private centerCard!: xb.UICard;
  private leftCard!: xb.UICard;
  private rightCard!: xb.UICard;

  private roundHeaderText!: xb.UIText;
  private botStatusText!: xb.UIText;
  private exposureBannerText!: xb.UIText;
  private plannedBetText!: xb.UIText;
  private dragonRowText!: xb.UIText;
  private tigerRowText!: xb.UIText;
  private tieRowText!: xb.UIText;
  private rngNoteText!: xb.UIText;
  private botToggleBtn!: xb.UIButton;
  private simToggleBtn!: xb.UIButton;
  private killBtn!: xb.UIButton;

  private dailyPnLText!: xb.UIText;
  private bankrollText!: xb.UIText;
  private thresholdText!: xb.UIText;
  private thresholdSlider!: xb.UISlider;
  private maxBetText!: xb.UIText;
  private maxBetSlider!: xb.UISlider;

  private auditSummaryText!: xb.UIText;
  private auditRowTexts: xb.UIText[] = [];

  private disposables: Array<{dispose: () => void}> = [];

  constructor(
    engine: DragonTigerEngine,
    hooks?: {onXRStart?: () => void; onXREnd?: () => void}
  ) {
    super();
    this.engine = engine;
    this.onXRStart = hooks?.onXRStart;
    this.onXREnd = hooks?.onXREnd;
  }

  onXRSessionStarted(): void {
    this.onXRStart?.();
  }

  onXRSessionEnded(): void {
    this.onXREnd?.();
  }

  init(): void {
    xb.ui.theme = 'grayGlass';
    this.setupLighting();
    this.build3DTable();
    this.buildSpatialCards();

    this.unsubscribe = this.engine.subscribe((snap) => {
      this.latestSnapshot = snap;
      this.dirty = true;
    });
  }

  private setupLighting(): void {
    this.add(new THREE.HemisphereLight(0xdbeafe, 0x1e293b, 2.4));
    const keyLight = new THREE.DirectionalLight(0xffffff, 2.2);
    keyLight.position.set(1.2, 3.2, 1.8);
    this.add(keyLight);
  }

  private build3DTable(): void {
    this.tableGroup.position.set(0, 0.86, -1.05);
    this.tableGroup.xb = {pointerEvents: 'none'};
    this.add(this.tableGroup);

    const tableGeo = new THREE.CylinderGeometry(0.68, 0.72, 0.04, 48);
    const tableMat = new THREE.MeshStandardMaterial({
      color: 0x0f172a,
      roughness: 0.45,
      metalness: 0.35,
    });
    const tableMesh = new THREE.Mesh(tableGeo, tableMat);
    tableMesh.scale.set(1.3, 1, 0.72);
    tableMesh.xb = {pointerEvents: 'none'};
    this.tableGroup.add(tableMesh);
    this.disposables.push(tableGeo, tableMat);

    const padGeo = new THREE.CylinderGeometry(0.15, 0.16, 0.014, 32);
    const dragonPadMat = new THREE.MeshStandardMaterial({
      color: 0xef4444,
      emissive: 0x7f1d1d,
      emissiveIntensity: 0.6,
      roughness: 0.3,
    });
    const tiePadMat = new THREE.MeshStandardMaterial({
      color: 0x10b981,
      emissive: 0x064e3b,
      emissiveIntensity: 0.55,
      roughness: 0.3,
    });
    const tigerPadMat = new THREE.MeshStandardMaterial({
      color: 0xf59e0b,
      emissive: 0x78350f,
      emissiveIntensity: 0.6,
      roughness: 0.3,
    });
    this.disposables.push(padGeo, dragonPadMat, tiePadMat, tigerPadMat);

    const dragonPad = new THREE.Mesh(padGeo, dragonPadMat);
    dragonPad.position.set(-0.42, 0.025, 0.08);
    const tiePad = new THREE.Mesh(padGeo, tiePadMat);
    tiePad.position.set(0, 0.025, 0.14);
    tiePad.scale.setScalar(0.82);
    const tigerPad = new THREE.Mesh(padGeo, tigerPadMat);
    tigerPad.position.set(0.42, 0.025, 0.08);
    this.tableGroup.add(dragonPad, tiePad, tigerPad);

    const chipGeo = new THREE.CylinderGeometry(0.055, 0.055, 1, 24);
    const dragonChipMat = new THREE.MeshStandardMaterial({
      color: 0xf87171,
      roughness: 0.25,
      metalness: 0.5,
    });
    const tigerChipMat = new THREE.MeshStandardMaterial({
      color: 0xfbbf24,
      roughness: 0.25,
      metalness: 0.5,
    });
    const tieChipMat = new THREE.MeshStandardMaterial({
      color: 0x34d399,
      roughness: 0.25,
      metalness: 0.5,
    });
    const botChipMat = new THREE.MeshStandardMaterial({
      color: 0x38bdf8,
      emissive: 0x0284c7,
      emissiveIntensity: 0.7,
      roughness: 0.2,
      metalness: 0.6,
    });
    this.disposables.push(
      chipGeo,
      dragonChipMat,
      tigerChipMat,
      tieChipMat,
      botChipMat
    );

    this.dragonChipStack = new THREE.Mesh(chipGeo, dragonChipMat);
    this.dragonChipStack.position.set(-0.45, 0.03, 0.08);

    this.dragonBotChipStack = new THREE.Mesh(chipGeo, botChipMat);
    this.dragonBotChipStack.position.set(-0.34, 0.03, 0.08);
    this.dragonBotChipStack.scale.set(0.8, 0.001, 0.8);

    this.tigerChipStack = new THREE.Mesh(chipGeo, tigerChipMat);
    this.tigerChipStack.position.set(0.45, 0.03, 0.08);

    this.tigerBotChipStack = new THREE.Mesh(chipGeo, botChipMat);
    this.tigerBotChipStack.position.set(0.34, 0.03, 0.08);
    this.tigerBotChipStack.scale.set(0.8, 0.001, 0.8);

    this.tieChipStack = new THREE.Mesh(chipGeo, tieChipMat);
    this.tieChipStack.position.set(0, 0.03, 0.14);

    this.tableGroup.add(
      this.dragonChipStack,
      this.dragonBotChipStack,
      this.tigerChipStack,
      this.tigerBotChipStack,
      this.tieChipStack
    );

    this.dragonCardCanvas = document.createElement('canvas');
    this.dragonCardCanvas.width = 256;
    this.dragonCardCanvas.height = 360;
    this.dragonCardTexture = new THREE.CanvasTexture(this.dragonCardCanvas);
    this.dragonCardTexture.colorSpace = THREE.SRGBColorSpace;

    this.tigerCardCanvas = document.createElement('canvas');
    this.tigerCardCanvas.width = 256;
    this.tigerCardCanvas.height = 360;
    this.tigerCardTexture = new THREE.CanvasTexture(this.tigerCardCanvas);
    this.tigerCardTexture.colorSpace = THREE.SRGBColorSpace;

    const cardGeo = new THREE.PlaneGeometry(0.15, 0.21);
    const dragonCardMat = new THREE.MeshBasicMaterial({
      map: this.dragonCardTexture,
      side: THREE.DoubleSide,
    });
    const tigerCardMat = new THREE.MeshBasicMaterial({
      map: this.tigerCardTexture,
      side: THREE.DoubleSide,
    });
    this.disposables.push(
      cardGeo,
      dragonCardMat,
      tigerCardMat,
      this.dragonCardTexture,
      this.tigerCardTexture
    );

    this.dragonCardMesh = new THREE.Mesh(cardGeo, dragonCardMat);
    this.dragonCardMesh.position.set(-0.18, 0.16, -0.14);
    this.dragonCardMesh.rotation.x = -0.35;

    this.tigerCardMesh = new THREE.Mesh(cardGeo, tigerCardMat);
    this.tigerCardMesh.position.set(0.18, 0.16, -0.14);
    this.tigerCardMesh.rotation.x = -0.35;

    this.tableGroup.add(this.dragonCardMesh, this.tigerCardMesh);
    drawPlayingCardCanvas(this.dragonCardCanvas, null, 'DRAGON', '#ef4444', false);
    drawPlayingCardCanvas(this.tigerCardCanvas, null, 'TIGER', '#f59e0b', false);
    this.dragonCardTexture.needsUpdate = true;
    this.tigerCardTexture.needsUpdate = true;
  }

  private buildSpatialCards(): void {
    this.roundHeaderText = new xb.UIText({
      text: 'SIMULATION · ROUND #1 · 30s',
      style: {fontSize: 21, fontWeight: 'bold', textAlign: 'center'},
    });
    this.botStatusText = new xb.UIText({
      text: 'BOT: ARMED',
      style: {
        fontSize: 15,
        fontWeight: 'bold',
        color: '#38bdf8',
        textAlign: 'center',
      },
    });
    this.exposureBannerText = new xb.UIText({
      text: 'Exposure |D-T|: $200  ·  Pool: $550',
      style: {fontSize: 15, textAlign: 'center', color: '#e2e8f0'},
    });
    this.plannedBetText = new xb.UIText({
      text: 'Next Planned Bet: —',
      style: {fontSize: 14, textAlign: 'center', color: '#7dd3fc'},
    });

    const rowStyle = {
      fontSize: 14,
      lineHeight: 1.35,
      padding: 10,
      backgroundColor: 'rgba(15, 23, 42, 0.72)',
      borderRadius: 10,
      width: '100%' as const,
    };

    this.dragonRowText = new xb.UIText({
      text: 'Dragon (2x) ...',
      style: {...rowStyle, color: '#fca5a5'},
    });
    this.tigerRowText = new xb.UIText({
      text: 'Tiger (2x) ...',
      style: {...rowStyle, color: '#fcd34d'},
    });
    this.tieRowText = new xb.UIText({
      text: 'Tie (9x) ...',
      style: {...rowStyle, color: '#6ee7b7'},
    });

    this.botToggleBtn = new xb.UIButton({
      label: 'Bot: ON',
      icon: 'smart_toy',
      style: {flexGrow: 1},
      onClick: () => this.engine.toggleBot(),
    });
    this.simToggleBtn = new xb.UIButton({
      label: 'Sim: ON',
      icon: 'groups',
      style: {flexGrow: 1},
      onClick: () => this.engine.toggleSimulatePlayers(),
    });
    this.killBtn = new xb.UIButton({
      label: 'KILL BOT',
      icon: 'emergency_home',
      style: {
        flexGrow: 1,
        backgroundColor: 'rgba(220, 38, 38, 0.85)',
        color: '#ffffff',
      },
      onClick: () => this.engine.killBot(),
    });

    this.rngNoteText = new xb.UIText({
      text: 'Fair RNG: crypto.getRandomValues(), independent of bets.',
      style: {
        fontSize: 12,
        opacity: 0.78,
        textAlign: 'center',
        lineHeight: 1.3,
      },
    });

    this.centerCard = new xb.UICard({
      size: {width: 0.82, height: 'auto'},
      manipulation: true,
      edge: true,
      style: {flexDirection: 'column', gap: 9, padding: 18},
      children: [
        new xb.UIExitButton(),
        this.roundHeaderText,
        this.botStatusText,
        this.exposureBannerText,
        this.plannedBetText,
        this.dragonRowText,
        this.tigerRowText,
        this.tieRowText,
        new xb.UIPanel({
          style: {width: '100%', flexDirection: 'row', gap: 8},
          children: [this.botToggleBtn, this.simToggleBtn, this.killBtn],
        }),
        new xb.UIPanel({
          style: {width: '100%', flexDirection: 'row', gap: 8},
          children: [
            new xb.UIButton({
              label: '+$500 Dragon',
              style: {flexGrow: 1},
              onClick: () => this.engine.placeManualPlayerBet('Dragon', 500),
            }),
            new xb.UIButton({
              label: '+$500 Tiger',
              style: {flexGrow: 1},
              onClick: () => this.engine.placeManualPlayerBet('Tiger', 500),
            }),
            new xb.UIButton({
              label: 'Settle Now',
              style: {flexGrow: 1},
              onClick: () => this.engine.forceNextPhase(),
            }),
          ],
        }),
        this.rngNoteText,
      ],
    });
    this.centerCard.name = 'Dragon Tiger Live Table Card';
    this.centerCard.position.set(0, 1.56, -1.26);
    this.add(this.centerCard);

    // 2. Left Card: Chart + Bankroll + Honest P&L + Safety Sliders
    this.chartCanvas = document.createElement('canvas');
    this.chartCanvas.width = 760;
    this.chartCanvas.height = 380;
    this.chartTexture = new THREE.CanvasTexture(this.chartCanvas);
    this.chartTexture.colorSpace = THREE.SRGBColorSpace;
    this.chartTexture.minFilter = THREE.LinearFilter;
    this.chartTexture.magFilter = THREE.LinearFilter;
    this.disposables.push(this.chartTexture);

    const chartImage = new xb.UIImage({
      src: this.chartTexture,
      ariaLabel: 'Exposure per round chart',
      pointerEvents: 'none',
      style: {
        width: '100%',
        height: 185,
        borderRadius: 12,
        objectFit: 'fill',
      },
    });

    this.bankrollText = new xb.UIText({
      text: 'Bot Balance: $10,000 (Min $500)',
      style: {fontSize: 15, fontWeight: 'bold', textAlign: 'center', color: '#38bdf8'},
    });

    this.dailyPnLText = new xb.UIText({
      text: 'Players-Only Net: $0 · Table: $0 · Bot: $0',
      style: {fontSize: 13, fontWeight: 'bold', textAlign: 'center'},
    });

    this.thresholdText = new xb.UIText({
      text: '$0',
      style: {fontSize: 15, fontWeight: 'bold'},
    });
    this.thresholdSlider = new xb.UISlider({
      ariaLabel: 'Exposure threshold',
      min: 0,
      max: 1000,
      step: 25,
      value: 0,
      style: {width: '100%', height: 34},
      onInput: (val) => {
        this.engine.updateSafety({threshold: val});
      },
    });

    this.maxBetText = new xb.UIText({
      text: '$1,200',
      style: {fontSize: 15, fontWeight: 'bold'},
    });
    this.maxBetSlider = new xb.UISlider({
      ariaLabel: 'Max bot bet per round',
      min: 100,
      max: 3000,
      step: 100,
      value: 1200,
      style: {width: '100%', height: 34},
      onInput: (val) => {
        this.engine.updateSafety({maxBetPerRound: val});
      },
    });

    this.leftCard = new xb.UICard({
      size: {width: 0.66, height: 'auto'},
      manipulation: true,
      edge: true,
      style: {flexDirection: 'column', gap: 9, padding: 16},
      children: [
        new xb.UIText({
          text: 'Bankroll, Exposure & Limits',
          style: {fontSize: 19, fontWeight: 'bold', textAlign: 'center'},
        }),
        this.bankrollText,
        this.dailyPnLText,
        chartImage,
        new xb.UIPanel({
          style: {
            width: '100%',
            flexDirection: 'row',
            justifyContent: 'space-between',
          },
          children: [
            new xb.UIText({text: 'Threshold', style: {fontSize: 15}}),
            this.thresholdText,
          ],
        }),
        this.thresholdSlider,
        new xb.UIPanel({
          style: {
            width: '100%',
            flexDirection: 'row',
            justifyContent: 'space-between',
          },
          children: [
            new xb.UIText({text: 'Max Bet / Round', style: {fontSize: 15}}),
            this.maxBetText,
          ],
        }),
        this.maxBetSlider,
        new xb.UIButton({
          label: 'Reset Risk Lock / Balance',
          icon: 'restart_alt',
          onClick: () => this.engine.resetDailyRisk(),
        }),
      ],
    });
    this.leftCard.name = 'Exposure Chart Card';
    this.leftCard.position.set(-0.82, 1.5, -1.08);
    this.leftCard.rotation.y = 0.32;
    this.add(this.leftCard);

    // 3. Right Card: Bot Audit Log (ScrollView)
    this.auditSummaryText = new xb.UIText({
      text: 'No bot bets yet this session.',
      style: {fontSize: 14, opacity: 0.78, textAlign: 'center'},
    });

    for (let i = 0; i < AUDIT_POOL_SIZE; i++) {
      const row = new xb.UIText({
        text: '',
        visible: false,
        style: {
          width: '100%',
          fontSize: 12,
          lineHeight: 1.3,
          padding: 8,
          borderRadius: 8,
          backgroundColor: 'rgba(15, 23, 42, 0.72)',
        },
      });
      this.auditRowTexts.push(row);
    }

    const auditScroll = new xb.UIScrollView({
      ariaLabel: 'House bot audit log',
      style: {flexGrow: 1, flexBasis: 0, minHeight: 220, gap: 8},
      children: this.auditRowTexts,
    });

    this.rightCard = new xb.UICard({
      size: {width: 0.64, height: 0.6},
      manipulation: true,
      edge: true,
      style: {flexDirection: 'column', gap: 10, padding: 16},
      children: [
        new xb.UIText({
          text: 'Bot Audit Log',
          style: {fontSize: 20, fontWeight: 'bold', textAlign: 'center'},
        }),
        this.auditSummaryText,
        auditScroll,
      ],
    });
    this.rightCard.name = 'Bot Audit Log Card';
    this.rightCard.position.set(0.82, 1.5, -1.08);
    this.rightCard.rotation.y = -0.32;
    this.add(this.rightCard);
  }

  update(): void {
    if (!this.latestSnapshot) return;

    const s = this.latestSnapshot;
    this.animateChipStack(this.dragonChipStack, s.playerStakes.Dragon);
    this.animateChipStack(this.dragonBotChipStack, s.botStakes.Dragon);
    this.animateChipStack(this.tigerChipStack, s.playerStakes.Tiger);
    this.animateChipStack(this.tigerBotChipStack, s.botStakes.Tiger);
    this.animateChipStack(this.tieChipStack, s.playerStakes.Tie);

    if (this.dirty) {
      this.dirty = false;
      this.syncSpatialUI(s);
    }
  }

  private animateChipStack(mesh: THREE.Mesh, stake: number): void {
    const targetH = Math.max(0.004, Math.min(0.28, stake / 6500));
    const currentH = mesh.scale.y;
    const nextH = THREE.MathUtils.lerp(currentH, targetH, 0.16);
    mesh.scale.y = nextH;
    mesh.position.y = 0.032 + nextH / 2;
  }

  private syncSpatialUI(s: SimulationSnapshot): void {
    const sec = Math.ceil(s.timeRemaining);
    const modeTag =
      s.mode === 'LIVE'
        ? s.live.dryRun
          ? 'LIVE [DRY-RUN]'
          : 'LIVE'
        : 'SIM';
    const phaseLabel =
      s.mode === 'LIVE'
        ? `${sec}s`
        : s.phase === 'BETTING'
          ? `BETTING · ${sec}s`
          : s.lastResult
            ? `RESULT: ${s.lastResult.winner.toUpperCase()} (${sec}s)`
            : `RESULT (${sec}s)`;

    this.roundHeaderText.text = `${modeTag} · ROUND #${s.roundId} · ${phaseLabel}`;
    this.botStatusText.text = `BOT (${s.settings.safety.strategy.toUpperCase()}): ${s.botStatusText}`;
    this.botStatusText.style.color =
      s.botStatusKind === 'active'
        ? '#10b981'
        : s.botStatusKind === 'armed'
          ? '#38bdf8'
          : s.botStatusKind === 'halted' || s.botStatusKind === 'killed'
            ? '#ef4444'
            : '#94a3b8';

    if (s.mode === 'LIVE') {
      const dStake = s.totalStakes.Dragon;
      const tStake = s.totalStakes.Tiger;
      const sideCompare =
        dStake === tStake
          ? dStake > 0
            ? `Equal (${formatCurrency(dStake)})`
            : 'No bets yet'
          : dStake > tStake
            ? `High: DRAGON (${formatCurrency(dStake)}) · Low: TIGER (${formatCurrency(tStake)})`
            : `High: TIGER (${formatCurrency(tStake)}) · Low: DRAGON (${formatCurrency(dStake)})`;
      this.exposureBannerText.text = `${sideCompare} · Gap: ${formatCurrency(s.currentExposure)}`;
    } else {
      this.exposureBannerText.text = `Gap: ${formatCurrency(s.currentExposure)} (Thr ${formatCurrency(s.settings.safety.threshold)}) · Pool: ${formatCurrency(s.totalTableStake)}`;
    }
    this.plannedBetText.text = s.plannedBet
      ? `Next Planned: ${s.plannedBet.side.toUpperCase()} ${formatCurrency(s.plannedBet.amount)} (${s.plannedBet.reason})`
      : 'Next Planned: Skip (within limits or equal)';

    const rowMap = new Map(s.rows.map((r) => [r.side, r]));
    const d = rowMap.get('Dragon')!;
    const t = rowMap.get('Tiger')!;
    const tie = rowMap.get('Tie')!;

    this.dragonRowText.text = `DRAGON (${d.payout}x)  Total: ${formatCurrency(d.totalStake)} (P: ${formatCurrency(d.playerStake)} + Bot: ${formatCurrency(d.botStake)})\nHouse P&L if wins: ${formatCurrency(d.housePnLIfWins, true)}`;
    this.tigerRowText.text = `TIGER (${t.payout}x)  Total: ${formatCurrency(t.totalStake)} (P: ${formatCurrency(t.playerStake)} + Bot: ${formatCurrency(t.botStake)})\nHouse P&L if wins: ${formatCurrency(t.housePnLIfWins, true)}`;
    this.tieRowText.text = `TIE (${tie.payout}x, ref ${Math.round(s.settings.safety.dtTieRefund * 100)}%)  Total: ${formatCurrency(tie.totalStake)}\nHouse P&L if wins: ${formatCurrency(tie.housePnLIfWins, true)}`;

    const locked =
      s.dailyLossLimitHit ||
      (s.lowBalanceHalted && !(s.mode === 'LIVE' && s.live.dryRun));
    this.botToggleBtn.label = s.killEngaged
      ? 'Bot: KILLED'
      : locked
        ? 'Bot: HALTED'
        : s.botEnabled
          ? 'Bot: ON'
          : 'Bot: OFF';
    this.botToggleBtn.disabled = locked;
    this.simToggleBtn.label =
      s.mode === 'LIVE'
        ? 'Live Mode'
        : s.simulatePlayers
          ? 'Sim: ON'
          : 'Sim: OFF';
    this.simToggleBtn.disabled = s.mode === 'LIVE';

    if (s.mode === 'LIVE') {
      this.rngNoteText.text = s.live.connected
        ? `Live Bridge Connected (${s.live.origin}) · Last msg ${s.live.lastMessageAgeSec ?? 0}s ago`
        : s.live.stale
          ? `WARNING: Live feed stale (${s.live.lastMessageAgeSec}s ago)`
          : 'Live Mode: waiting for HBB postMessage or manual CSV/JSON feed.';
    } else if (s.phase === 'RESULT' && s.lastResult) {
      this.rngNoteText.text = `Fair RNG #${s.lastResult.rngNonce}: D ${s.lastResult.dragonCard.label}${s.lastResult.dragonCard.suit} vs T ${s.lastResult.tigerCard.label}${s.lastResult.tigerCard.suit} -> ${s.lastResult.winner}`;
    } else {
      this.rngNoteText.text =
        'Fair RNG: crypto.getRandomValues(), independent of bets.';
    }

    const isLive = s.mode === 'LIVE';
    const liveD = isLive ? (s.liveCards.dragon ?? s.lastLiveResult?.dragonCard ?? null) : null;
    const liveT = isLive ? (s.liveCards.tiger ?? s.lastLiveResult?.tigerCard ?? null) : null;
    const liveWinner =
      isLive && liveD && liveT
        ? liveD.rank > liveT.rank
          ? 'Dragon'
          : liveT.rank > liveD.rank
            ? 'Tiger'
            : 'Tie'
        : (s.lastLiveResult?.winner ?? null);

    const resKey = isLive
      ? `live_${s.roundId}_${liveD ? `${liveD.label}${liveD.suit}` : 'none'}_${liveT ? `${liveT.label}${liveT.suit}` : 'none'}`
      : `sim_${s.phase}_${s.lastResult?.roundId ?? -1}`;

    if (this.lastRenderedResultId !== resKey) {
      this.lastRenderedResultId = resKey;

      if (isLive && (liveD || liveT)) {
        drawPlayingCardCanvas(
          this.dragonCardCanvas,
          liveD,
          'DRAGON',
          '#ef4444',
          liveWinner === 'Dragon'
        );
        drawPlayingCardCanvas(
          this.tigerCardCanvas,
          liveT,
          'TIGER',
          '#f59e0b',
          liveWinner === 'Tiger'
        );
      } else if (!isLive && s.phase === 'RESULT' && s.lastResult) {
        drawPlayingCardCanvas(
          this.dragonCardCanvas,
          s.lastResult.dragonCard,
          'DRAGON',
          '#ef4444',
          s.lastResult.winner === 'Dragon'
        );
        drawPlayingCardCanvas(
          this.tigerCardCanvas,
          s.lastResult.tigerCard,
          'TIGER',
          '#f59e0b',
          s.lastResult.winner === 'Tiger'
        );
      } else {
        drawPlayingCardCanvas(this.dragonCardCanvas, null, 'DRAGON', '#ef4444', false);
        drawPlayingCardCanvas(this.tigerCardCanvas, null, 'TIGER', '#f59e0b', false);
      }
      this.dragonCardTexture.needsUpdate = true;
      this.tigerCardTexture.needsUpdate = true;
    }

    this.bankrollText.text = `Bot Balance: ${formatCurrency(s.botBalance)} (Min ${formatCurrency(s.settings.safety.minBalance)})`;
    this.bankrollText.style.color = s.lowBalanceHalted ? '#f87171' : '#38bdf8';

    this.dailyPnLText.text = `Players-Only Net: ${formatCurrency(s.dailyPlayersOnlyPnL, true)} · Table: ${formatCurrency(s.dailyTablePnL, true)} · Bot: ${formatCurrency(s.dailyHouseAccountPnL, true)}`;
    this.dailyPnLText.style.color =
      s.dailyLossLimitHit || s.dailyPlayersOnlyPnL < 0 ? '#f87171' : '#34d399';
    this.thresholdText.text = formatCurrency(s.settings.safety.threshold);
    this.maxBetText.text = formatCurrency(s.settings.safety.maxBetPerRound);

    renderExposureChart(
      this.chartCanvas,
      s.exposureHistory,
      {
        roundId: s.roundId,
        peakExposure: s.peakExposureThisRound,
        currentExposure: s.currentExposure,
      },
      s.settings.safety.threshold
    );
    this.chartTexture.needsUpdate = true;

    this.auditSummaryText.text =
      s.auditLog.length === 0
        ? `No bot bets yet (Last ${s.settings.safety.lastNSeconds}s · Max ${s.settings.safety.maxBetsPerRound}/round)`
        : `${s.auditLog.length} logged · Exp w/o Bot ${formatCurrency(s.cumulativeExposureWithoutBot)} vs w/ Bot ${formatCurrency(s.cumulativeExposureWithBot)}`;

    for (let i = 0; i < AUDIT_POOL_SIZE; i++) {
      const entry = s.auditLog[i];
      const row = this.auditRowTexts[i];
      if (!entry) {
        row.visible = false;
      } else {
        row.visible = true;
        row.text = `${entry.timestamp} · R#${entry.roundId} · ${entry.side.toUpperCase()} ${formatCurrency(entry.amount)} [${entry.reason}]\nExp: ${formatCurrency(entry.exposureBefore)} -> ${formatCurrency(entry.exposureAfter)} (${entry.verification})`;
        row.style.color =
          entry.side === 'Dragon'
            ? '#fca5a5'
            : entry.side === 'Tiger'
              ? '#fcd34d'
              : '#6ee7b7';
      }
    }
  }

  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables = [];
  }
}
