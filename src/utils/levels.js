// src/utils/levels.js — XP & level math

// ── XP curve ──────────────────────────────────────────────────────────────────
// Level 1-15  : easy (100–600 XP per level)
// Level 16-30 : medium (700–1800 XP per level)
// Level 31+   : hard (grows faster)
//
// Formula: xpForLevel(n) = 100 * n + 20 * n^1.6
// This gives a smooth curve that's accessible early and challenging late.

export function xpForLevel(level) {
  if (level <= 0) return 0;
  return Math.floor(100 * level + 20 * Math.pow(level, 1.6));
}

// Total XP needed to REACH a given level (cumulative)
export function totalXpForLevel(level) {
  let total = 0;
  for (let i = 1; i <= level; i++) total += xpForLevel(i);
  return total;
}

// Compute level from total XP
export function levelFromXp(totalXp) {
  let level = 0;
  let accumulated = 0;
  while (true) {
    const needed = xpForLevel(level + 1);
    if (accumulated + needed > totalXp) break;
    accumulated += needed;
    level++;
  }
  return level;
}

// XP within the current level (for progress bar)
export function xpInCurrentLevel(totalXp) {
  const level = levelFromXp(totalXp);
  const xpAtLevel = totalXpForLevel(level);
  return totalXp - xpAtLevel;
}

// XP required for next level
export function xpNeededForNext(totalXp) {
  const level = levelFromXp(totalXp);
  return xpForLevel(level + 1);
}

// Random XP per message: 15-25, +2-4 bonus for long messages (150+ chars)
export function randomXp(messageLength = 0) {
  const base = Math.floor(Math.random() * 11) + 15; // 15–25
  if (messageLength >= 150) {
    const bonus = Math.floor(Math.random() * 3) + 2; // +2, +3 or +4
    return base + bonus;
  }
  return base;
}

// Cooldown: 8 seconds between XP awards
export const XP_COOLDOWN_MS = 8 * 1000;

// Progress bar
export function progressBar(current, max, length = 12) {
  const filled = Math.round((current / max) * length);
  return '█'.repeat(filled) + '░'.repeat(length - filled);
}
