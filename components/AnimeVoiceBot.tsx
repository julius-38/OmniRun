'use client';

import {
  ArrowUp,
  Footprints,
  Maximize2,
  Mic,
  MicOff,
  Pin,
  Square,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { AvatarBotState, AvatarRoamMode } from '@/lib/types';

interface AnimeVoiceBotProps {
  visible: boolean;
  botState: AvatarBotState;
  roamMode: AvatarRoamMode;
  mouthLevelRef: React.MutableRefObject<number>;
  bubbleText: string;
  interimTranscript: string;
  activeEngine: 'local' | 'cloud' | null;
  activeModelName: string | null;
  isListening: boolean;
  isSpeaking: boolean;
  voiceMuted: boolean;
  onToggleListening: () => void;
  onStopSpeaking: () => void;
  onToggleMute: () => void;
  onSendWordPrompt: (text: string) => void;
  onCycleRoamMode: () => void;
  onCloseBot: () => void;
}

const CHAR_WIDTH = 140;
const CHAR_HEIGHT = 196;

interface DustMote {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function drawAnimeCharacter(params: {
  ctx: CanvasRenderingContext2D;
  timeSec: number;
  walkPhase: number;
  botState: AvatarBotState;
  facing: 'left' | 'right';
  mouthLevel: number;
  blinkOpen: number; // 0 = closed, 1 = open
  waveBoost: number; // 0..1
  accentHex: string;
  dust: DustMote[];
}) {
  const {
    ctx,
    timeSec,
    walkPhase,
    botState,
    facing,
    mouthLevel,
    blinkOpen,
    waveBoost,
    accentHex,
    dust,
  } = params;

  ctx.clearRect(0, 0, CHAR_WIDTH, CHAR_HEIGHT);

  const isWalking = botState === 'walking';
  const isSpeaking = botState === 'speaking';
  const isListening = botState === 'listening';
  const isThinking = botState === 'thinking';

  // Subtle vertical bob when walking or breathing when idle
  const walkBob = isWalking ? Math.abs(Math.sin(walkPhase)) * 4.5 : 0;
  const breath = Math.sin(timeSec * 2.5) * 1.4;
  const bodyBounce = -walkBob + breath;

  const groundY = CHAR_HEIGHT - 14;
  const centerX = CHAR_WIDTH / 2;

  // Footstep dust motes in screen space
  for (const mote of dust) {
    const alpha = clamp(1 - mote.life / mote.maxLife, 0, 1) * 0.55;
    ctx.fillStyle = `rgba(165, 180, 252, ${alpha.toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(mote.x, mote.y, 1.8, 0, Math.PI * 2);
    ctx.fill();
  }

  // Ground shadow
  const shadowScale = 1 - walkBob * 0.03;
  ctx.fillStyle = 'rgba(0, 0, 0, 0.45)';
  ctx.beginPath();
  ctx.ellipse(centerX, groundY + 4, 24 * shadowScale, 5.5 * shadowScale, 0, 0, Math.PI * 2);
  ctx.fill();

  // Ambient halo ring at feet when listening or speaking
  if (isListening || isSpeaking) {
    const pulse = 0.65 + 0.35 * Math.sin(timeSec * 5.2);
    ctx.strokeStyle = accentHex;
    ctx.globalAlpha = 0.35 * pulse;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.ellipse(centerX, groundY + 4, 29 + pulse * 4, 7 + pulse * 1.2, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  ctx.save();
  ctx.translate(centerX, 0);
  if (facing === 'left') {
    ctx.scale(-1, 1);
  }

  const hipY = 124 + bodyBounce;
  const shoulderY = 82 + bodyBounce;
  const headY = 50 + bodyBounce + (isListening ? 1.5 : 0);
  const headTilt = isListening ? 0.07 : isThinking ? -0.06 : Math.sin(timeSec * 1.7) * 0.02;

  const legSwingA = isWalking ? Math.sin(walkPhase) * 0.48 : 0.05;
  const legSwingB = isWalking ? Math.sin(walkPhase + Math.PI) * 0.48 : -0.06;

  // --- Back Twin-Tail Hair (sways behind shoulders) ---
  const hairSway = isWalking
    ? -6 - Math.sin(walkPhase * 2) * 3.5
    : Math.sin(timeSec * 2.2) * 2.8;

  const drawTwinTail = (originX: number, originY: number, dirX: number, scale: number) => {
    ctx.save();
    ctx.translate(originX, originY);
    ctx.fillStyle = '#C7D2FE';
    ctx.strokeStyle = '#1E1B4B';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.bezierCurveTo(
      dirX * 14 * scale + hairSway * 0.5,
      14 * scale,
      dirX * 22 * scale + hairSway,
      46 * scale,
      dirX * 10 * scale + hairSway * 1.2,
      74 * scale
    );
    ctx.bezierCurveTo(
      dirX * 2 * scale + hairSway * 0.7,
      56 * scale,
      dirX * 4 * scale + hairSway * 0.3,
      30 * scale,
      -dirX * 3 * scale,
      8 * scale
    );
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Indigo hair tip highlight
    ctx.fillStyle = accentHex;
    ctx.globalAlpha = 0.65;
    ctx.beginPath();
    ctx.arc(dirX * 11 * scale + hairSway * 1.15, 68 * scale, 3 * scale, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.restore();
  };

  // Back twin-tail
  drawTwinTail(-15, headY - 6, -1, 0.92);

  // --- Legs Helper ---
  const drawLeg = (hipOffsetX: number, swingAngle: number, isBack: boolean) => {
    ctx.save();
    ctx.translate(hipOffsetX, hipY);
    ctx.rotate(swingAngle);

    // Upper thigh (fair anime skin)
    ctx.fillStyle = isBack ? '#E6C3B0' : '#FCE5D4';
    ctx.strokeStyle = '#181820';
    ctx.lineWidth = 1.6;
    drawRoundedRect(ctx, -5, 0, 10, 25, 4);
    ctx.fill();
    ctx.stroke();

    // Knee bend during stride
    const kneeBend = isWalking ? Math.max(0, -Math.sin(swingAngle * 2)) * 0.42 : 0;
    ctx.translate(0, 23);
    ctx.rotate(kneeBend);

    // Tech thigh-high stocking
    ctx.fillStyle = isBack ? '#181822' : '#20212D';
    drawRoundedRect(ctx, -4.8, 0, 9.6, 22, 3);
    ctx.fill();
    ctx.stroke();

    // Indigo top stocking band
    ctx.fillStyle = accentHex;
    ctx.fillRect(-4.5, 1, 9, 2.5);

    // Sleek cyber boot
    ctx.fillStyle = isBack ? '#13131A' : '#1B1C26';
    ctx.beginPath();
    ctx.moveTo(-5, 19);
    ctx.lineTo(5, 19);
    ctx.lineTo(8.5, 28);
    ctx.lineTo(-5.5, 28);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Glowing boot sole trim
    ctx.fillStyle = accentHex;
    ctx.fillRect(-5.5, 26.5, 14, 2);

    ctx.restore();
  };

  // Back leg
  drawLeg(-5, legSwingB, true);

  // --- Back Arm ---
  const backArmAngle = isWalking
    ? Math.sin(walkPhase) * 0.45
    : isSpeaking
      ? -0.22 + Math.sin(timeSec * 6) * 0.12
      : 0.12;
  ctx.save();
  ctx.translate(-11, shoulderY + 3);
  ctx.rotate(backArmAngle);
  ctx.fillStyle = '#191A24';
  ctx.strokeStyle = '#111118';
  ctx.lineWidth = 1.6;
  drawRoundedRect(ctx, -4, 0, 8, 26, 4);
  ctx.fill();
  ctx.stroke();
  // Hand
  ctx.fillStyle = '#EBCBB9';
  ctx.beginPath();
  ctx.arc(0, 28, 3.8, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.restore();

  // Front leg
  drawLeg(5, legSwingA, false);

  // --- Pleated Tech Skirt ---
  const skirtSway = isWalking ? Math.sin(walkPhase * 2) * 1.8 : 0;
  ctx.fillStyle = '#222331';
  ctx.strokeStyle = '#111118';
  ctx.lineWidth = 1.7;
  ctx.beginPath();
  ctx.moveTo(-12, hipY - 8);
  ctx.lineTo(12, hipY - 8);
  ctx.lineTo(18 + skirtSway, hipY + 9);
  ctx.lineTo(-18 + skirtSway, hipY + 9);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  // Skirt accent stripe & pleats
  ctx.strokeStyle = accentHex;
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(-16.5 + skirtSway, hipY + 6.5);
  ctx.lineTo(16.5 + skirtSway, hipY + 6.5);
  ctx.stroke();

  ctx.strokeStyle = '#151520';
  ctx.lineWidth = 1.1;
  ctx.beginPath();
  ctx.moveTo(-5, hipY - 5);
  ctx.lineTo(-7 + skirtSway * 0.5, hipY + 8);
  ctx.moveTo(4, hipY - 5);
  ctx.lineTo(6 + skirtSway * 0.5, hipY + 8);
  ctx.stroke();

  // --- Torso & Cyber Cropped Jacket ---
  // Inner crisp white shirt
  ctx.fillStyle = '#F4F4F6';
  ctx.strokeStyle = '#181820';
  ctx.lineWidth = 1.6;
  drawRoundedRect(ctx, -10, shoulderY, 20, 36, 5);
  ctx.fill();
  ctx.stroke();

  // Indigo tie / ribbon
  ctx.fillStyle = accentHex;
  ctx.beginPath();
  ctx.moveTo(0, shoulderY + 3);
  ctx.lineTo(-3.5, shoulderY + 14);
  ctx.lineTo(0, shoulderY + 18);
  ctx.lineTo(3.5, shoulderY + 14);
  ctx.closePath();
  ctx.fill();

  // Dark tech jacket panels
  ctx.fillStyle = '#252636';
  ctx.strokeStyle = '#12121A';
  ctx.lineWidth = 1.6;
  // Left flap
  ctx.beginPath();
  ctx.moveTo(-12, shoulderY + 1);
  ctx.lineTo(-3.5, shoulderY + 2);
  ctx.lineTo(-5, shoulderY + 31);
  ctx.lineTo(-13, shoulderY + 29);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  // Right flap
  ctx.beginPath();
  ctx.moveTo(12, shoulderY + 1);
  ctx.lineTo(3.5, shoulderY + 2);
  ctx.lineTo(5, shoulderY + 31);
  ctx.lineTo(13, shoulderY + 29);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  // Jacket collar glow line
  ctx.strokeStyle = accentHex;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(-10, shoulderY + 2);
  ctx.lineTo(-4, shoulderY + 10);
  ctx.moveTo(10, shoulderY + 2);
  ctx.lineTo(4, shoulderY + 10);
  ctx.stroke();

  // --- Front Arm (expressive gestures) ---
  let frontUpperAngle = -0.1;
  let frontForearmAngle = -0.15;
  if (isWalking) {
    frontUpperAngle = Math.sin(walkPhase + Math.PI) * 0.45;
    frontForearmAngle = -0.25;
  } else if (waveBoost > 0.05) {
    frontUpperAngle = -2.2 + Math.sin(timeSec * 14) * 0.35 * waveBoost;
    frontForearmAngle = -0.45;
  } else if (isListening) {
    // Hand cupped near ear/headset
    frontUpperAngle = -1.15;
    frontForearmAngle = -1.25;
  } else if (isThinking) {
    // Hand raised near chin
    frontUpperAngle = -0.95;
    frontForearmAngle = -1.3;
  } else if (isSpeaking) {
    frontUpperAngle = -0.45 + Math.sin(timeSec * 5.4) * 0.2;
    frontForearmAngle = -0.75 + Math.cos(timeSec * 7.2) * 0.22;
  }

  ctx.save();
  ctx.translate(11, shoulderY + 4);
  ctx.rotate(frontUpperAngle);
  ctx.fillStyle = '#252636';
  ctx.strokeStyle = '#12121A';
  ctx.lineWidth = 1.6;
  drawRoundedRect(ctx, -4, 0, 8, 15, 3.5);
  ctx.fill();
  ctx.stroke();

  ctx.translate(0, 13);
  ctx.rotate(frontForearmAngle);
  drawRoundedRect(ctx, -3.6, 0, 7.2, 13, 3.5);
  ctx.fill();
  ctx.stroke();

  // Cuff accent
  ctx.fillStyle = accentHex;
  ctx.fillRect(-3.6, 10, 7.2, 2.5);

  // Hand
  ctx.fillStyle = '#FCE5D4';
  ctx.beginPath();
  ctx.arc(0, 15, 3.8, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.restore();

  // --- Neck ---
  ctx.fillStyle = '#F2CFC0';
  ctx.fillRect(-4, shoulderY - 9, 8, 11);

  // --- Head & Anime Face ---
  ctx.save();
  ctx.translate(0, headY);
  ctx.rotate(headTilt);

  // Back hair halo behind face
  ctx.fillStyle = '#C7D2FE';
  ctx.strokeStyle = '#1E1B4B';
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.arc(0, -3, 25, Math.PI * 0.9, Math.PI * 2.1);
  ctx.lineTo(23, 14);
  ctx.lineTo(-23, 14);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  // Anime face contour (soft chin)
  ctx.fillStyle = '#FCE5D4';
  ctx.strokeStyle = '#2A1E24';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(-19, -8);
  ctx.quadraticCurveTo(-20, 12, 0, 19.5);
  ctx.quadraticCurveTo(20, 12, 19, -8);
  ctx.quadraticCurveTo(18, -22, 0, -22);
  ctx.quadraticCurveTo(-18, -22, -19, -8);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  // Soft anime cheek blush
  ctx.fillStyle = 'rgba(244, 114, 182, 0.25)';
  ctx.beginPath();
  ctx.ellipse(-10.5, 6.5, 4, 2.2, 0, 0, Math.PI * 2);
  ctx.ellipse(11.5, 6.5, 4, 2.2, 0, 0, Math.PI * 2);
  ctx.fill();

  // Expressive Anime Eyes
  const drawAnimeEye = (ex: number, ey: number, width: number) => {
    if (waveBoost > 0.45) {
      // Happy ^ ^ eyes when clicked/greeting
      ctx.strokeStyle = '#1E1B4B';
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.arc(ex, ey + 1, width * 0.7, Math.PI * 1.15, Math.PI * 1.85);
      ctx.stroke();
      return;
    }

    if (blinkOpen < 0.25) {
      // Closed blink lash
      ctx.strokeStyle = '#1E1B4B';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(ex - width * 0.7, ey + 1);
      ctx.quadraticCurveTo(ex, ey + 3.2, ex + width * 0.7, ey + 1);
      ctx.stroke();
      return;
    }

    const eyeH = 7.2 * blinkOpen;
    // Sclera
    ctx.fillStyle = '#FFFFFF';
    ctx.beginPath();
    ctx.ellipse(ex, ey, width, eyeH, 0, 0, Math.PI * 2);
    ctx.fill();

    // Iris gradient
    const lookShiftX = isThinking ? 1.3 : 0.8;
    const lookShiftY = isThinking ? -1.1 : 0;
    const grad = ctx.createLinearGradient(ex, ey - eyeH, ex, ey + eyeH);
    grad.addColorStop(0, '#312E81');
    grad.addColorStop(0.55, '#6366F1');
    grad.addColorStop(1, '#A5B4FC');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.ellipse(
      ex + lookShiftX,
      ey + lookShiftY,
      width * 0.72,
      eyeH * 0.84,
      0,
      0,
      Math.PI * 2
    );
    ctx.fill();

    // Pupil
    ctx.fillStyle = '#111122';
    ctx.beginPath();
    ctx.ellipse(
      ex + lookShiftX,
      ey + lookShiftY,
      width * 0.34,
      eyeH * 0.44,
      0,
      0,
      Math.PI * 2
    );
    ctx.fill();

    // Glossy anime catchlights
    ctx.fillStyle = '#FFFFFF';
    ctx.beginPath();
    ctx.arc(ex + lookShiftX - 1.6, ey + lookShiftY - 2.1, 1.8, 0, Math.PI * 2);
    ctx.arc(ex + lookShiftX + 1.9, ey + lookShiftY + 1.8, 0.9, 0, Math.PI * 2);
    ctx.fill();

    // Upper eyelash arch
    ctx.strokeStyle = '#181826';
    ctx.lineWidth = 2.3;
    ctx.beginPath();
    ctx.ellipse(ex, ey, width + 0.5, eyeH + 0.3, 0, Math.PI * 1.08, Math.PI * 1.92);
    ctx.stroke();
  };

  drawAnimeEye(-7.2, 0.5, 4.9);
  drawAnimeEye(9.2, 0.5, 5.2);

  // Eyebrows
  ctx.strokeStyle = '#4338CA';
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.moveTo(-11.5, -8.5);
  ctx.quadraticCurveTo(-7, isListening ? -10.8 : -9.8, -3, -8.5);
  ctx.moveTo(4.5, -8.5);
  ctx.quadraticCurveTo(9, isListening ? -10.8 : -9.8, 13.5, -8.5);
  ctx.stroke();

  // Tiny anime nose dot
  ctx.fillStyle = '#D9A794';
  ctx.beginPath();
  ctx.arc(1.5, 6.2, 0.85, 0, Math.PI * 2);
  ctx.fill();

  // Lip-synced Anime Mouth
  const mLevel = clamp(mouthLevel, 0, 1);
  if (mLevel < 0.1) {
    ctx.strokeStyle = '#523438';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    if (isThinking) {
      ctx.arc(1.2, 11.5, 1.6, 0, Math.PI * 2);
      ctx.stroke();
    } else {
      ctx.moveTo(-2.5, 11.2);
      ctx.quadraticCurveTo(1.2, 13.3, 5, 11);
      ctx.stroke();
    }
  } else {
    const openH = 1.8 + mLevel * 5.2;
    const openW = 3.2 + mLevel * 2.4;
    ctx.fillStyle = '#7F1D3A';
    ctx.strokeStyle = '#3B1822';
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    ctx.ellipse(1.2, 11.8, openW, openH, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // Soft pink tongue inside open mouth
    if (openH > 2.8) {
      ctx.fillStyle = '#FB7185';
      ctx.beginPath();
      ctx.ellipse(1.2, 11.8 + openH * 0.42, openW * 0.65, openH * 0.38, 0, 0, Math.PI);
      ctx.fill();
    }
  }

  // Front Anime Hair Bangs & Side Locks
  ctx.fillStyle = '#E0E7FF';
  ctx.strokeStyle = '#1E1B4B';
  ctx.lineWidth = 1.7;
  ctx.beginPath();
  ctx.moveTo(-22, -6);
  ctx.quadraticCurveTo(-22, -26, 0, -26);
  ctx.quadraticCurveTo(22, -26, 22, -6);
  // Side lock right
  ctx.lineTo(22, 16);
  ctx.quadraticCurveTo(17, 8, 15, -4);
  // Jagged anime bangs across forehead
  ctx.lineTo(10, -2);
  ctx.lineTo(6, -10);
  ctx.lineTo(1, -1);
  ctx.lineTo(-4, -9);
  ctx.lineTo(-9, -1);
  ctx.lineTo(-14, -7);
  // Side lock left
  ctx.quadraticCurveTo(-17, 8, -21, 16);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  // Front Twin-Tail
  drawTwinTail(17, -6, 1, 0.85);

  // Cyber-Anime Headset with Glowing Ring
  ctx.strokeStyle = '#181826';
  ctx.lineWidth = 3.6;
  ctx.beginPath();
  ctx.arc(0, -4, 23.5, Math.PI * 1.05, Math.PI * 1.95);
  ctx.stroke();

  // Headset earcup
  ctx.fillStyle = '#1E1E2A';
  ctx.strokeStyle = '#111118';
  ctx.lineWidth = 1.6;
  drawRoundedRect(ctx, -25, -8, 8, 15, 4);
  ctx.fill();
  ctx.stroke();

  // Earcup glowing status ring
  ctx.strokeStyle = accentHex;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(-21, -0.5, 3.2, 0, Math.PI * 2);
  ctx.stroke();

  // Tiny cat-ear cyber antenna fins on headset
  ctx.fillStyle = '#252636';
  ctx.strokeStyle = accentHex;
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.moveTo(-17, -21);
  ctx.lineTo(-22, -31);
  ctx.lineTo(-11, -24);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(17, -21);
  ctx.lineTo(22, -31);
  ctx.lineTo(11, -24);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  ctx.restore(); // end head

  // Thinking holographic orb floating near hand
  if (isThinking) {
    const orbY = shoulderY - 6 + Math.sin(timeSec * 4) * 3;
    ctx.fillStyle = accentHex;
    ctx.globalAlpha = 0.25;
    ctx.beginPath();
    ctx.arc(28, orbY, 9, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 0.9;
    ctx.beginPath();
    ctx.arc(28, orbY, 3.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  ctx.restore(); // end facing/center
}

export function AnimeVoiceBot({
  visible,
  botState,
  roamMode,
  mouthLevelRef,
  bubbleText,
  interimTranscript,
  activeEngine,
  activeModelName,
  isListening,
  isSpeaking,
  voiceMuted,
  onToggleListening,
  onStopSpeaking,
  onToggleMute,
  onSendWordPrompt,
  onCycleRoamMode,
  onCloseBot,
}: AnimeVoiceBotProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const [wordInput, setWordInput] = useState('');
  const [bubbleExpanded, setBubbleExpanded] = useState(true);
  const [renderPos, setRenderPos] = useState({ x: 48, y: 0, rightAligned: false });

  // Physics & animation refs (mutated inside RAF, never during render)
  const posRef = useRef({ x: 48, y: 500, vx: 42, vy: 0 });
  const facingRef = useRef<'left' | 'right'>('right');
  const isWalkingRef = useRef(true);
  const phaseTimerRef = useRef(3.5);
  const walkPhaseRef = useRef(0);
  const blinkTimerRef = useRef(2.6);
  const blinkOpenRef = useRef(1);
  const waveBoostRef = useRef(0);
  const dustRef = useRef<DustMote[]>([]);
  const lastStepSideRef = useRef(1);
  const dragRef = useRef<{
    active: boolean;
    moved: boolean;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  }>({
    active: false,
    moved: false,
    startX: 0,
    startY: 0,
    originX: 0,
    originY: 0,
  });

  // Sync position bounds cleanly on mount & resize
  useEffect(() => {
    if (!visible || typeof window === 'undefined') return;
    const syncBounds = () => {
      const maxX = Math.max(16, window.innerWidth - CHAR_WIDTH - 16);
      const maxY = Math.max(72, window.innerHeight - CHAR_HEIGHT - 12);
      const startX = clamp(posRef.current.x, 16, maxX);
      const startY = roamMode === 'walkway' ? maxY : clamp(posRef.current.y, 72, maxY);
      posRef.current.x = startX;
      posRef.current.y = startY;
      setRenderPos({
        x: Math.round(startX),
        y: Math.round(startY),
        rightAligned: startX > window.innerWidth * 0.56,
      });
    };

    posRef.current.x = Math.min(Math.max(32, window.innerWidth * 0.22), window.innerWidth - CHAR_WIDTH - 24);
    posRef.current.y = Math.max(72, window.innerHeight - CHAR_HEIGHT - 12);
    syncBounds();

    window.addEventListener('resize', syncBounds);
    return () => window.removeEventListener('resize', syncBounds);
  }, [visible, roamMode]);

  // Main 60fps canvas animation + walking controller loop
  useEffect(() => {
    if (!visible) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = CHAR_WIDTH * dpr;
    canvas.height = CHAR_HEIGHT * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let rafId = 0;
    let lastTime = performance.now();
    let uiSyncAccum = 0;

    const tick = (now: number) => {
      const dt = Math.min((now - lastTime) / 1000, 0.05);
      lastTime = now;
      const timeSec = now / 1000;

      const maxX = Math.max(16, window.innerWidth - CHAR_WIDTH - 16);
      const maxY = Math.max(72, window.innerHeight - CHAR_HEIGHT - 12);

      // Update wave boost decay
      if (waveBoostRef.current > 0) {
        waveBoostRef.current = Math.max(0, waveBoostRef.current - dt * 0.8);
      }

      // Natural eye blink state machine
      blinkTimerRef.current -= dt;
      if (blinkTimerRef.current <= 0) {
        blinkTimerRef.current = 2.4 + ((now % 2100) / 1000);
      }
      if (blinkTimerRef.current < 0.14) {
        blinkOpenRef.current = Math.abs(blinkTimerRef.current - 0.07) / 0.07;
      } else {
        blinkOpenRef.current = 1;
      }

      const busyWithConversation =
        botState === 'listening' ||
        botState === 'thinking' ||
        botState === 'speaking' ||
        dragRef.current.active;

      const canWalk = !reducedMotion && roamMode !== 'pinned' && !busyWithConversation;

      if (canWalk) {
        phaseTimerRef.current -= dt;
        if (phaseTimerRef.current <= 0) {
          isWalkingRef.current = !isWalkingRef.current;
          phaseTimerRef.current = isWalkingRef.current
            ? 3.2 + ((now % 3200) / 1000)
            : 1.6 + ((now % 2200) / 1000);
          if (isWalkingRef.current && roamMode === 'free') {
            posRef.current.vy = ((Math.floor(now) % 3) - 1) * 18;
          }
        }
      } else {
        isWalkingRef.current = false;
      }

      const actuallyWalking = canWalk && isWalkingRef.current;

      if (actuallyWalking) {
        const speed = 44;
        if (Math.abs(posRef.current.vx) < 10) {
          posRef.current.vx = facingRef.current === 'left' ? -speed : speed;
        }
        posRef.current.x += posRef.current.vx * dt;
        if (posRef.current.x <= 16) {
          posRef.current.x = 16;
          posRef.current.vx = speed;
        } else if (posRef.current.x >= maxX) {
          posRef.current.x = maxX;
          posRef.current.vx = -speed;
        }
        facingRef.current = posRef.current.vx >= 0 ? 'right' : 'left';

        if (roamMode === 'free') {
          posRef.current.y += posRef.current.vy * dt;
          if (posRef.current.y <= 78) {
            posRef.current.y = 78;
            posRef.current.vy = Math.abs(posRef.current.vy) || 16;
          } else if (posRef.current.y >= maxY) {
            posRef.current.y = maxY;
            posRef.current.vy = -(Math.abs(posRef.current.vy) || 16);
          }
        } else {
          posRef.current.y = maxY;
        }

        walkPhaseRef.current += dt * 7.2;

        // Emit subtle boot dust mote on footstep zero-crossing
        const stepSign = Math.sin(walkPhaseRef.current) >= 0 ? 1 : -1;
        if (stepSign !== lastStepSideRef.current) {
          lastStepSideRef.current = stepSign;
          dustRef.current.push({
            x: CHAR_WIDTH / 2 - (facingRef.current === 'right' ? 8 : -8),
            y: CHAR_HEIGHT - 12,
            vx: facingRef.current === 'right' ? -14 : 14,
            vy: -12,
            life: 0,
            maxLife: 0.45,
          });
        }
      }

      // Update dust particles
      dustRef.current = dustRef.current
        .map((m) => ({
          ...m,
          x: m.x + m.vx * dt,
          y: m.y + m.vy * dt,
          life: m.life + dt,
        }))
        .filter((m) => m.life < m.maxLife);

      // Update DOM transform smoothly at 60fps via ref + periodic state sync for bubble flip
      if (containerRef.current) {
        containerRef.current.style.transform = `translate3d(${Math.round(posRef.current.x)}px, ${Math.round(posRef.current.y)}px, 0)`;
      }
      uiSyncAccum += dt;
      if (uiSyncAccum >= 0.2) {
        uiSyncAccum = 0;
        const rightAligned = posRef.current.x > window.innerWidth * 0.56;
        setRenderPos((prev) =>
          prev.rightAligned === rightAligned
            ? prev
            : {
                x: Math.round(posRef.current.x),
                y: Math.round(posRef.current.y),
                rightAligned,
              }
        );
      }

      const effectiveState: AvatarBotState = actuallyWalking
        ? 'walking'
        : busyWithConversation
          ? botState
          : 'idle';

      const accentHex = isListening
        ? '#10B981'
        : botState === 'thinking'
          ? '#F59E0B'
          : activeEngine === 'local'
            ? '#10B981'
            : activeEngine === 'cloud'
              ? '#38BDF8'
              : '#6366F1';

      drawAnimeCharacter({
        ctx,
        timeSec,
        walkPhase: walkPhaseRef.current,
        botState: effectiveState,
        facing: facingRef.current,
        mouthLevel: isSpeaking ? mouthLevelRef.current : 0,
        blinkOpen: blinkOpenRef.current,
        waveBoost: waveBoostRef.current,
        accentHex,
        dust: dustRef.current,
      });

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [visible, botState, roamMode, isListening, isSpeaking, activeEngine, mouthLevelRef]);

  if (!visible) return null;

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      active: true,
      moved: false,
      startX: e.clientX,
      startY: e.clientY,
      originX: posRef.current.x,
      originY: posRef.current.y,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!dragRef.current.active) return;
    const dx = e.clientX - dragRef.current.startX;
    const dy = e.clientY - dragRef.current.startY;
    if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
      dragRef.current.moved = true;
    }
    const maxX = Math.max(16, window.innerWidth - CHAR_WIDTH - 16);
    const maxY = Math.max(72, window.innerHeight - CHAR_HEIGHT - 12);
    posRef.current.x = clamp(dragRef.current.originX + dx, 16, maxX);
    posRef.current.y = clamp(dragRef.current.originY + dy, 72, maxY);
    if (dx !== 0) {
      facingRef.current = dx >= 0 ? 'right' : 'left';
    }
  };

  const handlePointerUp = () => {
    const wasClick = dragRef.current.active && !dragRef.current.moved;
    dragRef.current.active = false;
    if (wasClick) {
      waveBoostRef.current = 1;
      setBubbleExpanded((v) => !v);
    }
  };

  const statusText = isListening
    ? 'Listening…'
    : botState === 'thinking'
      ? 'Thinking…'
      : isSpeaking
        ? activeEngine === 'local'
          ? `Speaking · LOCAL (${activeModelName ?? 'gguf'})`
          : `Speaking · CLOUD (${activeModelName ?? 'gemini'})`
        : roamMode === 'pinned'
          ? 'Pinned · Voice Bot'
          : roamMode === 'free'
            ? 'Roaming · Voice Bot'
            : 'Walkway · Voice Bot';

  const displayMessage = isListening
    ? interimTranscript.trim() || 'Speak now — listening through your microphone…'
    : bubbleText ||
      'Hi! Speak with the mic button or send a message below — I walk and respond with your active OmniRun model.';

  const RoamIcon =
    roamMode === 'pinned' ? Pin : roamMode === 'free' ? Maximize2 : Footprints;

  return (
    <div className="pointer-events-none fixed inset-0 z-40 overflow-hidden">
      <div
        ref={containerRef}
        style={{
          transform: `translate3d(${renderPos.x}px, ${renderPos.y}px, 0)`,
          width: `${CHAR_WIDTH}px`,
          height: `${CHAR_HEIGHT}px`,
        }}
        className="pointer-events-none fixed left-0 top-0 will-change-transform"
      >
        {/* Anchored Speech & Quick-Interaction Bubble */}
        {bubbleExpanded && (
          <div
            style={{ boxShadow: 'var(--shadow-popover)' }}
            className={`pointer-events-auto absolute bottom-[188px] w-[300px] rounded-xl border border-[var(--border-strong)] bg-[var(--bg-bubble)] p-3.5 backdrop-blur-md transition-colors duration-200 ${
              renderPos.rightAligned ? 'right-0' : 'left-0'
            }`}
          >
            <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
              <div className="min-w-0 truncate font-mono text-[10px] font-medium text-[var(--text-muted)]">
                {statusText}
              </div>

              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={onCycleRoamMode}
                  title={`Movement: ${roamMode} (click to switch)`}
                  aria-label="Toggle avatar movement mode"
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                >
                  <RoamIcon className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={onToggleMute}
                  title={voiceMuted ? 'Unmute avatar voice' : 'Mute avatar voice'}
                  aria-label={voiceMuted ? 'Unmute avatar voice' : 'Mute avatar voice'}
                  style={
                    voiceMuted
                      ? {
                          color: 'var(--status-warn-text)',
                          borderColor: 'var(--status-warn-border)',
                          backgroundColor: 'var(--status-warn-bg)',
                        }
                      : undefined
                  }
                  className={`inline-flex h-6 w-6 items-center justify-center rounded-md border transition-colors ${
                    voiceMuted
                      ? ''
                      : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {voiceMuted ? <VolumeX className="h-3 w-3" /> : <Volume2 className="h-3 w-3" />}
                </button>
                <button
                  type="button"
                  onClick={onCloseBot}
                  title="Hide voice avatar"
                  aria-label="Hide voice avatar"
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            </div>

            <p className="mt-2.5 max-h-24 overflow-y-auto text-xs leading-relaxed text-[var(--text-secondary)]">
              {displayMessage}
            </p>

            {/* Quick Voice & Word Controls inside Bubble */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const trimmed = wordInput.trim();
                if (!trimmed) return;
                onSendWordPrompt(trimmed);
                setWordInput('');
              }}
              className="mt-3 flex items-center gap-1.5"
            >
              <button
                type="button"
                onClick={onToggleListening}
                title={isListening ? 'Stop listening' : 'Speak to avatar'}
                aria-label={isListening ? 'Stop listening' : 'Speak to avatar'}
                style={
                  isListening
                    ? {
                        backgroundColor: 'var(--status-local-bg)',
                        borderColor: 'var(--status-local-border)',
                        color: 'var(--status-local-text)',
                      }
                    : undefined
                }
                className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border text-xs transition-colors ${
                  isListening
                    ? ''
                    : 'border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--text-primary)]'
                }`}
              >
                {isListening ? <MicOff className="h-3.5 w-3.5" /> : <Mic className="h-3.5 w-3.5" />}
              </button>

              <input
                type="text"
                value={wordInput}
                onChange={(e) => setWordInput(e.target.value)}
                placeholder="Type words to bot…"
                className="h-8 min-w-0 flex-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
              />

              {isSpeaking ? (
                <button
                  type="button"
                  onClick={onStopSpeaking}
                  title="Stop speaking"
                  aria-label="Stop speaking"
                  style={{
                    backgroundColor: 'var(--status-err-bg)',
                    borderColor: 'var(--status-err-border)',
                    color: 'var(--status-err-text)',
                  }}
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border hover:opacity-90"
                >
                  <Square className="h-3 w-3" />
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={!wordInput.trim()}
                  title="Send words to avatar"
                  aria-label="Send words to avatar"
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] disabled:opacity-40"
                >
                  <ArrowUp className="h-3.5 w-3.5" />
                </button>
              )}
            </form>
          </div>
        )}

        {/* Full-Body Walking Anime Canvas */}
        <canvas
          ref={canvasRef}
          width={CHAR_WIDTH}
          height={CHAR_HEIGHT}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          title="Drag to move avatar · Click to toggle speech bubble"
          style={{ width: `${CHAR_WIDTH}px`, height: `${CHAR_HEIGHT}px` }}
          className="pointer-events-auto cursor-grab touch-none select-none active:cursor-grabbing"
        />
      </div>
    </div>
  );
}
