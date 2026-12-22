import { useEffect, useRef } from 'react';
import type { DanmakuItem, DanmakuSettings } from '../types';

interface DanmakuLayerProps {
  items: DanmakuItem[];
  videoRef: React.RefObject<HTMLVideoElement | null>;
  settings: DanmakuSettings;
  isPlaying: boolean;
  instantQueue: DanmakuItem[];
  onConsumeInstant: () => void;
}

interface ActiveBullet {
  key: string;
  item: DanmakuItem;
  el: HTMLDivElement;
  lane: number;
  startAt: number; // elapsed media time when launched
  duration: number; // seconds
  width: number;
  x: number;
}

export function DanmakuLayer({
  items,
  videoRef,
  settings,
  isPlaying,
  instantQueue,
  onConsumeInstant,
}: DanmakuLayerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const bulletsRef = useRef<ActiveBullet[]>([]);
  const lastVideoTimeRef = useRef<number>(0);
  const firedIdsRef = useRef<Set<string>>(new Set());
  const laneScrollEndRef = useRef<number[]>([]);
  const laneTopEndRef = useRef<number[]>([]);
  const laneBottomEndRef = useRef<number[]>([]);
  const settingsRef = useRef(settings);
  const itemsRef = useRef(items);
  const playingRef = useRef(isPlaying);

  settingsRef.current = settings;
  itemsRef.current = items;
  playingRef.current = isPlaying;

  const clearAll = () => {
    for (const b of bulletsRef.current) {
      b.el.remove();
    }
    bulletsRef.current = [];
    firedIdsRef.current.clear();
    laneScrollEndRef.current = [];
    laneTopEndRef.current = [];
    laneBottomEndRef.current = [];
  };

  const spawnBullet = (item: DanmakuItem, currentTime: number) => {
    const container = containerRef.current;
    if (!container) return;
    const s = settingsRef.current;
    if (!s.enabled && !item.isLocal) return;

    const rect = container.getBoundingClientRect();
    const cw = rect.width || 800;
    const ch = rect.height || 450;
    const lineHeight = Math.round(s.fontSize * 1.45);
    const maxLanes = Math.max(1, Math.floor((ch * s.area) / lineHeight));

    const el = document.createElement('div');
    el.className = 'danmaku-text absolute leading-none';
    el.textContent = item.text;
    el.style.fontSize = `${s.fontSize}px`;
    el.style.color = item.color || '#ffffff';
    el.style.opacity = String(s.opacity);
    if (item.isLocal) {
      el.style.border = '1.5px solid #00AEEC';
      el.style.borderRadius = '4px';
      el.style.padding = '1px 6px';
      el.style.backgroundColor = 'rgba(0,0,0,0.35)';
    }

    el.style.left = '0px';
    el.style.top = '0px';
    el.style.visibility = 'hidden';
    container.appendChild(el);
    const bw = el.offsetWidth || item.text.length * s.fontSize;

    const speedFactor = s.speed || 1;
    let lane = -1;
    let duration = 8 / speedFactor;

    if (item.mode === 5 || item.mode === 4) {
      const store = item.mode === 5 ? laneTopEndRef.current : laneBottomEndRef.current;
      duration = 4.2 / speedFactor;
      for (let i = 0; i < maxLanes; i++) {
        if ((store[i] || 0) <= currentTime) {
          lane = i;
          store[i] = currentTime + duration;
          break;
        }
      }
      if (lane === -1) {
        if (item.isLocal) {
          lane = 0;
        } else {
          el.remove();
          return;
        }
      }
      const topY = item.mode === 5 ? lane * lineHeight + 8 : ch - (lane + 1) * lineHeight - 12;
      el.style.left = '50%';
      el.style.top = `${Math.max(4, topY)}px`;
      el.style.transform = 'translate3d(-50%, 0, 0)';
      el.style.visibility = 'visible';
    } else {
      const store = laneScrollEndRef.current;
      duration = Math.max(5.5, (cw + bw) / (115 * speedFactor));
      for (let i = 0; i < maxLanes; i++) {
        if ((store[i] || 0) <= currentTime) {
          lane = i;
          // Reserve lane until text head clears right edge comfortably
          const clearRatio = (bw + 40) / (cw + bw);
          store[i] = currentTime + duration * clearRatio;
          break;
        }
      }
      if (lane === -1) {
        if (item.isLocal) {
          lane = Math.floor(Math.random() * Math.min(3, maxLanes));
        } else {
          el.remove();
          return;
        }
      }
      el.style.top = `${lane * lineHeight + 8}px`;
      el.style.transform = `translate3d(${cw}px, 0, 0)`;
      el.style.visibility = 'visible';
    }

    bulletsRef.current.push({
      key: `${item.id}_${Math.random().toString(36).slice(2, 6)}`,
      item,
      el,
      lane,
      startAt: currentTime,
      duration,
      width: bw,
      x: cw,
    });
  };

  // Instant user-posted danmaku
  useEffect(() => {
    if (instantQueue.length === 0) return;
    const video = videoRef.current;
    const t = video ? video.currentTime : lastVideoTimeRef.current;
    for (const item of instantQueue) {
      spawnBullet(item, t);
    }
    onConsumeInstant();
  }, [instantQueue]);

  // Clear when disabled
  useEffect(() => {
    if (!settings.enabled) {
      clearAll();
    } else {
      for (const b of bulletsRef.current) {
        b.el.style.opacity = String(settings.opacity);
        b.el.style.fontSize = `${settings.fontSize}px`;
      }
    }
  }, [settings.enabled, settings.opacity, settings.fontSize]);

  // Clear when source items reset (new video/page)
  useEffect(() => {
    clearAll();
  }, [items]);

  // Main animation loop synchronized to video.currentTime
  useEffect(() => {
    let rafId = 0;

    const tick = () => {
      const video = videoRef.current;
      const container = containerRef.current;
      if (video && container) {
        const now = video.currentTime;
        const prev = lastVideoTimeRef.current;

        // Detect seek jump
        if (Math.abs(now - prev) > 1.8) {
          clearAll();
        }
        lastVideoTimeRef.current = now;

        if (settingsRef.current.enabled && playingRef.current && !video.paused) {
          // Launch newly due items (window between prev and now)
          const list = itemsRef.current;
          for (let i = 0; i < list.length; i++) {
            const item = list[i];
            if (item.time > now) break;
            if (item.time >= Math.max(0, now - 0.6) && !firedIdsRef.current.has(item.id)) {
              firedIdsRef.current.add(item.id);
              spawnBullet(item, now);
            }
          }
        }

        // Update active bullets positions
        const cw = container.clientWidth || 800;
        const alive: ActiveBullet[] = [];
        for (const b of bulletsRef.current) {
          const elapsed = now - b.startAt;
          if (elapsed < -0.1 || elapsed >= b.duration) {
            b.el.remove();
            continue;
          }
          if (b.item.mode === 1) {
            const progress = Math.max(0, Math.min(1, elapsed / b.duration));
            const x = cw - progress * (cw + b.width);
            b.el.style.transform = `translate3d(${x.toFixed(1)}px, 0, 0)`;
          }
          alive.push(b);
        }
        bulletsRef.current = alive;
      }

      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(rafId);
      clearAll();
    };
  }, [videoRef]);

  return (
    <div
      ref={containerRef}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 overflow-hidden"
    />
  );
}
