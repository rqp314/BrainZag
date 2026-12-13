/**
 * Author: BrainZag
 * Repository: https://github.com/rqp314/BrainZag
 * License: See LICENSE file
 * Copyright (c) 2026 BrainZag
 *
 * Game logic, UI handling, debug tools
 *
*/

// ------------------ Debug Flag ------------------
// Debug mode enabled automatically on localhost, disabled on production
const IS_LOCAL_HOST = window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1";

// ------------------ Config ------------------

const COLORS = [
    { color: "#0000FF", rank: 1, name: "blue" },
    { color: "#9D00FF", rank: 2, name: "purple" },
    { color: "#23AE3A", rank: 3, name: "green" },
    { color: "#FFDE21", rank: 4, name: "yellow" },
    { color: "#FFA500", rank: 5, name: "orange" },
    { color: "#895129", rank: 6, name: "brown" },
    { color: "#CD1C18", rank: 7, name: "red" },
    { color: "#0C0A09", rank: 8, name: "black" }
];

// Create color mappings
const COLOR_NAME_TO_HEX = {};
const COLOR_HEX_TO_NAME = {};
COLORS.forEach(c => {
    COLOR_NAME_TO_HEX[c.name] = c.color;
    COLOR_HEX_TO_NAME[c.color] = c.name;
});

let rounds = 0;
const TOTAL_ROUNDS = 40;

const DISPLAY_TIME = 500;   // 0.5s stimulus showing
const INTERVAL_TIME = 2500; // 2.5s between items
const MISSED_SHAKE_GAP_MS = 200; // missed match shake ends this long before the next tile

// Appear plus fade out time of the current tile. It is added on top of the
// interval, so the empty grid between tiles stays exactly as long as it was
// without these animations (interval minus display time, 2000ms at normal
// speed), whatever the appear length is set to.
let tileAnimOverheadMs = 0;

// The empty grid between tiles is this much shorter than interval minus
// display time (2000ms at normal speed), so it is 1880ms. Only the start of
// the next tile moves; the tile animations and the wave are not affected.
const EMPTY_GRID_TRIM_MS = 120;

// Get the speed multiplier from the DifficultyController
// Only applies after round 6 and when memory load is orange or red (loadPercent > 0.33)
function getSpeedMultiplier() {
    if (rounds < 6 || !nbackEngine) return 1.0;
    const wm = nbackEngine.getStats().workingMemory;
    const range = wm.maxUniqueColors - wm.minUniqueColors;
    const loadPercent = range > 0 ? (wm.currentLoad - wm.minUniqueColors) / range : 1;
    if (loadPercent <= 0.33) return 1.0;
    return nbackEngine.getStats().stimulusInterval || 1.0;
}

// Get adaptive stimulus interval: faster (in flow), slower (fatigued), 1.0 = normal
function getAdaptiveInterval() {
    return INTERVAL_TIME * getSpeedMultiplier();
}

// Get adaptive display time for how long the stimulus stays visible
function getAdaptiveDisplayTime() {
    return DISPLAY_TIME * getSpeedMultiplier();
}

// ------------------ ReactionTimer ------------------

class ReactionTimer {
    constructor() {
        this.stimulusTime = null;
        this.filter = new LowPassFilter(0.1);
        this.currentAvg = 500; // initial estimate
    }

    startTrial() {
        this.stimulusTime = performance.now();
    }

    recordResponse() {
        if (this.stimulusTime === null) {
            return 500; // fallback if no trial started
        }
        const reactionTime = performance.now() - this.stimulusTime;
        this.currentAvg = this.filter.apply(this.currentAvg, reactionTime);
        return reactionTime;
    }

    recordNonResponse() {
        // User didn't click, count full interval time
        return INTERVAL_TIME;
    }

    reset() {
        this.stimulusTime = null;
    }
}

// ------------------ State ------------------

let n = 1;
let index = 0;
let intervalId = null;
let isRunning = false;

let correctMatches = 0;
let incorrectMatches = 0;
let totalTargets = 0;

// Positive insight tracking
let currentStreak = 0;
let longestStreak = 0;
let lastRoundAccuracy = null; // accuracy from previous round (for comparison)
let recentInsights = []; // avoid repeating the same insight recently

let roundLocked = false;
let currentActiveCell = null; // track the cell currently showing stimulus
let currentBgCell = null; // track corresponding background cell
let currentCellIndex = null; // grid index (0-8) of the current stimulus cell, for the squish pivot
let missedShakeTimerId = null; // pending headshake timeout for missed match
let missedShakeActive = false; // true while headshake animation is playing
let falsePositiveLocked = false; // true if current round was locked by a false positive
let coloredCellVisible = false; // track if colored cell is currently visible
let hideTimeout = null; // track timeout for hiding colored cell
let waveTimerId = null; // pending start of the wave between stimuli
let speedMultiplier = 1; // 1 = normal speed, 2 = double speed
let deactivatedCells = []; // indices of cells that are hidden for this game (0-8)

// Cell hiding timing system
const WARMUP_DURATION = 1 * 60 * 1000; // 1 minute warmup before cell hiding starts
const LAYOUT_DURATION = 1.618 * 60 * 1000; // 1.618 minutes per layout (based on play time)
let lastActivityTimestamp = null; // when player last had activity (persisted)
let currentGameStartTime = null; // when current game round started
let accumulatedPlayTime = 0; // total ms played in current session (resets when away > 10 min)
let layoutPlayTimeStart = 0; // accumulated play time when current layout was created
let cellHidingActive = false; // whether cell hiding is currently active

const AWAY_THRESHOLD = 10 * 60 * 1000; // 10 minutes in ms

// N-Back Engine
let nbackEngine = null;
let reactionTimer = new ReactionTimer(); // track reaction times

// Trial history: Map<roundId, Trial[]> - each round has its own array of trials
const MAX_ROUNDS_STORED = 50; // keep last 50 rounds
let trialHistory = new Map();
let currentRoundId = 0;

// Performance tracking: Map<dateStr, PerformanceData> - daily aggregates
// includes heatmap (playTime) and progress (hits, misses, etc.)
const MAX_DAYS_STORED = 3650; // ~10 years
let performanceHistory = new Map();
let pendingPerformance = null; // in memory until stopGame saves it
let pendingPerformanceDate = null; // which date this pending data belongs to

// Load per N level profile from localStorage.
// Creates a fresh engine and warm starts it with saved data.
// Recency data (rolling windows) is only restored if the profile is fresh.
function loadNBackProfile(nLevel) {
    try {
        const raw = localStorage.getItem(`nbackProfile_${nLevel}`);
        if (!raw) return null;

        const profile = JSON.parse(raw);
        if (!profile.strategic) return null;

        const engine = new NBackEngine({ startN: nLevel, colors: COLORS });

        const gapMs = Date.now() - (profile.savedAt || 0);
        const recencyOk = gapMs < AWAY_THRESHOLD;

        // Decay strategic state toward baseline for extended absences.
        // Linear: starts immediately, full reset at 96h (4 days).
        // 8h: ~8%, 12h: ~12.5%, 24h: 25%, 48h: 50%, 96h+: 100%
        const gapHours = gapMs / (1000 * 60 * 60);
        if (gapHours > 0) {
            const decayFactor = Math.min(1, gapHours / 96);

            profile.strategic.theta = profile.strategic.theta + (1.5 - profile.strategic.theta) * decayFactor;
            profile.strategic.targetEntropy = profile.strategic.targetEntropy * (1 - decayFactor);
            profile.strategic.tse = profile.strategic.tse + (0.0 - profile.strategic.tse) * decayFactor;
            profile.strategic.integral = profile.strategic.integral * (1 - decayFactor);
            profile.strategic.matchRate = profile.strategic.matchRate + (0.30 - profile.strategic.matchRate) * decayFactor;

            // K decays toward min (2). Round down so partial decay never increases K
            const decayedK = profile.strategic.currentUniqueColors + (2 - profile.strategic.currentUniqueColors) * decayFactor;
            profile.strategic.currentUniqueColors = Math.max(2, Math.round(decayedK));
        }

        engine.warmStart(
            profile.strategic,
            recencyOk ? profile.recency : null
        );

        console.log(`Loaded ${nLevel}-back profile (${recencyOk ? 'full' : 'strategic only'}, gap ${Math.round(gapMs / 1000)}s, decay ${(Math.min(1, gapHours / 96) * 100).toFixed(1)}%)`);
        return engine;

    } catch (e) {
        console.error('Failed to load nback profile:', e);
        return null;
    }
}

// Save per N level profile to localStorage
function saveNBackProfile(nLevel) {
    if (!nbackEngine) return;

    try {
        const profile = nbackEngine.toJSON();
        localStorage.setItem(`nbackProfile_${nLevel}`, JSON.stringify(profile));
    } catch (e) {
        console.error('Failed to save nback profile:', e);
    }
}

// Prune Map to keep only most recent entries (Maps preserve insertion order)
function pruneMap(map, maxSize) {
    let deleteCount = map.size - maxSize;
    for (const key of map.keys()) {
        if (deleteCount-- <= 0) break;
        map.delete(key);
    }
}

// ================== Trial History (Map<roundId, Trial[]>) ==================

function loadTrialHistory() {
    try {
        const saved = localStorage.getItem('trialHistory');
        if (saved) {
            const data = JSON.parse(saved);
            trialHistory = new Map(data.rounds || []);
            currentRoundId = data.currentRoundId || 0;
        }
    } catch (e) {
        console.error('Failed to load trial history:', e);
        trialHistory = new Map();
        currentRoundId = 0;
    }
}

function saveTrialHistory() {
    try {
        pruneMap(trialHistory, MAX_ROUNDS_STORED);
        localStorage.setItem('trialHistory', JSON.stringify({
            rounds: [...trialHistory.entries()],
            currentRoundId: currentRoundId
        }));
    } catch (e) {
        console.error('Failed to save trial history:', e);
    }
}

// Get trials from the current round
function getCurrentRoundTrials() {
    return trialHistory.get(currentRoundId) || [];
}

// Check if current tile matches the one N positions back (within current round only)
function isActualMatchInRound(currentColor, nBack) {
    const roundTrials = getCurrentRoundTrials();
    const nBackIndex = roundTrials.length - 1 - nBack;
    if (nBackIndex < 0) return false;
    return currentColor === roundTrials[nBackIndex].color;
}

// Add a new trial to history (called when tile is shown)
function addTrialToHistory(tile, nBack) {
    const trial = {
        color: tile.color,
        position: tile.position,
        timestamp: Date.now(),
        n: nBack,
        currentLoad: tile.currentLoad,
        targetLoad: tile.targetLoad,
        targetUniqueColors: tile.targetUniqueColors,
        wasMatch: null,
        userClicked: null,
        correct: null,
        reactionTime: null
    };

    if (!trialHistory.has(currentRoundId)) {
        trialHistory.set(currentRoundId, []);
    }
    trialHistory.get(currentRoundId).push(trial);

    return trial;
}

// Update the last trial in current round with response data
function updateLastTrialWithResponse(wasMatch, userClicked, correct, reactionTime) {
    const roundTrials = getCurrentRoundTrials();
    if (roundTrials.length === 0) return;

    const lastTrial = roundTrials[roundTrials.length - 1];
    lastTrial.wasMatch = wasMatch;
    lastTrial.userClicked = userClicked;
    lastTrial.correct = correct;
    lastTrial.reactionTime = reactionTime;
}

// Get recent trials from current round for error monitoring
function getRecentTrialsInRound(count) {
    return getCurrentRoundTrials().slice(-count);
}

// Get last trial info for response recording
function getLastTrialInfo() {
    const roundTrials = getCurrentRoundTrials();
    const lastTrial = roundTrials.length > 0 ? roundTrials[roundTrials.length - 1] : null;
    const wasMatch = lastTrial ? isActualMatchInRound(lastTrial.color, n) : false;
    return { lastTrial, wasMatch };
}

// Format bytes to human readable
function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

// Get localStorage size and top biggest entries
function getLocalStorageInfo() {
    const entries = [];
    let total = 0;

    for (const key in localStorage) {
        if (localStorage.hasOwnProperty(key)) {
            const size = key.length + localStorage[key].length;
            total += size;
            entries.push({ key, size });
        }
    }

    entries.sort((a, b) => b.size - a.size);
    const top = entries.slice(0, 5).map(e => `${e.key}: ${formatBytes(e.size)}`);

    return { total: formatBytes(total), top };
}

// Save cell hiding state to localStorage
function saveCellHidingState() {
    try {
        const state = {
            accumulatedPlayTime,
            layoutPlayTimeStart,
            cellHidingActive,
            deactivatedCells
        };
        localStorage.setItem('cellHidingState', JSON.stringify(state));
    } catch (e) {
        console.error('Failed to save cell hiding state:', e);
    }
}

// Load cell hiding state from localStorage
function loadCellHidingState() {
    try {
        const saved = localStorage.getItem('cellHidingState');
        if (!saved) return;

        const state = JSON.parse(saved);
        accumulatedPlayTime = state.accumulatedPlayTime || 0;
        layoutPlayTimeStart = state.layoutPlayTimeStart || 0;
        cellHidingActive = state.cellHidingActive || false;
        deactivatedCells = state.deactivatedCells || [];

        // Apply the visual state
        applyDeactivatedCells();
    } catch (e) {
        console.error('Failed to load cell hiding state:', e);
    }
}

// ------------------ Daily Timer & Progress Bar (Centered Marks) ------------------

let elapsedSeconds = 0;      // total seconds played today
let timerInterval = null;
const CHUNK_SECONDS = 1200; // 20 minutes per chunk
let minutePositions = []; // Fibonacci-based minute positions (in minutes)
let goalReachedBeforeGame = false; // was 20min already hit before this game round started

// Dashed marks on the goal segment bar: each entry is the total elapsedSeconds
// at which a previous round ended. They render as dashed vertical lines inside
// the current segment, are cleared whenever the segment changes or the day
// rolls over, and survive page reloads. Capped so the oldest falls off.
const MAX_ROUND_MARKS = 20;
let roundStopSeconds = [];
let lastDashSegKey = null;

// ================== Performance History (Map<dateStr, PerformanceData>) ==================
// heatmap + progress: { n, hits, misses, falseAlarms, correctRejections, sumLoad, maxLoad, playTime }
// ~100 bytes per day = ~365KB for 10 years

const HEATMAP_TARGET_SECONDS = 1200; // 20 minutes = full green

// Format date as YYYY-MM-DD in local time (not UTC)
function formatDateLocal(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

// Load performance history from localStorage
function loadPerformanceHistory() {
    try {
        const saved = localStorage.getItem("performanceHistory");
        if (saved) {
            performanceHistory = new Map(JSON.parse(saved));
        }
    } catch (e) {
        console.error("Failed to load performance history:", e);
        performanceHistory = new Map();
    }
}

// Save performance history to localStorage (~10 years)
function savePerformanceHistory() {
    try {
        pruneMap(performanceHistory, MAX_DAYS_STORED);
        localStorage.setItem("performanceHistory", JSON.stringify([...performanceHistory.entries()]));
    } catch (e) {
        console.error("Failed to save performance history:", e);
    }
}

// Load recently shown insights from localStorage (rolling window persistence)
function loadRecentInsights() {
    try {
        const saved = localStorage.getItem("recentInsights");
        if (saved) {
            const parsed = JSON.parse(saved);
            if (Array.isArray(parsed)) recentInsights = parsed;
        }
    } catch (e) {
        console.error("Failed to load recent insights:", e);
        recentInsights = [];
    }
}

// Save recently shown insights to localStorage
function saveRecentInsights() {
    try {
        localStorage.setItem("recentInsights", JSON.stringify(recentInsights));
    } catch (e) {
        console.error("Failed to save recent insights:", e);
    }
}

// Initialize pendingPerformance from Map (load today's existing data if any)
function initPendingPerformance() {
    const today = formatDateLocal(new Date());
    const existing = performanceHistory.get(today);

    if (existing) {
        pendingPerformance = { ...existing };
    } else {
        pendingPerformance = {
            n: 1,
            hits: 0,
            misses: 0,
            falseAlarms: 0,
            correctRejections: 0,
            sumLoad: 0,
            maxLoad: 0,
            playTime: 0
        };
    }
    pendingPerformanceDate = today;
}

// Update pendingPerformance in memory (called after each trial, no disk write)
function updateDailyProgress(trialData) {
    if (!pendingPerformance) {
        initPendingPerformance();
    }

    if (trialData.wasMatch && trialData.userClicked) {
        pendingPerformance.hits++;
    } else if (trialData.wasMatch && !trialData.userClicked) {
        pendingPerformance.misses++;
    } else if (!trialData.wasMatch && trialData.userClicked) {
        pendingPerformance.falseAlarms++;
    } else {
        pendingPerformance.correctRejections++;
    }

    pendingPerformance.sumLoad += trialData.currentLoad;
    pendingPerformance.maxLoad = Math.max(pendingPerformance.maxLoad, trialData.currentLoad);
    pendingPerformance.n = Math.max(pendingPerformance.n, trialData.n);
}

// Update playTime in pendingPerformance
function updatePlayTime(seconds) {
    if (!pendingPerformance) {
        initPendingPerformance();
    }
    pendingPerformance.playTime = seconds;
}

// Save pendingPerformance to Map and disk (called on game end)
function savePerformanceToDisk() {
    if (!pendingPerformance) return;

    const today = formatDateLocal(new Date());

    // Handles midnight boundary: if the date rolled over, save stale data under its
    // original date and re-init a fresh object for the new day
    if (pendingPerformanceDate && pendingPerformanceDate !== today) {
        // Day changed since we started accumulating. Save old data under its date.
        performanceHistory.set(pendingPerformanceDate, pendingPerformance);
        savePerformanceHistory();
        // Start fresh for the new day
        initPendingPerformance();
    }

    performanceHistory.set(today, pendingPerformance);
    savePerformanceHistory();
}

// Get playTime for a date (for heatmap rendering)
function getPlayTime(dateStr) {
    const data = performanceHistory.get(dateStr);
    return data ? data.playTime : 0;
}

// TODO: Get computed stats for a day (for display/graphing user's progression) thats for the future when we want to display graph

// function getDailyStats(dateStr) {
//     const entry = performanceHistory.get(dateStr);
//     if (!entry) return null;

//     const trials = entry.hits + entry.misses + entry.falseAlarms + entry.correctRejections;
//     if (trials === 0) return null;

//     const totalMatches = entry.hits + entry.misses;
//     const totalNonMatches = entry.falseAlarms + entry.correctRejections;
//     const hitRate = totalMatches > 0 ? entry.hits / totalMatches : 0;
//     const faRate = totalNonMatches > 0 ? entry.falseAlarms / totalNonMatches : 0;

//     return {
//         date: dateStr,
//         n: entry.n,
//         trials: trials,
//         accuracy: (entry.hits + entry.correctRejections) / trials,
//         hitRate: hitRate,
//         faRate: faRate,
//         dPrime: totalMatches > 0 && totalNonMatches > 0 ? computeDPrime(hitRate, faRate) : null,
//         avgLoad: entry.sumLoad / trials,
//         maxLoad: entry.maxLoad,
//         playTime: entry.playTime
//     };
// }

// // Get all daily stats for graphing (returns array sorted by date)
// function getAllDailyStats() {
//     const stats = [];

//     for (const [dateStr] of performanceHistory) {
//         const dayStats = getDailyStats(dateStr);
//         if (dayStats) {
//             stats.push(dayStats);
//         }
//     }

//     // Sort by date ascending
//     stats.sort((a, b) => a.date.localeCompare(b.date));
//     return stats;
// }

// Helper: check if a date has level-4 playtime (20+ min)
function isLevel4(dateStr, todayStr, elapsedSec) {
    const seconds = dateStr === todayStr ? elapsedSec : getPlayTime(dateStr);
    return seconds >= 1200;
}

// Helper: find current streak start date (returns null if no active streak)
function findStreakStart(today, todayStr, elapsedSec) {
    // Check if today is level-4
    if (!isLevel4(todayStr, todayStr, elapsedSec)) {
        return null; // No active streak
    }

    // Walk backwards to find streak start
    let streakStart = new Date(today);
    let checkDate = new Date(today);

    while (true) {
        checkDate.setDate(checkDate.getDate() - 1);
        const checkDateStr = formatDateLocal(checkDate);

        if (!isLevel4(checkDateStr, todayStr, elapsedSec)) {
            break; // Found the day before streak started
        }
        streakStart = new Date(checkDate);
    }

    return streakStart;
}

function getHolidayEmoji(dateStr) {
    const month = parseInt(dateStr.slice(5, 7), 10);
    const day = parseInt(dateStr.slice(8, 10), 10);
    if (month === 12 && day === 24) return '🎄';
    return null;
}

// Render the activity heatmap (3 months, Monday start, 2 weeks ahead)
function renderActivityHeatmap() {
    const container = bannerHeatmap;
    if (!container) return;

    const today = new Date();
    const todayStr = formatDateLocal(today);

    // Find current streak and calculate 21-day goal
    // (total of 7h training is required, if you train 20min per day)
    // Always assume today counts as a level 4 day so the goal is visible immediately
    const streakStart = findStreakStart(today, todayStr, 1200);
    let goalDateStr = null;
    if (streakStart) {
        const goalDate = new Date(streakStart);
        goalDate.setDate(goalDate.getDate() + 20); // 21 days total (day 0 + 20)
        const goalDateFormatted = formatDateLocal(goalDate);
        // Only show flag if goal is strictly in the future (not today or past)
        if (goalDateFormatted > todayStr) {
            goalDateStr = goalDateFormatted;
        }
    }

    // End date is 25 days from now
    const endDate = new Date(today);
    endDate.setDate(endDate.getDate() + 25);

    // Month names (3 letter)
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

    // Get the 3 months to display, anchored to endDate so the heatmap always
    // shows the +25 day cell (the window shifts left as today advances)
    const months = [];
    for (let i = 2; i >= 0; i--) {
        const monthDate = new Date(endDate.getFullYear(), endDate.getMonth() - i, 1);
        months.push({
            year: monthDate.getFullYear(),
            month: monthDate.getMonth(),
            name: monthNames[monthDate.getMonth()]
        });
    }

    // Counter for wave animation delay on future cells
    let futureCellIndex = 0;

    let html = '<div class="heatmap-container" onclick="toggleHeatmapTooltip()">';

    // Render each month separately
    months.forEach((monthInfo, monthIndex) => {
        const monthStart = new Date(monthInfo.year, monthInfo.month, 1);
        const monthEnd = new Date(monthInfo.year, monthInfo.month + 1, 0);

        // Align start to Monday
        const startDayOfWeek = monthStart.getDay();
        const daysToMonday = startDayOfWeek === 0 ? 6 : startDayOfWeek - 1;
        const alignedStart = new Date(monthStart);
        alignedStart.setDate(alignedStart.getDate() - daysToMonday);

        html += '<div class="heatmap-month">';
        html += '<div class="heatmap-grid">';

        // Day labels (only for first month)
        if (monthIndex === 0) {
            html += '<div class="heatmap-labels">';
            html += '<div class="heatmap-day-label"></div>'; // empty for title row
            const dayLabels = ['M', '', 'W', '', 'F', '', ''];
            dayLabels.forEach(label => {
                html += `<div class="heatmap-day-label">${label}</div>`;
            });
            html += '</div>';
        }

        html += '<div class="heatmap-weeks-container">';
        html += `<div class="heatmap-month-title">${monthInfo.name}</div>`;
        html += '<div class="heatmap-weeks">';

        // Calculate actual weeks needed for this month
        const daysInMonth = monthEnd.getDate();
        const weeksNeeded = Math.ceil((daysToMonday + daysInMonth) / 7);

        for (let week = 0; week < weeksNeeded; week++) {
            html += '<div class="heatmap-week">';

            for (let day = 0; day < 7; day++) {
                const cellDate = new Date(alignedStart);
                cellDate.setDate(alignedStart.getDate() + week * 7 + day);
                const dateStr = formatDateLocal(cellDate);
                const cellMonth = cellDate.getMonth();

                // Check if date is outside this month
                if (cellMonth !== monthInfo.month) {
                    html += '<div class="heatmap-cell heatmap-outside"></div>';
                    continue;
                }

                const holidayEmoji = getHolidayEmoji(dateStr);
                const holidayContent = holidayEmoji ? `<span class="heatmap-holiday">${holidayEmoji}</span>` : '';
                const holidayClass = holidayEmoji ? ' heatmap-has-holiday' : '';

                // Check if date is in the future (but within 2 weeks for last month)
                if (cellDate > today) {
                    if (cellDate <= endDate) {
                        const isGoal = dateStr === goalDateStr;
                        const goalClass = isGoal ? ' heatmap-goal' : '';
                        // Only show dots if goal exists and date is before or on goal
                        const showDot = goalDateStr && dateStr <= goalDateStr && !isGoal;
                        const dotClass = showDot ? ' heatmap-future-dot' : '';
                        const waveDelay = showDot ? `style="--wave-delay: ${futureCellIndex * 0.08}s"` : '';
                        const goalDelay = isGoal ? `style="--goal-delay: ${0.618 + futureCellIndex * 0.08}s"` : '';
                        html += `<div class="heatmap-cell heatmap-future${goalClass}${dotClass}${holidayClass}" ${waveDelay}${goalDelay}>${holidayContent}</div>`;
                        if (showDot) futureCellIndex++;
                    } else {
                        html += `<div class="heatmap-cell heatmap-future${holidayClass}">${holidayContent}</div>`;
                    }
                    continue;
                }

                // Use current elapsedSeconds for today, otherwise get from history
                const seconds = dateStr === todayStr ? elapsedSeconds : getPlayTime(dateStr);

                // Color levels based on playtime thresholds
                let colorClass = 'heatmap-level-0';
                const isCurrentLevel4 = seconds >= 1200;
                if (isCurrentLevel4) colorClass = 'heatmap-level-4';      // 20+ min
                else if (seconds >= 600) colorClass = 'heatmap-level-3';  // 10+ min
                else if (seconds >= 300) colorClass = 'heatmap-level-2';  // 5+ min
                else if (seconds >= 30) colorClass = 'heatmap-level-1';   // 30+ sec

                const isToday = dateStr === todayStr;
                const todayClass = isToday ? ' heatmap-today' : '';

                // Check for streak (consecutive level-4 days)
                let streakClass = '';
                if (isCurrentLevel4) {
                    // Check previous day
                    const prevDate = new Date(cellDate);
                    prevDate.setDate(prevDate.getDate() - 1);
                    const prevDateStr = formatDateLocal(prevDate);
                    const prevIsLevel4 = isLevel4(prevDateStr, todayStr, elapsedSeconds);

                    // Check next day
                    const nextDate = new Date(cellDate);
                    nextDate.setDate(nextDate.getDate() + 1);
                    const nextDateStr = formatDateLocal(nextDate);
                    const nextIsLevel4 = nextDate <= today && isLevel4(nextDateStr, todayStr, elapsedSeconds);

                    if (prevIsLevel4 && nextIsLevel4) {
                        streakClass = ' heatmap-streak-middle';
                    } else if (prevIsLevel4) {
                        streakClass = ' heatmap-streak-end';
                    } else if (nextIsLevel4) {
                        streakClass = ' heatmap-streak-start';
                    }
                }

                html += `<div class="heatmap-cell ${colorClass}${todayClass}${streakClass}${holidayClass}" title="${dateStr}: ${Math.floor(seconds / 60)}min">${holidayContent}</div>`;
            }

            html += '</div>';
        }

        html += '</div></div></div></div>';
    });

    html += '</div>';
    container.innerHTML = html;
}

let heatmapTooltipTimeout = null;
function toggleHeatmapTooltip() {
    const tip = document.getElementById('heatmapTooltip');
    if (!tip) return;

    if (heatmapTooltipTimeout) clearTimeout(heatmapTooltipTimeout);

    tip.classList.add('visible');
    heatmapTooltipTimeout = setTimeout(() => {
        tip.classList.remove('visible');
    }, 2854);
}

// Show results banner (overlays grid with heatmap OR stats, not both)
function showBanner(showStats = false) {
    if (!resultsBanner) return;

    if (showStats) {
        // End screen: show stats only, no heatmap
        if (bannerHeatmap) bannerHeatmap.innerHTML = '';
        resultsBanner.classList.remove('banner-hidden');
        // Replay the arch sweep-in entrance for the results popup
        resultsBanner.classList.remove('banner-arch-in');
        void resultsBanner.offsetWidth; // force reflow so the animation restarts
        resultsBanner.classList.add('banner-arch-in');

        // On iOS Safari, when a fill:both animation ends the element's own transition
        // briefly re-animates back to the resting state (a visible jump). Hand off to
        // the resting state with the transition suppressed so there is no jump.
        if (resultsBanner._archDone) {
            resultsBanner.removeEventListener('animationend', resultsBanner._archDone);
        }
        const archDone = (e) => {
            if (e.target !== resultsBanner || e.animationName !== 'resultsArchIn') return;
            resultsBanner.removeEventListener('animationend', archDone);
            resultsBanner._archDone = null;
            resultsBanner.style.transition = 'none';
            resultsBanner.classList.remove('banner-arch-in');
            void resultsBanner.offsetWidth; // commit before restoring the transition
            resultsBanner.style.transition = '';
        };
        resultsBanner._archDone = archDone;
        resultsBanner.addEventListener('animationend', archDone);
    } else {
        // Idle screen: show heatmap only, no stats (plain fade)
        if (bannerStats) bannerStats.innerHTML = '';
        renderActivityHeatmap();
        resultsBanner.classList.remove('banner-arch-in');
        resultsBanner.classList.remove('banner-hidden');
    }
}

// Hide results banner (during gameplay)
function hideBanner() {
    if (!resultsBanner) return;
    // Drop the arch entrance so its forwards-fill doesn't block the hide transition
    resultsBanner.classList.remove('banner-arch-in');
    resultsBanner.classList.add('banner-hidden');

    const tip = document.getElementById('heatmapTooltip');
    if (tip) tip.classList.remove('visible');
    if (heatmapTooltipTimeout) { clearTimeout(heatmapTooltipTimeout); heatmapTooltipTimeout = null; }
}

// Initialize daily timer from performanceHistory (single source of truth)
function loadDailyTimer() {
    const today = formatDateLocal(new Date());
    const todayData = performanceHistory.get(today);
    elapsedSeconds = todayData ? todayData.playTime : 0;

    loadMinutePositions();
    loadRoundMarks();
    renderActivityHeatmap();
}

function generateFibonacciMinutePositions() {
    const PHI = 1.618;
    const MAX_GAP = 4;

    // Start with first position in first 5 minutes
    const pos1 = Math.random() * 3 + 1; // random between 1 and 4 minutes

    // Initial interval between positions
    const baseInterval = Math.random() * 2 + 2; // random between 2 and 4 minutes

    // Fibonacci ratio spacing, each gap capped at MAX_GAP
    const pos2 = pos1 + Math.min(baseInterval, MAX_GAP);
    const pos3 = pos2 + Math.min(baseInterval * PHI, MAX_GAP);
    const pos4 = pos3 + Math.min(baseInterval * PHI * PHI, MAX_GAP);

    // Final marker in end phase, but gap from pos4 also capped at MAX_GAP
    const pos5raw = Math.min(Math.max(pos4 + 2, 16) + Math.random(), 17.5);
    const pos5 = Math.min(pos5raw, pos4 + MAX_GAP);

    return [pos1, pos2, pos3, pos4, pos5];
}

// Load minute positions from localStorage or generate new ones if new day
function loadMinutePositions() {
    const savedDate = localStorage.getItem("minutePositionsDate");
    const savedPositions = localStorage.getItem("minutePositions");
    const today = formatDateLocal(new Date());

    if (savedDate === today && savedPositions) {
        minutePositions = JSON.parse(savedPositions);
    } else {
        minutePositions = generateFibonacciMinutePositions();
        saveMinutePositions();
    }
}

// Save minute positions to localStorage
function saveMinutePositions() {
    const today = formatDateLocal(new Date());
    localStorage.setItem("minutePositions", JSON.stringify(minutePositions));
    localStorage.setItem("minutePositionsDate", today);
}

// Load the dashed round marks from localStorage, but only if they belong to
// today. A new day starts with a clean bar.
function loadRoundMarks() {
    const savedDate = localStorage.getItem("roundMarksDate");
    const savedMarks = localStorage.getItem("roundMarks");
    const savedSegKey = localStorage.getItem("roundMarksSegKey");
    const today = formatDateLocal(new Date());

    if (savedDate === today && savedMarks) {
        roundStopSeconds = JSON.parse(savedMarks);
        lastDashSegKey = savedSegKey || null;
    } else {
        roundStopSeconds = [];
        lastDashSegKey = null;
    }
}

// Persist the dashed round marks so they survive a page reload
function saveRoundMarks() {
    const today = formatDateLocal(new Date());
    localStorage.setItem("roundMarks", JSON.stringify(roundStopSeconds));
    localStorage.setItem("roundMarksSegKey", lastDashSegKey || "");
    localStorage.setItem("roundMarksDate", today);
}

// Solid segment color at a given fill percent (used by goal zone, etc.)
function getTimerBarSegmentColor(percent) {
    if (percent < 50) return "#57b9c6";
    if (percent < 80) return "#ef9a3d";
    return "#d83c3c";
}

// Timer bar background: solid segments, teal 0-50%, orange 50-80%, red 80-100%.
// Stops are computed relative to current fill so each segment keeps its own color.
function getTimerBarColor(percent) {
    const teal = "#57b9c6";
    const orange = "#ef9a3d";
    const red = "#d83c3c";

    if (percent <= 50) return teal;
    if (percent <= 80) {
        const tealStop = (50 / percent) * 100;
        return `linear-gradient(to right, ${teal} 0 ${tealStop}%, ${orange} ${tealStop}% 100%)`;
    }
    const tealStop = (50 / percent) * 100;
    const orangeStop = (80 / percent) * 100;
    return `linear-gradient(to right, ${teal} 0 ${tealStop}%, ${orange} ${tealStop}% ${orangeStop}%, ${red} ${orangeStop}% 100%)`;
}

// Start daily timer while game runs
function startDailyTimer() {
    if (timerInterval) return;

    timerInterval = setInterval(() => {
        elapsedSeconds++;
        updatePlayTime(elapsedSeconds);
    }, 1000);
}

// Stop daily timer when game stops
function stopDailyTimer() {
    clearInterval(timerInterval);
    timerInterval = null;
}

// Format seconds to HH:MM:SS or MM:SS
function formatTime(secs) {
    const hrs = Math.floor(secs / 3600);
    const mins = Math.floor((secs % 3600) / 60);
    const s = secs % 60;

    if (hrs > 0) {
        return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    }
    return `${String(mins).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

// Work out the current goal segment: the span between the last passed minute
// marker (or 0) and the next upcoming one. Markers are the Fibonacci positions
// within each 20-min chunk, plus the chunk edges at 0 and 20.
function getCurrentSegment() {
    return getSegmentAt(elapsedSeconds);
}

// Same as getCurrentSegment but for an arbitrary point in time. Used to
// reconstruct the segment the player was in when the round started.
function getSegmentAt(seconds) {
    const completedChunks = Math.floor(seconds / CHUNK_SECONDS);
    const chunkBaseMin = completedChunks * 20; // minutes already banked in full chunks
    const elapsedMin = seconds / 60;
    const withinChunkMin = elapsedMin - chunkBaseMin; // 0..20 inside the current chunk

    // Inner markers within this chunk, rounded, deduped and sorted, bounded by chunk edges
    const inner = [...new Set(
        minutePositions.map(p => Math.round(p)).filter(m => m > 0 && m < 20)
    )].sort((a, b) => a - b);
    const bounds = [0, ...inner, 20];

    let startInner = 0;
    let endInner = 20;
    for (let i = 0; i < bounds.length - 1; i++) {
        if (withinChunkMin >= bounds[i] && withinChunkMin < bounds[i + 1]) {
            startInner = bounds[i];
            endInner = bounds[i + 1];
            break;
        }
    }

    const span = endInner - startInner;
    const fillPercent = span > 0 ? Math.min(((withinChunkMin - startInner) / span) * 100, 100) : 0;

    return {
        startMin: startInner + chunkBaseMin,
        endMin: endInner + chunkBaseMin,
        fillPercent,
        absolutePercent: (withinChunkMin / 20) * 100 // where we sit in the 20-min session, for color
    };
}

// Render the short "next goal" segment bar. Only the current segment is shown,
// labeled with its start and end minute, filling toward the next marker.
const SEG_LABEL_ANIMS = ["seg-anim-bounce", "seg-anim-drift", "seg-anim-drift-down"];

// elapsedSeconds captured when the current round started, so the end screen can
// reconstruct the segment the player was in before they played.
let elapsedAtRoundStart = 0;

// Bumped on every render and when a new round starts, so a running slide
// transition can detect it has been superseded and bail out cleanly.
let segTransitionId = 0;

// Draw a dashed vertical line for every stored round-stop that falls inside the
// given segment. Existing marks are cleared first so this is idempotent.
function renderRoundMarks(seg, stops = roundStopSeconds) {
    timerTrack.querySelectorAll(".timer-round-mark").forEach(el => el.remove());

    const span = seg.endMin - seg.startMin;
    if (span <= 0) return;

    stops.forEach(stopSecs => {
        if (stopSecs >= elapsedSeconds) return; // never mark the current achieved time
        const stopMin = stopSecs / 60;
        if (stopMin <= seg.startMin || stopMin >= seg.endMin) return; // outside this segment
        const pct = ((stopMin - seg.startMin) / span) * 100;
        const mark = document.createElement("div");
        mark.className = "timer-round-mark";
        mark.style.left = `${pct}%`;
        timerTrack.appendChild(mark);
    });
}

// Remember where the round that just ended landed, so its dashed line shows up
// on the next round. The current stop deliberately does not draw a line yet.
function recordRoundStop() {
    roundStopSeconds.push(elapsedSeconds);
    // Keep only the most recent marks so the oldest line falls off
    if (roundStopSeconds.length > MAX_ROUND_MARKS) {
        roundStopSeconds = roundStopSeconds.slice(-MAX_ROUND_MARKS);
    }
    saveRoundMarks();
}

// Track length scales with how long the segment is, so a 1-minute goal reads
// clearly shorter than a 5-minute one. Capped so it always fits the labels.
function segmentTrackWidth(seg) {
    const span = Math.max(1, seg.endMin - seg.startMin);
    // 4-minute span matches the bar's previous fixed length (140px)
    return Math.round(Math.min(40 + span * 25, 210));
}

// Paint one segment's labels, color, fill and goal-zone into the bar. When
// fillTransition is false the fill jumps instantly (used to seed a starting state).
function paintSegment(seg, fillPercent, fillTransition) {
    timerTrack.style.height = "24px";
    timerTrack.style.width = `${segmentTrackWidth(seg)}px`;
    segStartLabel.textContent = `${seg.startMin}m`;
    segEndLabel.textContent = `${seg.endMin}m`;

    const color = getTimerBarSegmentColor(seg.absolutePercent);

    const remaining = Math.max(0, 100 - fillPercent);
    if (remaining > 0.5) {
        goalZone.style.display = "block";
        goalZone.style.left = `${fillPercent}%`;
        goalZone.style.width = `${remaining}%`;
        goalZone.style.background = color;
    } else {
        goalZone.style.display = "none";
    }

    timerFill.style.background = color;
    if (fillTransition) {
        timerFill.style.transition = "width 0.8s cubic-bezier(0.32, 0, 0.07, 1), background 0.4s ease";
        timerFill.style.width = `${fillPercent}%`;
    } else {
        timerFill.style.transition = "none";
        timerFill.style.width = `${fillPercent}%`;
        timerTrack.offsetHeight; // commit the reset before any later animation
    }
}

// ------------------ Completed-segment stack ------------------
// Every finished goal segment leaves a thin line stacked to the left of the
// current bar. Newest sits on top; once we pass MAX_STACK the oldest falls off.
const MAX_STACK = 4;

// Thinner sibling of segmentTrackWidth so a longer goal reads as a longer line.
function stackLineWidth(seg) {
    const span = Math.max(1, seg.endMin - seg.startMin);
    return Math.round(Math.min(24 + span * 6, 64));
}

// All goal segments fully completed by `seconds`, oldest first, capped to the
// most recent MAX_STACK so the stack mirrors what is on screen.
function getCompletedSegments(seconds) {
    const elapsedMin = seconds / 60;
    const inner = [...new Set(
        minutePositions.map(p => Math.round(p)).filter(m => m > 0 && m < 20)
    )].sort((a, b) => a - b);
    const bounds = [0, ...inner, 20];
    const out = [];
    const maxChunk = Math.floor(elapsedMin / 20);
    for (let c = 0; c <= maxChunk; c++) {
        const base = c * 20;
        for (let i = 0; i < bounds.length - 1; i++) {
            const endMin = base + bounds[i + 1];
            if (endMin <= elapsedMin + 1e-9) {
                out.push({
                    startMin: base + bounds[i],
                    endMin,
                    absolutePercent: (bounds[i + 1] / 20) * 100
                });
            }
        }
    }
    return out.slice(-MAX_STACK);
}

function makeStackLine(seg) {
    const line = document.createElement("div");
    line.className = "stack-line";
    line.dataset.key = `${seg.startMin}-${seg.endMin}`;
    line.style.width = `${stackLineWidth(seg)}px`;
    line.style.background = getTimerBarSegmentColor(seg.absolutePercent);
    return line;
}

// Signature of the currently stacked lines, top to bottom, so the static
// rebuild can skip work when the stack already matches.
function stackSignature() {
    return [...segStack.querySelectorAll(".stack-line:not(.falling)")]
        .map(el => el.dataset.key).join(",");
}

// Drop the oldest (bottom) line with a short fall-off animation. The line is
// pulled out of flow first so the survivors settle into place immediately.
function dropOldestStackLine() {
    const live = segStack.querySelectorAll(".stack-line:not(.falling)");
    const victim = live[live.length - 1];
    if (!victim) return;
    const pr = segStack.getBoundingClientRect();
    const r = victim.getBoundingClientRect();
    victim.classList.add("falling");
    victim.style.position = "absolute";
    victim.style.left = `${r.left - pr.left}px`;
    victim.style.top = `${r.top - pr.top}px`;
    victim.style.margin = "0";
    requestAnimationFrame(() => {
        victim.style.transition = "transform 0.5s ease-in, opacity 0.5s ease-in";
        victim.style.transform = "translateY(20px)";
        victim.style.opacity = "0";
    });
    setTimeout(() => victim.remove(), 520);
}

// Fly a freshly inserted line from the center bar into its stack slot, shrinking
// as it lands (FLIP: measure the resting slot, start it looking like the bar).
function flyStackLine(line) {
    const from = timerTrack.getBoundingClientRect();
    const to = line.getBoundingClientRect();
    if (!from.width || !to.width) return;
    const dx = from.left - to.left;
    const dy = from.top - to.top;
    const sx = from.width / to.width;
    const sy = from.height / to.height;
    line.style.transformOrigin = "top left";
    line.style.transition = "none";
    line.style.transform = `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`;
    line.style.borderRadius = "4px";
    line.offsetHeight; // commit the start state before animating
    requestAnimationFrame(() => {
        line.style.transition = "transform 0.6s cubic-bezier(0.34, 1.3, 0.64, 1), border-radius 0.6s ease";
        line.style.transform = "none";
        line.style.borderRadius = "2px";
    });
}

// Add one completed segment on top of the stack, making room first so it never
// exceeds MAX_STACK. `fly` animates it in from the center bar.
function pushStackLine(seg, fly) {
    while (segStack.querySelectorAll(".stack-line:not(.falling)").length >= MAX_STACK) {
        dropOldestStackLine(); // marks the victim .falling, so the count drops now
    }
    const line = makeStackLine(seg);
    segStack.insertBefore(line, segStack.firstChild); // newest on top
    if (fly) flyStackLine(line);
}

// Give the already-stacked lines a slight nudge so they feel alive when the bar
// re-renders. Staggered top to bottom; skips lines that are flying or falling.
function nudgeStackLines() {
    segStack.querySelectorAll(".stack-line:not(.falling)").forEach((line, i) => {
        line.classList.remove("stack-nudge");
        void line.offsetWidth; // restart the animation cleanly
        line.style.animationDelay = `${i * 250}ms`;
        line.classList.add("stack-nudge");
    });
}

// Rebuild the stack straight from elapsed time, no animation. Used on load and
// whenever a render leaves the stack out of sync (e.g. day rollover, reload).
function rebuildStackStatic() {
    const completed = getCompletedSegments(elapsedSeconds); // oldest -> newest
    const desired = completed.slice().reverse() // newest -> oldest, DOM order
        .map(s => `${s.startMin}-${s.endMin}`).join(",");
    if (desired === stackSignature()) return;
    segStack.innerHTML = "";
    completed.forEach(seg => segStack.insertBefore(makeStackLine(seg), segStack.firstChild));
}

// End-screen choreography for when the round pushed past a segment boundary:
// finish filling the old segment, slide it out left, slide the new one in from
// the right, then fill it to where the player now stands.
function animateSegmentTransition(startSeg, endSeg, prevStops) {
    const myId = segTransitionId; // already bumped by renderTimerSegment
    const isCurrent = () => myId === segTransitionId;

    // Segments completed during this round, not yet reflected in the stack
    const stacked = new Set([...segStack.querySelectorAll(".stack-line:not(.falling)")]
        .map(el => el.dataset.key));
    const newlyCompleted = getCompletedSegments(elapsedSeconds)
        .filter(s => !stacked.has(`${s.startMin}-${s.endMin}`));

    const SLIDE = 200; // px the bar travels off and on screen

    // Phase A: show the previous segment exactly as it was left, then fill it full
    timerSegment.style.transition = "none";
    timerSegment.style.transform = "translateX(0)";
    timerSegment.style.opacity = "1";
    renderRoundMarks(startSeg, prevStops);
    paintSegment(startSeg, startSeg.fillPercent, false);
    requestAnimationFrame(() => {
        if (!isCurrent()) return;
        paintSegment(startSeg, 100, true);
    });

    // Phase B: the completed segment shrinks off into the stack on the left,
    // then the bar fades out so the new segment can take its place.
    setTimeout(() => {
        if (!isCurrent()) return;
        // Fly the just-completed segment(s) into the stack from the full bar.
        // Capture the first fly before the bar starts moving so it reads as the
        // bar itself landing in the stack; extras (rare) stagger in after.
        newlyCompleted.forEach((seg, i) => {
            setTimeout(() => {
                if (!isCurrent()) return;
                pushStackLine(seg, true);
            }, i * 160);
        });
        timerSegment.style.transition = "transform 0.4s ease-in, opacity 0.25s ease-in";
        timerSegment.style.opacity = "0";
    }, 950);

    // Phase C: swap in the new segment off to the right, emptied. Round-mark
    // bookkeeping was already done synchronously in renderTimerSegment.
    setTimeout(() => {
        if (!isCurrent()) return;
        renderRoundMarks(endSeg);
        paintSegment(endSeg, 0, false);
        timerSegment.style.transition = "none";
        timerSegment.style.transform = `translateX(${SLIDE}px)`;
        timerSegment.style.opacity = "0";
        timerTrack.offsetHeight; // commit before sliding in

        // Phase D: slide the new segment in to the center
        requestAnimationFrame(() => {
            if (!isCurrent()) return;
            timerSegment.style.transition = "transform 0.45s cubic-bezier(0.34, 1.4, 0.64, 1), opacity 0.3s ease-out";
            timerSegment.style.transform = "translateX(0)";
            timerSegment.style.opacity = "1";
        });
    }, 1400);

    // Phase E: highlight the new goal label and fill toward the player's position
    setTimeout(() => {
        if (!isCurrent()) return;
        segEndLabel.classList.remove(...SEG_LABEL_ANIMS);
        void segEndLabel.offsetWidth;
        segEndLabel.classList.add("seg-target");
        segEndLabel.classList.add(SEG_LABEL_ANIMS[Math.floor(Math.random() * SEG_LABEL_ANIMS.length)]);
        paintSegment(endSeg, endSeg.fillPercent, true);
    }, 1900);
}

function renderTimerSegment(animate = false) {
    const seg = getCurrentSegment();

    // Any render supersedes a running slide transition
    segTransitionId++;
    // Reset the segment to its resting position in case a slide was interrupted
    timerSegment.style.transition = "none";
    timerSegment.style.transform = "translateX(0)";
    timerSegment.style.opacity = "1";

    // On the end screen, if the round crossed into a new segment, play the
    // finish-and-slide choreography instead of snapping straight to the new one
    if (animate) {
        const startSeg = getSegmentAt(elapsedAtRoundStart);
        const crossed = startSeg.startMin !== seg.startMin || startSeg.endMin !== seg.endMin;
        if (crossed) {
            // Keep the old segment's marks for the replay, then clear them so the
            // new segment starts fresh and any stop recorded right after survives
            const prevStops = roundStopSeconds.slice();
            const segKey = `${seg.startMin}-${seg.endMin}`;
            if (segKey !== lastDashSegKey) {
                roundStopSeconds = [];
                lastDashSegKey = segKey;
                saveRoundMarks();
            }
            animateSegmentTransition(startSeg, seg, prevStops);
            return;
        }
    }

    // Whenever the visible segment changes, drop any previous round marks so
    // each fresh segment starts clean
    const segKey = `${seg.startMin}-${seg.endMin}`;
    if (segKey !== lastDashSegKey) {
        roundStopSeconds = [];
        lastDashSegKey = segKey;
        saveRoundMarks();
    }
    renderRoundMarks(seg);

    // Keep the completed-segment stack in sync (load, reload, day rollover, or
    // an end screen that did not cross a boundary). Crossings animate instead.
    rebuildStackStatic();

    // Nudge the stacked lines so they feel alive, but only here where no new
    // bar is being added (a crossing returns above and flies one in instead).
    setTimeout(nudgeStackLines, 300);

    // Expand the bar to full height and size its length to the segment span
    timerTrack.style.height = "24px";
    timerTrack.style.width = `${segmentTrackWidth(seg)}px`;

    segStartLabel.textContent = `${seg.startMin}m`;
    segEndLabel.textContent = `${seg.endMin}m`;

    // Color still reflects how deep into the 20-min session the player is
    const color = getTimerBarSegmentColor(seg.absolutePercent);

    // Highlight the upcoming goal number and give it a randomly chosen motion
    segEndLabel.classList.remove(...SEG_LABEL_ANIMS);
    void segEndLabel.offsetWidth; // restart the animation cleanly
    segEndLabel.classList.add("seg-target");
    segEndLabel.classList.add(SEG_LABEL_ANIMS[Math.floor(Math.random() * SEG_LABEL_ANIMS.length)]);

    // Flash the remaining part of the segment (from the fill to the next marker)
    const remaining = Math.max(0, 100 - seg.fillPercent);
    if (remaining > 0.5) {
        goalZone.style.display = "block";
        goalZone.style.left = `${seg.fillPercent}%`;
        goalZone.style.width = `${remaining}%`;
        goalZone.style.background = color;
    } else {
        goalZone.style.display = "none";
    }

    if (animate) {
        // Reset to empty so the player visibly fills toward the next marker
        timerFill.style.transition = "none";
        timerFill.style.width = "0%";
        timerFill.style.background = color;
        timerTrack.offsetHeight; // force reflow before animating
        requestAnimationFrame(() => {
            timerFill.style.transition = "width 0.8s cubic-bezier(0.32, 0, 0.07, 1), background 0.4s ease";
            timerFill.style.width = `${seg.fillPercent}%`;
        });
    } else {
        timerFill.style.transition = "width 0.3s linear, background 0.3s ease";
        timerFill.style.width = `${seg.fillPercent}%`;
        timerFill.style.background = color;
    }
}

// ------------------ UI ------------------

const grid = document.getElementById("grid");
const nBackButtons = document.querySelectorAll(".n-back-btn");
const startBtn = document.getElementById("startBtn");
const stopBtn = document.getElementById("stopBtn");
const matchBtn = document.getElementById("matchBtn");
const roundDisplay = document.getElementById("roundDisplay");
const timerFill = document.getElementById("timerFill");
const timerProgress = document.getElementById("timerProgress");
const timerTrack = document.getElementById("timerTrack");
const timerSegment = document.getElementById("timerSegment");
const segStack = document.getElementById("segStack");
const goalZone = document.getElementById("goalZone");
const segStartLabel = document.getElementById("segStartLabel");
const segEndLabel = document.getElementById("segEndLabel");
const resultsBanner = document.getElementById("resultsBanner");
const bannerStats = document.getElementById("bannerStats");
const bannerHeatmap = document.getElementById("bannerHeatmap");
const showColorsBtn = document.getElementById("showColorsBtn");
const extraColorsContainer = document.getElementById("extraColorsContainer");
const doubleSpeedBtn = document.getElementById("doubleSpeedBtn");
const roundProgressContainer = document.getElementById("roundProgressContainer");
const roundProgressCircle = document.getElementById("roundProgressCircle");
const timerWrapper = document.getElementById("timerWrapper");



// ------------------ Level Unlocking System ------------------

let highestUnlockedLevel = 2; // default: levels 1 and 2 are unlocked
const UNLOCK_THRESHOLD = 80; // 80% accuracy needed to unlock next level
const UNLOCK_MIN_ROUNDS = 20; // minimum rounds required to qualify for unlock
const MASTERY_REQUIRED_COUNT = 3; // qualifying games needed before a level is considered mastered

// Load highest unlocked level from localStorage
function loadUnlockedLevel() {
    try {
        const saved = localStorage.getItem("highestUnlockedLevel");
        if (saved) {
            highestUnlockedLevel = parseInt(saved);
        }
    } catch (e) {
        console.error("Failed to load unlocked level:", e);
        highestUnlockedLevel = 2;
    }
}

// Save highest unlocked level to localStorage
function saveUnlockedLevel() {
    try {
        localStorage.setItem("highestUnlockedLevel", highestUnlockedLevel.toString());
    } catch (e) {
        console.error("Failed to save unlocked level:", e);
    }
}

// Check if a level is locked
function isLevelLocked(level) {
    return level > highestUnlockedLevel;
}

// Try to unlock next level (called after a game ends)
function checkAndUnlockNextLevel(nLevel, accuracy, roundsPlayed, colorLoad) {
    // Only check if playing at the highest unlocked level
    // AND player completed enough rounds for a meaningful accuracy
    // AND the average unique color load was above 80% of the maximum for this n level
    if (nLevel === highestUnlockedLevel && accuracy >= UNLOCK_THRESHOLD && roundsPlayed >= UNLOCK_MIN_ROUNDS && colorLoad * 100 >= UNLOCK_THRESHOLD) {
        // Unlock next level (max 6)
        if (highestUnlockedLevel < 6) {
            highestUnlockedLevel++;
            saveUnlockedLevel();
            console.log(`Unlocked level ${highestUnlockedLevel}! (${roundsPlayed} rounds at ${accuracy}%)`);

            // Animate the newly unlocked button
            animateUnlockedButton(highestUnlockedLevel);

            return true; // level was unlocked
        }
    }
    return false; // no unlock
}

// ------------------ Level Mastery System ------------------

// A level is mastered when the player completes MASTERY_REQUIRED_COUNT qualifying games:
// accuracy >= UNLOCK_THRESHOLD, played TOTAL_ROUNDS, color load >= UNLOCK_THRESHOLD
// masteredLevels maps nLevel (number) => qualifying game count (number)
let masteredLevels = new Map();

function loadMasteredLevels() {
    try {
        const saved = localStorage.getItem("masteredLevels");
        if (saved) {
            const parsed = JSON.parse(saved);
            // New format: plain object { "2": 3, "3": 1 }
            // Old format (array of levels) is ignored and cleared so users restart progress
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                masteredLevels = new Map(
                    Object.entries(parsed).map(([k, v]) => [parseInt(k, 10), v])
                );
            } else {
                masteredLevels = new Map();
                localStorage.removeItem("masteredLevels");
            }
        }
    } catch (e) {
        console.error("Failed to load mastered levels or init phase:", e);
        masteredLevels = new Map();
    }
}

function saveMasteredLevels() {
    try {
        localStorage.setItem("masteredLevels", JSON.stringify(Object.fromEntries(masteredLevels)));
    } catch (e) {
        console.error("Failed to save mastered levels:", e);
    }
}

function checkAndAwardMastery(nLevel, accuracy, roundsPlayed, colorLoad) {
    if (accuracy >= UNLOCK_THRESHOLD && roundsPlayed >= TOTAL_ROUNDS && colorLoad * 100 >= UNLOCK_THRESHOLD) {
        const currentCount = masteredLevels.get(nLevel) || 0;
        if (currentCount >= MASTERY_REQUIRED_COUNT) {
            return false; // already mastered
        }
        const newCount = currentCount + 1;
        masteredLevels.set(nLevel, newCount);
        saveMasteredLevels();
        console.log(`Mastery progress level ${nLevel}: ${newCount}/${MASTERY_REQUIRED_COUNT} (${roundsPlayed} rounds at ${accuracy}%, load ${Math.round(colorLoad * 100)}%)`);
        if (newCount >= MASTERY_REQUIRED_COUNT) {
            console.log(`Mastered level ${nLevel}!`);
            return true;
        }
    }
    return false;
}

function isLevelMastered(level) {
    return (masteredLevels.get(level) || 0) >= MASTERY_REQUIRED_COUNT;
}

// Animate button when unlocked
function animateUnlockedButton(level) {
    const btn = document.querySelector(`.n-back-btn[data-n="${level}"]`);
    if (btn) {
        setTimeout(() => {
            btn.classList.add("unlock-animate");
            btn.addEventListener("animationend", () => {
                btn.classList.remove("unlock-animate");
            }, { once: true });
        }, 250);
    }
}

// Locked level popup
const lockedPopup = document.getElementById("lockedPopup");
let lockedPopupTimeout = null;

function showLockedPopup(buttonEl) {
    // Clear any existing timeout
    if (lockedPopupTimeout) {
        clearTimeout(lockedPopupTimeout);
    }

    // Position popup above the clicked button
    const btnRect = buttonEl.getBoundingClientRect();
    const containerRect = document.getElementById("nBackButtons").getBoundingClientRect();
    const leftOffset = btnRect.left - containerRect.left + btnRect.width / 2;
    lockedPopup.style.left = `${leftOffset}px`;

    // Show the popup
    lockedPopup.classList.add("visible");

    lockedPopupTimeout = setTimeout(() => {
        lockedPopup.classList.remove("visible");
    }, 1618);
}

// Update button appearance
function updateNBackButtons() {
    nBackButtons.forEach(btn => {
        const nValue = parseInt(btn.dataset.n);
        const isSelected = nValue === n;
        const locked = isLevelLocked(nValue);
        const mastered = isLevelMastered(nValue);

        // Get or create text element
        let textEl = btn.querySelector('.n-back-btn-text');
        if (!textEl) {
            textEl = document.createElement('span');
            textEl.className = 'n-back-btn-text';
            btn.appendChild(textEl);
        }

        // Get or create mastery ribbon element
        let ribbon = btn.querySelector('.mastery-ribbon');
        if (!ribbon) {
            ribbon = document.createElement('div');
            ribbon.className = 'mastery-ribbon hidden';
            btn.appendChild(ribbon);
        }

        // Apply or remove locked class
        if (locked) {
            btn.classList.add("locked");
        } else {
            btn.classList.remove("locked");
        }

        if (isRunning) {
            // During gameplay
            btn.classList.add("playing");

            if (isSelected) {
                // Selected button: keep large with text during gameplay
                btn.classList.add("large");
                textEl.textContent = `${nValue}-back`;
                btn.style.fontSize = "16px";
                // Show ribbon on selected button if mastered
                if (mastered) {
                    ribbon.classList.remove("hidden");
                } else {
                    ribbon.classList.add("hidden");
                }
            } else {
                // Other buttons: animate to very small with no text
                btn.classList.remove("large");
                textEl.textContent = "";
                btn.style.fontSize = "0";
                // Hide ribbon on minimized buttons during gameplay
                ribbon.classList.add("hidden");
            }
        } else {
            // Not playing
            btn.classList.remove("playing");

            if (isSelected) {
                // Selected button: large with full text
                btn.classList.add("large");
                textEl.textContent = `${nValue}-back`;
                btn.style.fontSize = "16px";
            } else {
                // Other buttons: small with number
                btn.classList.remove("large");
                textEl.textContent = nValue;
                btn.style.fontSize = "11px";
            }

            // Show ribbon on all mastered unlocked buttons when not playing
            if (mastered && !locked) {
                ribbon.classList.remove("hidden");
            } else {
                ribbon.classList.add("hidden");
            }
        }
    });
}

// Handle n-back button clicks
function setupNBackButtons() {
    nBackButtons.forEach(btn => {
        btn.addEventListener("click", () => {
            if (isRunning) return; // can't change during gameplay

            const newN = parseInt(btn.dataset.n);

            // early exit if nothing has changed
            if (n == newN) return;

            // Check if level is locked
            if (isLevelLocked(newN)) {
                showLockedPopup(btn);
                return;
            }

            // Save current N profile before switching to new level
            saveNBackProfile(n);
            nbackEngine = null;

            // Update global n variable and persist
            n = newN;
            localStorage.setItem("selectedN", n.toString());

            // Update button appearance
            updateNBackButtons();

            // Update stats display to reflect reset
            updateStatsDisplay();

            console.log(`N-back level changed to ${newN}-back. Game reset.`);
        });
    });
}

// ------------------ Grid Setup ------------------

function createGrid() {
    grid.innerHTML = "";

    // Create background grid (always visible grey cells)
    for (let i = 0; i < 9; i++) {
        const bgCell = document.createElement("div");
        bgCell.classList.add("bg-cell");

        grid.appendChild(bgCell);
    }

    // Create overlay grid for colored cells
    const overlayGrid = document.createElement("div");
    overlayGrid.id = "overlay-grid";

    for (let i = 0; i < 9; i++) {
        const cell = document.createElement("div");
        cell.classList.add("cell");

        overlayGrid.appendChild(cell);
    }

    grid.appendChild(overlayGrid);
}

// Check if deactivated cells form a straight line of 3 (horizontal or vertical)
function hasThreeInLine(cells) {
    if (cells.length < 3) return false;

    const cellSet = new Set(cells);

    // Horizontal lines: rows 0, 1, 2
    const rows = [[0, 1, 2], [3, 4, 5], [6, 7, 8]];
    // Vertical lines: columns 0, 1, 2
    const cols = [[0, 3, 6], [1, 4, 7], [2, 5, 8]];

    const lines = [...rows, ...cols];

    for (const line of lines) {
        if (line.every(idx => cellSet.has(idx))) {
            return true;
        }
    }
    return false;
}

// Get max hidden cells allowed based on current memory load color
// green (easy) = max 1, orange (medium) = max 2, red (hard) = max 3
function getMaxHiddenCells() {
    if (!nbackEngine) return 1;
    const wm = nbackEngine.getStats().workingMemory;
    const range = wm.maxUniqueColors - wm.minUniqueColors;
    const loadPercent = range > 0 ? (wm.currentLoad - wm.minUniqueColors) / range : 1;

    if (loadPercent <= 0.33) return 1;  // green
    if (loadPercent <= 0.66) return 2;  // orange
    return 3;                            // red
}

// Select random cells to deactivate, capped by memory load difficulty
function selectDeactivatedCells() {
    const numToDeactivate = Math.floor(Math.random() * (getMaxHiddenCells() + 1)); // 0, 1, 2, or 3
    const allIndices = [0, 1, 2, 3, 4, 5, 6, 7, 8];

    let attempts = 0;
    const maxAttempts = 20;

    while (attempts < maxAttempts) {
        // Shuffle and pick first N
        for (let i = allIndices.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [allIndices[i], allIndices[j]] = [allIndices[j], allIndices[i]];
        }

        const selected = allIndices.slice(0, numToDeactivate);

        // Accept if no 3 in a line constraint violated
        if (!hasThreeInLine(selected)) {
            return selected;
        }

        attempts++;
    }

    // Fallback: return empty (no deactivated cells) if we cant find valid config
    return [];
}

// Apply deactivated cells visually (make them invisible)
function applyDeactivatedCells() {
    const bgCells = document.querySelectorAll(".bg-cell");
    const overlayCells = document.querySelectorAll("#overlay-grid .cell");

    // First reset all cells to active state
    bgCells.forEach(cell => cell.classList.remove("deactivated"));
    overlayCells.forEach(cell => cell.classList.remove("deactivated"));

    // Then deactivate selected cells
    deactivatedCells.forEach(index => {
        if (bgCells[index]) {
            bgCells[index].classList.add("deactivated");
        }
        if (overlayCells[index]) {
            overlayCells[index].classList.add("deactivated");
        }
    });

    // Show a 1px grid outline whenever outer cells are hidden so the
    // overall boundary stays clear to the player (center index 4 does not affect outer edge)
    const hasOuterHidden = deactivatedCells.some(idx => idx !== 4);
    document.getElementById("grid").classList.toggle("grid-outlined", hasOuterHidden);
}

// Convert deactivated cell indices to position objects for nbackEngine.js
function getExcludedPositions() {
    return deactivatedCells.map(index => ({
        row: Math.floor(index / 3),
        col: index % 3
    }));
}

// Load last activity timestamp from localStorage
function loadLastActivityTimestamp() {
    try {
        const saved = localStorage.getItem("lastActivityTimestamp");
        if (saved) {
            lastActivityTimestamp = parseInt(saved);
        }
    } catch (e) {
        console.error("Failed to load last activity timestamp:", e);
    }
}

// Save last activity timestamp to localStorage
function saveLastActivityTimestamp() {
    try {
        lastActivityTimestamp = Date.now();
        localStorage.setItem("lastActivityTimestamp", lastActivityTimestamp.toString());
    } catch (e) {
        console.error("Failed to save last activity timestamp:", e);
    }
}

// Check if player was away for more than 10 minutes
function wasPlayerAwayTooLong() {
    if (!lastActivityTimestamp) return true; // first time playing, treat as away
    const timeSinceLastActivity = Date.now() - lastActivityTimestamp;
    return timeSinceLastActivity > AWAY_THRESHOLD;
}

// Get total play time including current game
function getTotalPlayTime() {
    let total = accumulatedPlayTime;
    if (currentGameStartTime && isRunning) {
        total += Date.now() - currentGameStartTime;
    }
    return total;
}

// Activate cell hiding with a new random layout
function activateCellHiding() {
    cellHidingActive = true;
    deactivatedCells = selectDeactivatedCells();
    applyDeactivatedCells();
    layoutPlayTimeStart = getTotalPlayTime(); // use play time, not real time

    // Tell the nback engine which positions to exclude
    if (nbackEngine) {
        nbackEngine.setExcludedPositions(getExcludedPositions());
    }

    console.log(`Cell hiding activated: ${deactivatedCells.length} cells hidden for ${Math.round(LAYOUT_DURATION / 1000)}s of play time`);
}

// Deactivate cell hiding (show full grid)
function deactivateCellHiding() {
    cellHidingActive = false;
    deactivatedCells = [];
    applyDeactivatedCells();

    // Tell the nback engine no positions are excluded
    if (nbackEngine) {
        nbackEngine.setExcludedPositions([]);
    }
}

createGrid();
loadLastActivityTimestamp();
loadCellHidingState();
loadUnlockedLevel();
loadMasteredLevels();

// Show banner with heatmap on page load
showBanner(false);

// Start the start button animation on page load
setTimeout(() => {
    startBtn.classList.add("animate");
}, 1618);

// Load saved N-back level preference
const savedN = localStorage.getItem("selectedN");
if (savedN) {
    const parsedN = parseInt(savedN);
    // Make sure saved level is not locked
    if (isLevelLocked(parsedN)) {
        n = 1; // Reset to level 1 if saved level is now locked
    } else {
        n = parsedN;
    }
} else {
    n = 1; // Default to 1-back for first time users
}

// Engine is loaded lazily in startGame() via loadNBackProfile(n)
nbackEngine = null;

// Load trial history and initialize performance tracking
loadTrialHistory();
loadPerformanceHistory();
loadRecentInsights();
initPendingPerformance();
loadDailyTimer();

// Setup n-back buttons
setupNBackButtons();
updateNBackButtons();

// Initialize stats display
updateStatsDisplay();

// Initialize the goal segment bar with the current value on page load
renderTimerSegment(false);

function getPlayableCells() {
    const overlayGrid = document.getElementById("overlay-grid");
    return Array.from(overlayGrid.querySelectorAll(".cell"));
}

// ------------------ Game Logic ------------------

function nextStimulus() {
    // Safety check: only generate cells if game is running
    if (!isRunning) {
        return;
    }

    // Record non-response to previous stimulus (if applicable)
    if (nbackEngine && index > 0 && index > n && !roundLocked) {
        // User did not click, so this is a non-response
        const reactionTime = reactionTimer.recordNonResponse();
        const { lastTrial, wasMatch } = getLastTrialInfo();
        const correct = !wasMatch; // not clicking on non-match is correct

        // Pass wasMatch to onUserResponse (it no longer computes it internally)
        nbackEngine.onUserResponse(false, wasMatch, reactionTime);

        // Update the trial in trialHistory with response data
        updateLastTrialWithResponse(wasMatch, false, correct, reactionTime);

        // Update daily progress tracking
        updateDailyProgress({
            n: nbackEngine.getCurrentN(),
            wasMatch: wasMatch,
            userClicked: false,
            currentLoad: lastTrial ? lastTrial.currentLoad : 0
        });

        // Break streak if user missed a match
        if (wasMatch) {
            currentStreak = 0;
        }
    }

    // Now unlock for the current round
    roundLocked = false;
    falsePositiveLocked = false;

    // Start timing for this new trial
    reactionTimer.startTrial();

    clearGrid();
    resetAllCells(); // thorough reset for mobile rendering glitches

    // Use nback engine to generate next tile
    const tile = nbackEngine.generateNextTile();

    // Convert color name to hex
    const color = COLOR_NAME_TO_HEX[tile.color];

    // Convert grid position to cell index (row * 3 + col)
    const cellIndex = tile.position.row * 3 + tile.position.col;

    // Store currentTile for later response handling
    nbackEngine.currentTile = tile;

    // Add trial to history
    // This tracks all trials across rounds with round boundary detection
    addTrialToHistory(tile, n);

    // Check if this is a match (only considers trials within current round)
    const actualIsMatch = isActualMatchInRound(tile.color, n);

    const cells = getPlayableCells();
    const randomCell = cells[cellIndex];

    // Find the corresponding background cell
    const overlayGrid = document.getElementById("overlay-grid");
    const actualCellIndex = Array.from(overlayGrid.children).indexOf(randomCell);
    const bgCells = Array.from(document.querySelectorAll(".bg-cell"));
    currentBgCell = bgCells[actualCellIndex];
    currentCellIndex = actualCellIndex;

    randomCell.style.background = color;
    randomCell.style.outline = "1px solid rgba(0, 0, 0, 0.15)";
    randomCell.classList.add("cell-colored");

    // Place the tile at a slight random tilt so it doesn't look so rigidly centered.
    // Driven by a CSS var so the tilt is preserved through the squish animation.
    // Transition is suppressed so the tile is placed at its angle instantly.
    const tilt = (Math.random() * 2 - 1) * 2; // -2 to 2 degrees
    randomCell.style.transition = "none";
    randomCell.style.setProperty("--tilt", `${tilt.toFixed(2)}deg`);
    randomCell.style.transform = "rotate(var(--tilt))";
    void randomCell.offsetWidth; // commit the transform immediately
    randomCell.style.transition = "";

    currentActiveCell = randomCell;

    // Appear animation. The tile has its full color from the first frame.
    // The last few tiles the player sees use a different appear to hint that
    // the round is ending. rounds has not been counted up yet, so this tile is
    // number rounds + 1.
    const appearMs = tileAppear(randomCell, rounds + 1);
    const animOverhead = appearMs + TILE_DISAPPEAR_MS;
    tileAnimOverheadMs = animOverhead;
    coloredCellVisible = true;

    index++;
    rounds++;

    // Track if this is a target (match) for accuracy calculation
    if (index > n && actualIsMatch) {
        totalTargets++;
    }

    // Clear any existing timeout
    if (hideTimeout) {
        clearTimeout(hideTimeout);
    }

    const displayTime = IS_LOCAL_HOST ? getAdaptiveDisplayTime() / speedMultiplier : getAdaptiveDisplayTime();

    // The tile first plays its appear animation, then stays at full size for
    // the whole display time, then fades out. So it is hidden appearMs after
    // the display time would end, and the onset of the next tile is unchanged.
    const hideAfter = displayTime + appearMs;

    hideTimeout = setTimeout(() => {
        // Double check game is still running before hiding
        if (!isRunning) {
            return;
        }
        const clearTile = () => {
            randomCell.style.background = "transparent";
            randomCell.style.outline = "none";
            randomCell.style.transform = "";
            randomCell.style.removeProperty("--tilt");
            randomCell.classList.remove("cell-colored");
        };
        coloredCellVisible = false;

        tileDisappear(randomCell, clearTile);

        const baseInterval = IS_LOCAL_HOST ? getAdaptiveInterval() / speedMultiplier : getAdaptiveInterval();
        const interval = baseInterval + animOverhead - EMPTY_GRID_TRIM_MS;
        const remainingUntilNext = interval - hideAfter;

        // Empty grid transition: a wave spreads out from the tile just shown and
        // passes over all other cells. Timed as a share of the gap so it scales
        // with speed. The bg cell of the tile just shown is the wave source and
        // stays put, so all click feedback on it (squish, headshake, missed match
        // shake) behaves exactly as without this.
        scheduleWave(currentCellIndex, baseInterval - hideAfter);

        // If user missed a match, schedule headshake on bg cell to finish before next stimulus
        if (actualIsMatch && index > n && !roundLocked) {
            const savedBgCell = currentBgCell;
            // The shake lasts 500ms and ends MISSED_SHAKE_GAP_MS before the next
            // tile, so there is a short calm moment before the new tile appears
            const shakeDelay = Math.max(0, remainingUntilNext - 500 - MISSED_SHAKE_GAP_MS);
            missedShakeTimerId = setTimeout(() => {
                missedShakeTimerId = null;
                if (savedBgCell && isRunning) {
                    missedShakeActive = true;
                    savedBgCell.classList.add("head-shake");
                    showFeedbackOutline(savedBgCell, true);
                    savedBgCell.addEventListener("animationend", function handler() {
                        missedShakeActive = false;
                        savedBgCell.classList.remove("head-shake");
                        savedBgCell.removeEventListener("animationend", handler);
                    });
                }
            }, shakeDelay);
        }
    }, hideAfter);

    updateRoundDisplay();
    updateStatsDisplay();

    // Live update history if it's showing
    if (IS_LOCAL_HOST && historyShowing) {
        updateHistoryDisplay();
    }

    // Autopilot: automatically click when there's a match
    if (IS_LOCAL_HOST && autopilotEnabled && nbackEngine && index > n) {
        if (actualIsMatch) {
            // Wait a short random time (100-300ms) to simulate human reaction
            const reactionDelay = Math.random() * 200 + 400;
            setTimeout(() => {
                if (isRunning && !roundLocked) {
                    handleMatch();
                }
            }, reactionDelay);
        }
    }

    // Live update graph if it's showing
    if (IS_LOCAL_HOST && graphShowing) {
        updateGraphDisplay();
    }

    // Monitor performance and end if sustained poor performance detected
    // Uses SPRT (Sequential Probability Ratio Test) from the engine, with fallback to error count check
    if (nbackEngine && rounds >= 10) {
        if (nbackEngine.shouldStopSession()) {
            stopGame(true);
            return;
        }
        if (nbackEngine.shouldStopForErrors(getRecentTrialsInRound(20))) {
            stopGame(true);
            return;
        }
    }

    // Always end game after 40 trials regardless of performance
    if (rounds >= 40) {
        stopGame(true);
    }
}

// Appear and disappear of the colored tile, through the Web Animations API.
// They animate the full transform with the tile's tilt built in, not the
// separate scale and translate properties: Safari on iOS runs plain transform
// animations smoothly on its compositor, while the separate properties could
// lose their first frames there, which made the short squish look like a pop.
// Each overlay cell also keeps its own layer ready (will change transform in
// index.html), so no frame is lost setting it up when a tile appears.
// The tile starts at the usual onset, plays its appear animation, then stays at
// full size without animation for the whole display time, and fades out after
// that. Onsets (and so the rhythm of tiles) are unchanged; only the tile is
// visible a little longer in total.

// Land (every tile): arrives slightly squashed, wide and flat, and springs
// into its shape like a block landing. tilt is the tile's own slight rotation.
const TILE_APPEAR_LAND = {
    ms: 180,
    frames: tilt => [
        { transform: `rotate(${tilt}) scale(1.16, 0.78)` },
        { transform: `rotate(${tilt}) scale(0.95, 1.07)`, offset: 0.5 },
        { transform: `rotate(${tilt}) scale(1.02, 0.98)`, offset: 0.78 },
        { transform: `rotate(${tilt}) scale(1, 1)` }
    ],
    easing: "ease-out"
};

// Drop in (last tiles of the round): lands from slightly above while growing
// in, as if set down onto the cell. The drop is applied before the tilt so it
// always falls straight down.
const TILE_APPEAR_DROP = {
    ms: 180,
    frames: tilt => [
        { transform: `translateY(-14px) rotate(${tilt}) scale(0.92)` },
        { transform: `translateY(0px) rotate(${tilt}) scale(1)` }
    ],
    easing: "cubic-bezier(0.2, 0.7, 0.3, 1)"
};

// How many of the last tiles the player sees use the drop in. Placing tile
// number TOTAL_ROUNDS ends the game right away, so the last tile actually
// shown is number TOTAL_ROUNDS minus 1.
const TILE_DROP_LAST_COUNT = 5;

const TILE_DISAPPEAR_MS = 60; // quick shrink and fade once its time is up
const TILE_DISAPPEAR_TO = 0.85;

// The tile's own slight tilt as a CSS angle (set when it is placed)
function tileTilt(cell) {
    return (cell.style.getPropertyValue("--tilt") || "0deg").trim() || "0deg";
}

// Plays the appear for tile number tileNumber (1 based) and returns its length
// in ms, so the caller can keep the full display time at full size
function tileAppear(cell, tileNumber) {
    const lastShown = TOTAL_ROUNDS - 1;
    const isLastTiles = tileNumber > lastShown - TILE_DROP_LAST_COUNT && tileNumber <= lastShown;
    const style = isLastTiles ? TILE_APPEAR_DROP : TILE_APPEAR_LAND;
    if (!cell || typeof cell.animate !== "function") return 0;
    cell.animate(style.frames(tileTilt(cell)), { duration: style.ms, easing: style.easing });
    return style.ms;
}

function tileDisappear(cell, done) {
    if (!cell || typeof cell.animate !== "function") {
        done();
        return;
    }
    const tilt = tileTilt(cell);
    const anim = cell.animate([
        { transform: `rotate(${tilt}) scale(1)`, opacity: 1 },
        { transform: `rotate(${tilt}) scale(${TILE_DISAPPEAR_TO})`, opacity: 0 }
    ], { duration: TILE_DISAPPEAR_MS, easing: "ease-in", fill: "forwards" });
    cell._hideAnim = anim;
    anim.onfinish = () => {
        // Only clear if this is still the running disappear (the grid may have
        // been reset for the next stimulus in the meantime)
        if (cell._hideAnim !== anim) return;
        cell._hideAnim = null;
        done();
        anim.cancel(); // drop the faded state, the cell is now empty anyway
    };
}

// Stop a running disappear without clearing (used when the grid resets)
function cancelTileDisappear(cell) {
    if (cell && cell._hideAnim) {
        const anim = cell._hideAnim;
        cell._hideAnim = null;
        anim.cancel();
    }
}

// Thin outline on a bg cell when its feedback starts: fully visible for
// OUTLINE_VISIBLE_MS, then it fades out over OUTLINE_FADE_MS (see the feedback
// outline classes in index.html). The same short time for every kind of
// feedback, independent of how long the squish or shake runs. A correct click
// gets a dark solid line; a wrong click or a missed match (dotted true) gets a
// dotted line in the page background color. Clicking again restarts it.
const OUTLINE_VISIBLE_MS = 150;
const OUTLINE_FADE_MS = 180; // must match the outline color transition in index.html

function showFeedbackOutline(cell, dotted = false) {
    if (!cell) return;
    clearTimeout(cell._outlineTimer);
    clearTimeout(cell._outlineStyleTimer);
    cell.classList.toggle("outline-dotted", dotted);
    cell.classList.add("feedback-outline");
    cell._outlineTimer = setTimeout(() => {
        cell.classList.remove("feedback-outline");
        // Keep the dotted style until the fade out is over
        if (dotted) {
            cell._outlineStyleTimer = setTimeout(() => {
                cell.classList.remove("outline-dotted");
            }, OUTLINE_FADE_MS);
        }
    }, OUTLINE_VISIBLE_MS);
}

function clearGrid() {
    const overlayGrid = document.getElementById("overlay-grid");
    overlayGrid.querySelectorAll(".cell").forEach(cell => {
        cancelTileDisappear(cell);
        cell.style.background = "transparent";
        cell.style.outline = "none";
        cell.classList.remove("squish-right", "squish-left", "head-shake", "cell-colored");
    });

    // Clear background cell animations
    document.querySelectorAll(".bg-cell").forEach(cell => {
        clearTimeout(cell._outlineTimer);
        clearTimeout(cell._outlineStyleTimer);
        cell.classList.remove("squish-right", "squish-left", "head-shake", "feedback-outline", "outline-dotted");
    });

    currentActiveCell = null;
    currentBgCell = null;
    coloredCellVisible = false;
    missedShakeActive = false;

    if (missedShakeTimerId) {
        clearTimeout(missedShakeTimerId);
        missedShakeTimerId = null;
    }

    if (hideTimeout) {
        clearTimeout(hideTimeout);
        hideTimeout = null;
    }

    cancelWave();
}

// Wave Transition
// Between stimuli a wave runs out from the cell of the tile just shown: each
// other bg cell rocks in 3D (the waveTilt keyframes in index.html), starting
// later the farther it is from the source. JS only sets per cell CSS variables
// (delay, tilt axis, angles, push back) and adds the wave class; the motion
// itself is CSS.
// Randomness comes in two layers so no two waves look alike: each wave draws
// its own overall strength and tempo, and on top of that every cell varies its
// tilt, swing back, tilt axis, start and speed.
// The source cell stays still, so all click feedback on it (squish, headshake,
// press pop, missed match shake) behaves as before.

const WAVE_START = 0.075; // share of the gap to wait after the colored tile is gone
const WAVE_START_EXTRA_MS = 100; // fixed extra wait on top, before the wave starts
const WAVE_PERSPECTIVE = 7.5; // viewing distance in cell sizes (larger is flatter)
const WAVE_EDGE_INSET = 0.6; // px each animated cell stays inside its slot, keeps the gaps open

const WAVE_TILT = -20; // main tilt in degrees (negative tips the outer edge up first)
const WAVE_REBOUND = 10; // swing back in degrees
const WAVE_DURATION = 0.35; // share of the gap one cell takes to rock
const WAVE_STEP = 0.14; // share of the gap the wave needs per cell of distance

// Per wave randomness (one draw for the whole wave)
const WAVE_VARY_TILT = 0.25; // overall tilt strength of the wave varies by up to this share
const WAVE_VARY_SPEED = 0.15; // overall tempo (spread and rocking speed) varies by up to this share

// Per cell randomness (on top of the per wave draw)
const WAVE_JITTER_ANGLE = 0.3; // tilt varies by up to this share
const WAVE_JITTER_REBOUND = 0.3; // swing back varies by up to this share, on its own
const WAVE_JITTER_AXIS = 15; // tilt axis turns by up to this many degrees
const WAVE_JITTER_DELAY = 0.3; // distance based delay varies by up to this share
const WAVE_JITTER_START = 0.04; // extra start offset of up to this share of the gap
const WAVE_JITTER_DUR = 0.25; // rocking duration varies by up to this share
const WAVE_LATEST_END = 0.92; // every cell is done by this share of the gap, before the next tile

// Random factor between 1 minus spread and 1 plus spread
function waveJitter(spread) {
    return 1 + (Math.random() * 2 - 1) * spread;
}

function scheduleWave(sourceIdx, gapMs) {
    cancelWave();
    if (gapMs < 300) return;

    // Start shortly after the colored tile is gone, plus a fixed extra wait
    waveTimerId = setTimeout(() => {
        waveTimerId = null;
        if (!isRunning || coloredCellVisible) return;
        playWave(sourceIdx, gapMs);
    }, gapMs * WAVE_START + WAVE_START_EXTRA_MS);
}

function cancelWave() {
    if (waveTimerId) {
        clearTimeout(waveTimerId);
        waveTimerId = null;
    }
    document.querySelectorAll(".bg-cell.wave-tilt").forEach(cell => cell.classList.remove("wave-tilt"));
}

function playWave(sourceIdx, gapMs) {
    const bgCells = Array.from(document.querySelectorAll(".bg-cell"));
    if (bgCells.length !== 9 || sourceIdx == null || sourceIdx < 0 || sourceIdx > 8) return;

    const srcC = sourceIdx % 3;
    const srcR = Math.floor(sourceIdx / 3);
    const cellSize = bgCells[sourceIdx].offsetWidth || 100;
    const persp = Math.round(cellSize * WAVE_PERSPECTIVE);
    const sinDeg = deg => Math.sin(Math.abs(deg) * Math.PI / 180);

    // One draw for the whole wave: overall strength and tempo
    const waveTilt = waveJitter(WAVE_VARY_TILT);
    const waveTempo = waveJitter(WAVE_VARY_SPEED);

    bgCells.forEach((cell, idx) => {
        if (idx === sourceIdx) return;

        const dc = (idx % 3) - srcC;
        const dr = Math.floor(idx / 3) - srcR;
        const dist = Math.hypot(dc, dr);

        // Direction the wave travels through this cell, turned a little at
        // random so cells rock slightly off line
        const turn = (Math.random() * 2 - 1) * WAVE_JITTER_AXIS * Math.PI / 180;
        const ux0 = dc / dist;
        const uy0 = dr / dist;
        const ux = ux0 * Math.cos(turn) - uy0 * Math.sin(turn);
        const uy = ux0 * Math.sin(turn) + uy0 * Math.cos(turn);

        // Angles for this cell: the wave strength plus its own randomness, with
        // the swing back varying on its own. The 12% and 88% steps are small
        // lead in and lead out angles.
        const a1 = WAVE_TILT * waveTilt * waveJitter(WAVE_JITTER_ANGLE);
        const a2 = WAVE_REBOUND * waveTilt * waveJitter(WAVE_JITTER_REBOUND);
        const angles = [a1 * 0.2, a1, a2, a2 * 0.3];

        // Timing for this cell. Direct neighbours (distance 1) start first.
        let delay = ((dist - 1) * WAVE_STEP * waveTempo * waveJitter(WAVE_JITTER_DELAY) + Math.random() * WAVE_JITTER_START) * gapMs;
        let dur = WAVE_DURATION * waveTempo * waveJitter(WAVE_JITTER_DUR) * gapMs;

        // Never run into the next tile: squeeze this cell's delay and duration
        // so it is done by WAVE_LATEST_END of the gap (counted from hide)
        const room = (WAVE_LATEST_END - WAVE_START) * gapMs;
        if (delay + dur > room) {
            const fit = room / (delay + dur);
            delay *= fit;
            dur *= fit;
        }

        // Tilt axis lies in the screen plane, square to the travel direction
        cell.style.setProperty("--wave-ax", (-uy).toFixed(3));
        cell.style.setProperty("--wave-ay", ux.toFixed(3));
        cell.style.setProperty("--wave-delay", `${Math.round(delay)}ms`);
        cell.style.setProperty("--wave-dur", `${Math.round(dur)}ms`);
        cell.style.setProperty("--wave-persp", `${persp}px`);

        // Push back per step so the cell never draws over the gap.
        // reach: farthest point of the cell along the tilt direction (an edge
        // for straight waves, a corner for diagonal ones); a tilted cell's
        // edge comes forward by reach * sin(angle).
        // inset: extra push back so the cell draws WAVE_EDGE_INSET px inside
        // its slot. Pushing back by z shrinks the cell by persp / (persp + z),
        // so for the shorter half side h the needed z is persp times
        // (h divided by (h minus inset), minus 1).
        const reach = (cell.offsetWidth / 2) * Math.abs(ux) + (cell.offsetHeight / 2) * Math.abs(uy);
        const half = Math.min(cell.offsetWidth, cell.offsetHeight) / 2;
        const insetZ = half > WAVE_EDGE_INSET ? persp * (half / (half - WAVE_EDGE_INSET) - 1) : 0;
        angles.forEach((a, i) => {
            cell.style.setProperty(`--wave-a${i}`, `${a.toFixed(2)}deg`);
            cell.style.setProperty(`--wave-z${i}`, `${(-(reach * sinDeg(a) + insetZ)).toFixed(2)}px`);
        });

        // Rock around the cell center (an earlier squish may have left a pivot)
        cell.style.transformOrigin = "";

        // Restart the animation even if the class is still present
        cell.classList.remove("wave-tilt");
        void cell.offsetWidth;
        cell.classList.add("wave-tilt");
        cell.addEventListener("animationend", function done(e) {
            if (e.animationName !== "waveTilt") return;
            cell.classList.remove("wave-tilt");
            cell.removeEventListener("animationend", done);
        });
    });
}

// Thorough reset of all cells to fix mobile rendering glitches
function resetAllCells() {
    const overlayGrid = document.getElementById("overlay-grid");
    const cells = overlayGrid.querySelectorAll(".cell");
    const bgCells = document.querySelectorAll(".bg-cell");

    // Reset all overlay cells
    cells.forEach(cell => {
        cell.style.background = "transparent";
        cell.style.outline = "none";
        cell.style.transform = "";
        cell.style.opacity = "";
        cell.classList.remove("squish-right", "squish-left", "head-shake", "cell-colored");
        // Force reflow to ensure styles are applied
        void cell.offsetWidth;
    });

    // Reset all background cells
    bgCells.forEach(cell => {
        cell.style.transform = "";
        cell.style.opacity = "";
        cell.classList.remove("squish-right", "squish-left", "head-shake");
        // Force reflow
        void cell.offsetWidth;
    });
}

// Pivot point for the squish, based on the tile's spot in the 3x3 grid, so each
// tile squishes from a fitting anchor (corners from their corner, center from center)
function cellPivotOrigin(idx) {
    if (idx == null || idx < 0) return "center";
    const row = Math.floor(idx / 3);
    const col = idx % 3;
    const x = col === 0 ? "left" : col === 1 ? "center" : "right";
    const y = row === 0 ? "top" : row === 1 ? "center" : "bottom";
    return `${x} ${y}`;
}

function handleMatch() {
    if (!isRunning) return;

    // During missed match headshake, ignore clicks entirely
    if (missedShakeActive) return;

    // Click before headshake started, cancel it
    if (missedShakeTimerId) {
        clearTimeout(missedShakeTimerId);
        missedShakeTimerId = null;
    }

    // Check if this is a false positive (for animation choice)
    const isFalsePositive = falsePositiveLocked || (index > n && !roundLocked && !getLastTrialInfo().wasMatch);

    // Randomly choose squish direction
    const squishClass = Math.random() < 0.5 ? "squish-right" : "squish-left";
    const animClass = isFalsePositive ? "head-shake" : squishClass;

    // Squish pivots from the tile's grid position, but with a random chance to
    // fall back to the classic "left top" / "right top" anchor. Headshake stays centered.
    let pivot;
    if (isFalsePositive) {
        pivot = "center";
    } else if (Math.random() < 0.4) {
        pivot = Math.random() < 0.5 ? "left top" : "right top";
    } else {
        pivot = cellPivotOrigin(currentCellIndex);
    }

    // Animate the background cell
    if (currentBgCell) {
        currentBgCell.classList.remove("squish-right", "squish-left", "head-shake");
        currentBgCell.style.transformOrigin = pivot;
        void currentBgCell.offsetWidth;
        currentBgCell.classList.add(animClass);
        // Wrong click gets the dotted outline like a missed match, correct gets the dark line
        showFeedbackOutline(currentBgCell, isFalsePositive);

        setTimeout(() => {
            if (currentBgCell) {
                currentBgCell.classList.remove("squish-right", "squish-left", "head-shake");
            }
        }, isFalsePositive ? 500 : 300);
    }

    // Also animate the colored overlay cell if it exists and is visible
    if (currentActiveCell && coloredCellVisible) {
        currentActiveCell.classList.remove("squish-right", "squish-left", "head-shake");
        currentActiveCell.style.transformOrigin = pivot;
        void currentActiveCell.offsetWidth;
        currentActiveCell.classList.add(animClass);

        setTimeout(() => {
            if (currentActiveCell) {
                currentActiveCell.classList.remove("squish-right", "squish-left", "head-shake");
            }
        }, isFalsePositive ? 500 : 300);
    }

    // Don't count clicks before the first n is reached for accuracy
    if (index <= n) return;

    if (roundLocked) return; // already clicked this round for scoring

    roundLocked = true; // lock for the rest of this round

    const { lastTrial, wasMatch } = getLastTrialInfo();
    const correct = wasMatch; // clicking on a match is correct

    if (wasMatch) {
        correctMatches++;
        currentStreak++;
        if (currentStreak > longestStreak) {
            longestStreak = currentStreak;
        }

    } else {
        incorrectMatches++;
        currentStreak = 0; // break streak on false positive
        falsePositiveLocked = true;
    }

    // Record response in nback engine
    if (nbackEngine) {
        const reactionTime = reactionTimer.recordResponse();

        // Pass wasMatch to onUserResponse (it no longer computes it internally)
        nbackEngine.onUserResponse(true, wasMatch, reactionTime);

        // Update the trial in trialHistory with response data
        updateLastTrialWithResponse(wasMatch, true, correct, reactionTime);

        // Update daily progress tracking
        updateDailyProgress({
            n: nbackEngine.getCurrentN(),
            wasMatch: wasMatch,
            userClicked: true,
            currentLoad: lastTrial ? lastTrial.currentLoad : 0
        });

        updateStatsDisplay();

        // Live update graph if it's showing
        if (IS_LOCAL_HOST && graphShowing) {
            updateGraphDisplay();
        }
    }
}


// ------------------ Controls ------------------

function startGame() {
    if (isRunning) return;

    abortConfetti();

    // Remember where the daily timer stood so the end screen can replay the
    // previous segment before sliding to the one the player reached
    elapsedAtRoundStart = elapsedSeconds;
    // Cancel any end-screen segment slide still in flight
    segTransitionId++;

    // Initialize game state
    index = 0;
    rounds = 0;
    correctMatches = 0;
    incorrectMatches = 0;
    totalTargets = 0;
    currentStreak = 0;
    longestStreak = 0;
    isRunning = true;
    goalReachedBeforeGame = elapsedSeconds >= HEATMAP_TARGET_SECONDS;
    reactionTimer.reset(); // reset reaction timer for new game

    // Stop any locked button vibration from end screen
    stopLockedButtonVibration();

    // Stop start button animation
    startBtn.classList.remove("animate");

    // Increment round ID for trial history boundary detection
    currentRoundId++;

    // Initialize or continue nback engine
    if (!nbackEngine) {
        nbackEngine = loadNBackProfile(n) || new NBackEngine({ startN: n, colors: COLORS });
    }

    // Initialize cell hiding based on how long player was away
    if (wasPlayerAwayTooLong()) {
        // Player was away > 10 min
        deactivateCellHiding();
        accumulatedPlayTime = 0;
        layoutPlayTimeStart = 0;
        cellHidingActive = false;

        // drop recency but keep strategic knowledge
        const saved = nbackEngine.toJSON();
        nbackEngine = new NBackEngine({ startN: n, colors: COLORS });
        nbackEngine.warmStart(saved.strategic, null);
        console.log("Player was away > 10 min, drop recency data: rolling windows etc.");

    } else {
        // Player returned within 10 min
        if (cellHidingActive) {
            // Cell hiding already active, check if layout still valid (based on play time)
            const layoutPlayTime = accumulatedPlayTime - layoutPlayTimeStart;
            if (layoutPlayTime < LAYOUT_DURATION) {
                // Layout still valid, restore and continue with same layout
                applyDeactivatedCells();
                nbackEngine.setExcludedPositions(getExcludedPositions());
                const remaining = Math.round((LAYOUT_DURATION - layoutPlayTime) / 1000);
                console.log(`Restoring layout (${deactivatedCells.length} cells hidden, ${remaining}s play time remaining)`);
            } else {
                // Layout expired, create a new one
                deactivatedCells = selectDeactivatedCells();
                applyDeactivatedCells();
                layoutPlayTimeStart = accumulatedPlayTime;
                nbackEngine.setExcludedPositions(getExcludedPositions());
                console.log(`Layout expired, new layout: ${deactivatedCells.length} cells hidden for ${Math.round(LAYOUT_DURATION / 1000)}s play time`);
            }
        } else if (!cellHidingActive && accumulatedPlayTime >= WARMUP_DURATION) {
            // Warmup complete, activate cell hiding now (at round start)
            activateCellHiding();
            console.log(`Warmup complete, cell hiding activated: ${deactivatedCells.length} cells hidden`);
        }
        // If warmup not complete yet, accumulatedPlayTime preserves progress
    }

    // Mark start of this game round
    currentGameStartTime = Date.now();

    // Hide results banner and clear stats
    hideBanner();
    if (bannerStats) bannerStats.innerHTML = "";

    // Hide daily timer bar visually during gameplay (keeps layout for stopBtn and roundProgressContainer)
    timerProgress.style.visibility = "hidden";
    timerTrack.style.height = "8px"; // collapse so it re-expands on the end screen


    // Hide color preview if showing
    if (IS_LOCAL_HOST && colorsShowing) {
        hideAllColors();
    }

    // Hide GitHub footer during gameplay
    const githubFooter = document.getElementById("githubFooter");
    if (githubFooter) githubFooter.style.display = "none";

    // Update button visibility (game is now in playing mode)
    startBtn.style.display = "none";
    matchBtn.style.display = "inline-block";
    stopBtn.style.display = "inline-block";
    roundProgressContainer.style.display = "block";
    roundProgressContainer.classList.remove("end-screen");

    // Reset round progress circle to empty
    if (roundProgressCircle) {
        roundProgressCircle.style.setProperty('--fill-pct', '0%');
    }

    startBtn.disabled = true;
    stopBtn.disabled = false;
    matchBtn.disabled = false;

    // Update n-back buttons to playing state
    updateNBackButtons();

    // Start timer (game is running during animation)
    startDailyTimer();

    clearGrid();

    // Trigger grid bounce animation (game is already in playing mode)
    grid.classList.add("grid-bounce");

    // Wait for animation to complete before showing first stimulus
    setTimeout(() => {
        grid.classList.remove("grid-bounce");

        // Add another small pause after animation completes
        setTimeout(() => {
            nextStimulus();
            scheduleNextStimulus();
        }, 500); // small pause after animation
    }, 450); // slightly longer than animation duration (400ms) for better feel
}

function scheduleNextStimulus() {
    if (!isRunning) return;

    // The tile animations are added on top, so the empty grid keeps its length
    const delay = (IS_LOCAL_HOST ? getAdaptiveInterval() / speedMultiplier : getAdaptiveInterval()) + tileAnimOverheadMs - EMPTY_GRID_TRIM_MS;
    intervalId = setTimeout(() => {
        if (!isRunning) return;
        nextStimulus();
        scheduleNextStimulus(); // schedule the next one recursively
    }, delay);
}

function stopGame(autoEnded = false) {
    if (!isRunning) return;

    clearTimeout(intervalId);
    intervalId = null;

    stopDailyTimer();

    isRunning = false;
    if (IS_LOCAL_HOST) {
        speedMultiplier = 1;
        doubleSpeedBtn.textContent = "Speed: 2x";
        doubleSpeedBtn.style.fontWeight = "normal";
    }

    // Show the goal segment bar on the end screen, filling toward the next marker.
    // Delayed slightly so it lands just after the results popup arches in.
    const BAR_REVEAL_DELAY = 100;
    setTimeout(() => {
        timerProgress.style.visibility = "";
        timerFill.style.display = "block";
        renderTimerSegment(true);
        // Mark this round's stop so its dashed line appears on the next round,
        // but only when the player actually played at least 2 rounds
        if (rounds >= 4) {
            recordRoundStop();
        }
    }, BAR_REVEAL_DELAY);

    // Start the start button animation after the bar has settled
    setTimeout(() => {
        startBtn.classList.add("animate");
    }, BAR_REVEAL_DELAY + 800 + 1618);

    // Update button visibility
    startBtn.style.display = "inline-block";
    matchBtn.style.display = "none";
    stopBtn.style.display = "none";
    roundProgressContainer.style.display = "none";

    startBtn.disabled = false;
    stopBtn.disabled = true;
    matchBtn.disabled = true;

    // Update n-back buttons to idle state
    updateNBackButtons();

    // Show GitHub footer after gameplay
    const githubFooter = document.getElementById("githubFooter");
    if (githubFooter) githubFooter.style.display = "block";

    clearGrid();

    // Save activity timestamp for next session timing check
    saveLastActivityTimestamp();

    // Accumulate play time from this game round
    if (currentGameStartTime) {
        accumulatedPlayTime += Date.now() - currentGameStartTime;
        currentGameStartTime = null;
    }

    // Check if layout has expired (based on play time)
    const layoutPlayTime = accumulatedPlayTime - layoutPlayTimeStart;
    const layoutExpired = cellHidingActive && (layoutPlayTime >= LAYOUT_DURATION);

    // Save cell hiding state (preserves layout for next round)
    saveCellHidingState();

    // If layout expired, restore full grid on end screen (new layout on next round)
    // If layout still valid, keep partial grid visible
    if (layoutExpired) {
        deactivatedCells = [];
        applyDeactivatedCells();
    }

    // Check if manual stop was difficulty related
    if (!autoEnded && nbackEngine && rounds >= 10) {
        nbackEngine.onManualStop();
    }

    // Save all data to disk on game end
    saveTrialHistory();
    savePerformanceToDisk();
    saveNBackProfile(n);

    if (rounds >= 1 || autoEnded) {
        showResults();
    } else {
        // No results to show, just display banner with heatmap
        showBanner(false);
    }

    // Confetti when the daily 20min goal was just reached during this game
    if (!goalReachedBeforeGame && elapsedSeconds >= HEATMAP_TARGET_SECONDS) {
        setTimeout(() => launchConfetti(), 600);
    }

    updateStatsDisplay();
}

function updateRoundDisplay() {
    if (IS_LOCAL_HOST) {
        roundDisplay.textContent = `Round: ${rounds}`;
    }
    updateRoundProgressCircle();
}

// Update the round progress circle (fills from empty to full over 40 rounds)
function updateRoundProgressCircle() {
    if (!roundProgressCircle) return;

    const progress = Math.min(rounds / TOTAL_ROUNDS, 1);
    roundProgressCircle.style.setProperty('--fill-pct', (progress * 100).toFixed(1) + '%');
}

// ------------------ Confetti ------------------

// Bumped on every launch and on abort so running animation loops can bail out
let confettiRunId = 0;

// Remove all confetti and stop every running animation loop
function abortConfetti() {
    confettiRunId++;
    const container = document.getElementById("confettiContainer");
    if (container) container.innerHTML = "";
}

function launchConfetti() {
    const container = document.getElementById("confettiContainer");
    const gridEl = document.getElementById("grid");
    if (!container || !gridEl) return;

    const runId = ++confettiRunId;
    // Clear any blocks left over from a previous burst
    container.innerHTML = "";

    const screenW = window.innerWidth;
    const gridBottom = gridEl.getBoundingClientRect().bottom;
    const blockSize = screenW <= 480 ? 15 : 13;

    const CONFETTI_COUNT = 120;
    const confettiColors = COLORS.map(c => c.color);

    // Track how many blocks are still alive so the very last one can pop
    let active = CONFETTI_COUNT;

    // Per frame physics, scaled by dt so it looks the same at any framerate
    const GRAVITY = screenW <= 480 ? 0.14 : 0.16;
    // Bounce energy retained off the side walls and the floor
    const WALL_BOUNCE = 0.92;
    const FLOOR_BOUNCE = 0.85;
    const maxX = screenW - blockSize;
    const fallStop = gridBottom + blockSize;

    const now0 = performance.now();
    const particles = [];

    for (let i = 0; i < CONFETTI_COUNT; i++) {
        const block = document.createElement("div");
        block.className = "confetti-block";

        // Random color from game colors
        const color = confettiColors[Math.floor(Math.random() * confettiColors.length)];
        block.style.background = color;

        // Random horizontal position across the screen
        const startX = Math.random() * (screenW - blockSize);
        block.style.left = startX + "px";

        // Start above the screen
        block.style.top = -blockSize + "px";

        // Per block intensity: some blocks are calm, some pop hard
        const intensity = 0.4 + Math.random() * Math.random() * 2.4;

        // Explosive launch: fast outward kick plus a hard downward burst
        const vx = (Math.random() - 0.5) * 9 * intensity;
        const vy = (1 + Math.random() * 5) * (0.6 + intensity * 0.5);
        const startDelay = Math.random() * 500;

        // Each block falls a touch differently
        const gravity = GRAVITY * (0.7 + Math.random() * 0.8);

        // Random rotation, some spin fast
        const spinFast = Math.random() < 0.45;
        const vrot = (Math.random() - 0.5) * (spinFast ? 12 : 6) * (0.5 + intensity);

        container.appendChild(block);

        particles.push({
            block, startX, gravity,
            vx, vy, vrot,
            x: 0, y: 0, rot: 0,
            floorBounces: 0,
            start: now0 + startDelay,
            last: now0 + startDelay,
        });
    }

    // One shared animation loop drives every block, so abort is instant and
    // we avoid hundreds of independent rAF callbacks on weaker devices
    const frame = (now) => {
        // A new launch or an abort invalidates this loop
        if (runId !== confettiRunId) return;

        for (let i = particles.length - 1; i >= 0; i--) {
            const p = particles[i];
            if (now < p.start) continue;

            const dt = Math.min((now - p.last) / 16.6667, 2.5);
            p.last = now;

            p.vy += p.gravity * dt;
            p.x += p.vx * dt;
            p.y += p.vy * dt;
            p.rot += p.vrot * dt;

            // Bounce off the left and right walls (x is an offset from startX)
            const absX = p.startX + p.x;
            if (absX < 0) {
                p.x = -p.startX;
                p.vx = -p.vx * WALL_BOUNCE;
            } else if (absX > maxX) {
                p.x = maxX - p.startX;
                p.vx = -p.vx * WALL_BOUNCE;
            }

            // First floor contact bounces; second time it falls through and is gone,
            // except the very last block, which jumps once more and then pops
            if (p.y >= fallStop) {
                if (p.floorBounces < 1) {
                    p.floorBounces++;
                    p.y = fallStop;
                    p.vy = -p.vy * FLOOR_BOUNCE;
                } else if (p.floorBounces === 1) {
                    p.y = fallStop;
                    active--;
                    if (active === 0) {
                        // Last block standing: small second hop, pop on landing
                        p.floorBounces = 2;
                        p.vy = -4;
                    } else {
                        p.block.style.transform = `translate(${p.x}px, ${p.y}px) rotate(${p.rot}deg)`;
                        p.block.remove();
                        particles.splice(i, 1);
                        continue;
                    }
                } else {
                    // Final landing: grow big and pop
                    p.y = fallStop;
                    const block = p.block;
                    block.style.transformOrigin = "center center";
                    block.style.transition =
                        "transform 320ms cubic-bezier(.18,1.4,.4,1), opacity 320ms ease-out";
                    block.style.transform = `translate(${p.x}px, ${p.y}px) rotate(${p.rot}deg) scale(1)`;
                    requestAnimationFrame(() => {
                        if (runId !== confettiRunId) return;
                        block.style.transform = `translate(${p.x}px, ${p.y}px) rotate(${p.rot}deg) scale(4)`;
                        block.style.opacity = "0";
                    });
                    setTimeout(() => block.remove(), 360);
                    particles.splice(i, 1);
                    continue;
                }
            }

            p.block.style.transform = `translate(${p.x}px, ${p.y}px) rotate(${p.rot}deg)`;
        }

        if (particles.length > 0) {
            requestAnimationFrame(frame);
        }
    };

    requestAnimationFrame(frame);
}

// ------------------ Results ------------------

function showResults() {
    // New formula: correct_clicks / (total_targets + wrong_clicks)
    const denominator = totalTargets + incorrectMatches;

    let percentage = 0;
    if (denominator > 0) {
        percentage = Math.round((correctMatches / denominator) * 100);
    }

    // Get memory load info (session average)
    let memoryLoadHtml = '';
    let loadPercent = 0; // ratio 0..1
    const maxUniqueColors = n + 1;
    let avgLoad = 1;
    const roundTrials = getCurrentRoundTrials();
    if (nbackEngine && roundTrials.length > 0) {

        // Calculate average load across the session
        avgLoad = roundTrials.reduce((sum, t) => sum + t.currentLoad, 0) / roundTrials.length;
        const roundedAvg = Math.round(avgLoad * 10) / 10; // round to 1 decimal

        // Traffic light color based on load within the achievable range
        const minUniqueColors = Math.max(2, n - 1);
        const loadRange = maxUniqueColors - minUniqueColors;
        loadPercent = loadRange > 0 ? (avgLoad - minUniqueColors) / loadRange : 1;
        let loadColor;
        if (loadPercent <= 0.33) {
            loadColor = COLORS.find(c => c.name === "green").color; // easy
        } else if (loadPercent <= 0.66) {
            loadColor = COLORS.find(c => c.name === "orange").color; // medium
        } else {
            loadColor = COLORS.find(c => c.name === "red").color; // hard
        }

        const TOTAL_SEGMENTS = 4;
        const clampedLoadPercent = Math.max(0, Math.min(loadPercent, 1));
        let filledSegments = Math.max(1, Math.round(clampedLoadPercent * TOTAL_SEGMENTS));
        // Orange always shows at least 2 segments; red at 85%+ load fills all 4
        if (loadPercent > 0.33) filledSegments = Math.max(2, filledSegments);
        if (loadPercent > 0.66 && clampedLoadPercent >= 0.85) filledSegments = TOTAL_SEGMENTS;
        const emptySegments = TOTAL_SEGMENTS - filledSegments;
        const loadBar = '█'.repeat(filledSegments) + '░'.repeat(emptySegments);
        memoryLoadHtml = `
            <div style="font-size: 12px; color: #666; margin-top: 12px;">
                Memory Load:  <span style="color: ${loadColor}; border: 0.7px solid #0000007f; padding: 1px 1px; border-radius: 3px;">${loadBar}</span>&nbsp&nbsp${roundedAvg} / ${maxUniqueColors}
            </div>`;
    }

    // Generate positive insight
    const insightText = generatePositiveInsight(percentage, rounds, loadPercent <= 0.33);
    const insightHtml = insightText ? `<div style="font-size: 13px; margin-top: 7px; font-weight: 500; font-style: italic;"><span>${insightText}</span></div>` : '';

    // Save accuracy for next round comparison
    lastRoundAccuracy = percentage;

    // Render stats to banner
    bannerStats.innerHTML = `
        <div style="text-align: center;">
            <div style="font-size: 36px; font-weight: bold; color: #333; margin-bottom: 8px;">
                <span id="accuracyNumber">0</span><span style="font-size: 20px; color: #555;">%</span>
            </div>
            <div style="font-size: 14px; color: #555; margin-bottom: 6px;">
                <strong style="font-weight: 800;">Correct:</strong> ${correctMatches} / ${totalTargets}
                <span style="margin: 0 10px; color: #ccc;">|</span>
                <strong style="font-weight: 800;">Incorrect:</strong> ${incorrectMatches}
            </div>
            <div style="font-size: 12px; color: #888;">
                Rounds: ${rounds}
            </div>
            ${memoryLoadHtml}
            <br>
            ${insightHtml}
            <div style="position: absolute; bottom: 8px; right: 12px;">
                <span id="showHeatmapBtn" style="font-size: 18px; color: #bbb; cursor: pointer; user-select: none; line-height: 1; font-weight: bold;"
                    onclick="bannerStats.innerHTML=''; renderActivityHeatmap();">▦</span>
            </div>
        </div>
    `;

    // Show banner with stats
    showBanner(true);

    const display = document.getElementById("accuracyNumber");

    // Animate accuracy number with SHORTER duration for faster feedback
    const ANIMATION_DURATION = 500; // 500ms for quicker updates
    const startTime = Date.now();

    const animateAccuracy = () => {
        const elapsed = Date.now() - startTime;
        const progress = Math.min(elapsed / ANIMATION_DURATION, 1);

        // Use a gentler easing for more consistent value updates throughout
        // Using quadratic ease-out for smoother, more visible progression
        const easeProgress = 1 - Math.pow(1 - progress, 2);
        const current = Math.round(percentage * easeProgress);

        display.textContent = current;

        if (progress < 1) {
            requestAnimationFrame(animateAccuracy);
        } else {
            display.textContent = percentage;

            // Check if we should unlock the next level (requires minimum rounds)
            checkAndUnlockNextLevel(n, percentage, rounds, avgLoad / maxUniqueColors);

            // Check if this level has been mastered
            checkAndAwardMastery(n, percentage, rounds, avgLoad / maxUniqueColors);

            // Update button colors immediately after saving accuracy
            updateNBackButtons();
        }
    };

    requestAnimationFrame(animateAccuracy);

    // Start vibration on locked buttons with staggered delays (only on hard/red memory load)
    startLockedButtonVibration(loadPercent > 0.66);
}

// Start animation on a single target button to draw attention
// Only runs when the finished game was on hard (red) memory load.
// If playing at highest unlocked level: animate the first locked button
// If playing a lower unlocked level: animate the highest unlocked button
function startLockedButtonVibration(hardMemoryLoad) {
    // Only nudge when the session was actually hard
    if (!hardMemoryLoad)
        return

    // Sometimes no animation at all
    if (Math.random() < 0.3)
        return

    let targetBtn = null;

    if (n === highestUnlockedLevel) {
        // Playing at highest unlocked: nudge the first locked one
        const firstLocked = document.querySelector(`.n-back-btn.locked`);
        if (firstLocked) targetBtn = firstLocked;
    } else {
        // Playing a lower level: nudge the highest unlocked button
        targetBtn = document.querySelector(`.n-back-btn[data-n="${highestUnlockedLevel}"]`);
    }

    if (!targetBtn) return;

    setTimeout(() => {
        targetBtn.classList.add("jump");
    }, 100);
}

// Stop animation on all n-back buttons
function stopLockedButtonVibration() {
    nBackButtons.forEach(btn => {
        btn.classList.remove("jump");
    });
}

// ------------------ Keyboard Controls ------------------

document.addEventListener("keydown", (e) => {
    if (e.code === "Space") {
        e.preventDefault();
        if (!isRunning) startGame();
        else handleMatch();
    }

    if (e.code === "Escape") {
        e.preventDefault();
        stopGame(false);
    }
});

// Buttons also work
matchBtn.addEventListener("click", handleMatch);
startBtn.addEventListener("click", startGame);
stopBtn.addEventListener("click", () => stopGame(false));


// ------------------ Daily Playtime Popup ------------------

const playtimePopup = document.getElementById("playtimePopup");
let playtimePopupTimeout = null;

function showPlaytimePopup() {
    // Only show when NOT in playing phase
    if (isRunning) return;

    // Clear any existing timeout
    if (playtimePopupTimeout) {
        clearTimeout(playtimePopupTimeout);
    }

    // Show the popup
    playtimePopup.classList.add("visible");

    // Hide after x seconds
    playtimePopupTimeout = setTimeout(() => {
        playtimePopup.classList.remove("visible");
    }, 1618);
}

// Click handler for progress bar
timerProgress.addEventListener("click", showPlaytimePopup);

// Also support touch events for mobile
timerProgress.addEventListener("touchend", (e) => {
    e.preventDefault(); // prevent double firing with click
    showPlaytimePopup();
});


// ------------------ Rounds Popup ------------------

const roundsPopup = document.getElementById("roundsPopup");
let roundsPopupTimeout = null;

function showRoundsPopup() {
    if (isRunning) return;

    if (roundsPopupTimeout) {
        clearTimeout(roundsPopupTimeout);
    }

    roundsPopup.textContent = `Played rounds: ${rounds}`;
    roundsPopup.classList.add("visible");

    roundsPopupTimeout = setTimeout(() => {
        roundsPopup.classList.remove("visible");
    }, 1618);
}

roundProgressContainer.addEventListener("click", showRoundsPopup);

roundProgressContainer.addEventListener("touchend", (e) => {
    e.preventDefault();
    showRoundsPopup();
});


// ------------------ Tab Focus Detection (Refresh after 5min absence) ------------------

let tabHiddenTimestamp = null;

document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
        // Tab is being hidden, record timestamp
        tabHiddenTimestamp = Date.now();
    } else {
        // Tab is visible again
        if (tabHiddenTimestamp) {
            const awayDuration = Date.now() - tabHiddenTimestamp;
            tabHiddenTimestamp = null;

            // If user was away 5+ minutes and game is NOT running, reset layout and refresh page
            if (awayDuration >= AWAY_THRESHOLD && !isRunning) {
                console.log(`User returned after ${Math.round(awayDuration / 1000 / 60)} min, resetting layout and refreshing page`);
                localStorage.removeItem('cellHidingState');
                window.location.reload();
            }
        }
    }
});

// ------------------ NOTE: all code below is for debugging only ------------------

// ------------------ Stats Display ------------------

function updateStatsDisplay() {
    if (!IS_LOCAL_HOST) return;

    const statsEl = document.getElementById("adaptiveStats");
    if (!statsEl) {
        return;
    }

    if (!nbackEngine) {
        statsEl.textContent = '';
        return;
    }

    const stats = nbackEngine.getStats();
    const flowPercent = Math.round((stats.flowScore || 0) * 100);

    const BOX_WIDTH = 50;

    // Helper to create a properly padded line
    const makeLine = (content) => {
        // Strip HTML tags for length calculation
        const strippedContent = content.replace(/<[^>]*>/g, '');
        const len = strippedContent.length;
        const padding = ' '.repeat(Math.max(0, BOX_WIDTH - len));
        return `│ ${content}${padding} │\n`;
    };

    // Build the display
    let display = '┌────────────────────────────────────────────────────┐\n';
    display += makeLine(`<strong>BrainZag Stats:</strong>`);
    display += '├────────────────────────────────────────────────────┤\n';
    display += makeLine(`N-Back Level: ${stats.currentN}`);
    display += makeLine(`Trials: ${stats.totalTrials}`);
    display += '├────────────────────────────────────────────────────┤\n';

    // Ability (theta / d')
    const theta = (stats.theta || 0).toFixed(2);
    const thetaVal2 = stats.theta || 0;
    const thetaLabel = thetaVal2 >= 2.5 ? 'Excellent'
        : thetaVal2 >= 1.6 ? 'Good'
            : thetaVal2 >= 1.0 ? 'Okayish'
                : 'Guessing';
    const thetaTrend = (stats.thetaTrend || 0).toFixed(4);
    const trendArrow = stats.thetaTrend > 0.005 ? '<strong>↑</strong>' : stats.thetaTrend < -0.005 ? '<strong>↓</strong>' : '<strong>→</strong>';
    display += makeLine(`<strong>Ability (d')</strong>`);
    display += makeLine(`Theta: ${theta} ${trendArrow} (trend: ${thetaTrend}) - ${thetaLabel}`);

    // Flow and Fatigue
    const fatiguePercent = Math.round((stats.fatigueIndex || 0) * 100);
    const flowBar = '▓'.repeat(Math.floor(flowPercent / 20)) + '░'.repeat(5 - Math.floor(flowPercent / 20));
    display += makeLine(`Flow:    ${String(flowPercent).padStart(3)}% ${flowBar}`);
    display += makeLine(`Fatigue: ${String(fatiguePercent).padStart(3)}%`);

    display += '├────────────────────────────────────────────────────┤\n';

    // Working Memory Load
    display += makeLine(`<strong>Memory Load</strong>`);

    const currentLoad = stats.workingMemory.currentLoad;
    const targetUniqueColors = stats.workingMemory.targetUniqueColors;
    const maxUniqueColors = stats.workingMemory.maxUniqueColors;
    const progressToMax = stats.workingMemory.progressToMax;

    // Target unique colors
    const targetBar = '█'.repeat(targetUniqueColors) + '░'.repeat(maxUniqueColors - targetUniqueColors);
    const progressPercent = Math.round(progressToMax * 100);
    display += makeLine(`Target Colors:    ${targetBar} ${targetUniqueColors}/${maxUniqueColors} (${progressPercent}%)`);

    // Current load in working memory
    const loadBar = '█'.repeat(Math.floor(currentLoad)) + '░'.repeat(Math.floor(maxUniqueColors - currentLoad));
    display += makeLine(`Current Load:     ${loadBar} ${currentLoad}/${maxUniqueColors}`);

    // Entropy and match rate
    const targetEntropy = (stats.targetEntropy || 0).toFixed(2);
    const windowEntropy = (stats.windowEntropy || 0).toFixed(2);
    display += makeLine(`Match Rate: ${((stats.matchRate || 0.30) * 100).toFixed(0)}% | Speed: ${((stats.stimulusInterval || 1.0) * 100).toFixed(0)}%`);
    const tseVal = (stats.tse || 0);
    const tseRuns = tseVal < 0.99 ? Math.round(1 / (1 - (1 - 1 / (stats.currentN + 1)) * (1 - tseVal))) : 1;
    display += makeLine(`TSE: ${(tseVal * 100).toFixed(0)}% (repeat~${tseRuns})`);

    // Player capacity status
    display += '├────────────────────────────────────────────────────┤\n';

    // Capacity progress label
    let capacityLabel = '';
    if (progressPercent >= 90) {
        capacityLabel = 'near max';
    } else if (progressPercent >= 50) {
        capacityLabel = 'expanding';
    } else {
        capacityLabel = 'building';
    }

    display += makeLine(`<strong>Status:</strong> Capacity ${capacityLabel} (${progressPercent}%)`);

    // SPRT session monitor
    if (stats.sprtStatus) {
        const sprt = stats.sprtStatus;
        const sprtBar = sprt.logLR.toFixed(2);
        display += makeLine(`SPRT: ${sprtBar} [${sprt.acceptBound.toFixed(1)}..${sprt.stopBound.toFixed(1)}] ${sprt.decision}`);
    }

    // Cognitive state info (RT stats)
    display += '├────────────────────────────────────────────────────┤\n';
    display += makeLine(`<strong>Cognitive State</strong>`);
    display += makeLine(`RT Median: ${Math.round(stats.rtMedian || 800)}ms | CV: ${(stats.rtCV || 0).toFixed(3)}`);

    // Cell hiding timing info
    display += '├────────────────────────────────────────────────────┤\n';
    display += makeLine(`<strong>Grid Layout</strong>`);

    // Calculate total play time
    let totalPlayTime = accumulatedPlayTime;
    if (currentGameStartTime && isRunning) {
        totalPlayTime += Date.now() - currentGameStartTime;
    }

    if (!cellHidingActive) {
        // In warmup phase
        const warmupRemaining = Math.max(0, WARMUP_DURATION - totalPlayTime);
        const warmupSecs = Math.ceil(warmupRemaining / 1000);
        const warmupProgress = Math.min(100, Math.round((totalPlayTime / WARMUP_DURATION) * 100));
        display += makeLine(`Mode: Warmup (full grid)`);
        display += makeLine(`Warmup: ${warmupProgress}% (${warmupSecs}s play)`);
    } else {
        // Cell hiding active (use play time for layout age)
        const layoutPlayTime = totalPlayTime - layoutPlayTimeStart;
        const layoutExpired = layoutPlayTime >= LAYOUT_DURATION;
        const layoutRemaining = Math.max(0, LAYOUT_DURATION - layoutPlayTime);
        const layoutSecs = Math.ceil(layoutRemaining / 1000);
        const layoutProgress = Math.min(100, Math.round((layoutPlayTime / LAYOUT_DURATION) * 100));
        display += makeLine(`Mode: Cell hiding active`);
        display += makeLine(`Hidden cells: ${deactivatedCells.length} [${deactivatedCells.join(', ') || 'none'}]`);
        if (layoutExpired) {
            display += makeLine(`Layout: EXPIRED (new layout on next round)`);
        } else {
            display += makeLine(`Layout: ${layoutProgress}% (${layoutSecs}s play left)`);
        }
    }

    // LocalStorage and memory usage
    display += '├────────────────────────────────────────────────────┤\n';
    const lsInfo = getLocalStorageInfo();
    display += makeLine(`<strong>LocalStorage</strong>: ${lsInfo.total}`);
    lsInfo.top.forEach(entry => {
        display += makeLine(`  ${entry}`);
    });

    // RAM usage (Chrome only)
    if (performance.memory) {
        const used = formatBytes(performance.memory.usedJSHeapSize);
        const total = formatBytes(performance.memory.totalJSHeapSize);
        display += makeLine(`<strong>RAM</strong>: ${used} / ${total}`);
    }

    display += '└────────────────────────────────────────────────────┘';

    statsEl.innerHTML = display;
}

// Regenerate minute positions (for debug button)
function regenerateMinutePositions() {
    minutePositions = generateFibonacciMinutePositions();
    saveMinutePositions();
}

// Variables needed for debugging
let autopilotEnabled = false; // autopilot mode for debugging
let statsVisible = true; // stats display visibility (default: true)
let colorsShowing = false;
let historyShowing = false;
let graphShowing = false;

// ------------------ start IS_LOCAL_HOST debug block ------------------
if (IS_LOCAL_HOST) {

    // ------------------ Color Preview Debug ------------------

    function showAllColors() {
        if (colorsShowing) {
            hideAllColors();
            return;
        }

        colorsShowing = true;
        showColorsBtn.textContent = "Hide Colors";

        const cells = getPlayableCells();

        // Fill grid cells with colors (we have 8 cells and 8 colors)
        cells.forEach((cell, index) => {
            if (index < COLORS.length) {
                cell.style.background = COLORS[index].color;
                cell.classList.add("cell-colored");
            }
        });

        // If there are more colors than cells, add them to the extra container
        if (COLORS.length > cells.length) {
            for (let i = cells.length; i < COLORS.length; i++) {
                const extraCell = document.createElement("div");
                extraCell.className = "extra-color-cell";
                extraCell.style.width = "95px";
                extraCell.style.height = "95px";
                extraCell.style.background = COLORS[i].color;
                extraCell.style.borderRadius = "8px";
                extraCell.style.outline = "1px solid rgba(0, 0, 0, 0.15)"; // fake shadow
                extraColorsContainer.appendChild(extraCell);
            }
        }
    }

    function hideAllColors() {
        colorsShowing = false;
        showColorsBtn.textContent = "Show Colors";

        const cells = getPlayableCells();
        cells.forEach(cell => {
            cell.style.background = "transparent";
            cell.classList.remove("cell-colored");
        });

        // Clear extra colors
        extraColorsContainer.innerHTML = "";
    }

    showColorsBtn.addEventListener("click", showAllColors);

    // Toggle speed function
    function toggleSpeed() {
        if (!isRunning) return; // only works during gameplay

        if (speedMultiplier === 1) {
            speedMultiplier = 2;
            doubleSpeedBtn.textContent = "Speed: 2x (Active)";
            doubleSpeedBtn.style.fontWeight = "bold";
        } else {
            speedMultiplier = 1;
            doubleSpeedBtn.textContent = "Speed: 2x";
            doubleSpeedBtn.style.fontWeight = "normal";
        }

        // Restart the interval with new speed
        if (intervalId) {
            clearTimeout(intervalId);
            scheduleNextStimulus();
        }
    }

    // Debug buttons
    const toggleStatsBtn = document.getElementById("toggleStatsBtn");
    const clearStorageBtn = document.getElementById("clearStorageBtn");
    const debugSetTimeBtn = document.getElementById("debugSetTimeBtn");
    const regenIndicatorsBtn = document.getElementById("regenIndicatorsBtn");
    const autopilotBtn = document.getElementById("autopilotBtn");

    clearStorageBtn.addEventListener("click", () => {
        localStorage.clear();
        window.location.reload(true);
    });

    debugSetTimeBtn.addEventListener("click", () => {
        const today = formatDateLocal(new Date());

        // Set to 18 minutes (1080 seconds)
        elapsedSeconds = 1080;
        pendingPerformance.playTime = elapsedSeconds;
        savePerformanceToDisk();

        // Update UI
        renderTimerSegment(false);

        // Update button colors
        updateNBackButtons();

        alert("Set to 18 minutes with demo accuracies!");
    });

    regenIndicatorsBtn.addEventListener("click", () => {
        // Regenerate Fibonacci positions
        regenerateMinutePositions();

        // Re-render the segment bar with the new positions
        renderTimerSegment(false);

        // Show confirmation
        const positions = minutePositions.map(p => Math.round(p * 10) / 10).join(", ");
        alert(`Indicators regenerated at: ${positions} minutes`);
    });

    doubleSpeedBtn.addEventListener("click", toggleSpeed);

    // Toggle autopilot function
    function toggleAutopilot() {
        autopilotEnabled = !autopilotEnabled;

        if (autopilotEnabled) {
            autopilotBtn.textContent = "Autopilot: On";
            autopilotBtn.style.fontWeight = "bold";
            autopilotBtn.style.background = "#4caf50";
            autopilotBtn.style.color = "white";
        } else {
            autopilotBtn.textContent = "Autopilot: Off";
            autopilotBtn.style.fontWeight = "normal";
            autopilotBtn.style.background = "";
            autopilotBtn.style.color = "";
        }
    }

    autopilotBtn.addEventListener("click", toggleAutopilot);

    // Toggle stats display function
    function toggleStatsDisplay() {
        const adaptiveStats = document.getElementById("adaptiveStats");
        statsVisible = !statsVisible;

        if (statsVisible) {
            adaptiveStats.style.display = "inline-block";
            toggleStatsBtn.textContent = "Hide Stats";
        } else {
            adaptiveStats.style.display = "none";
            toggleStatsBtn.textContent = "Show Stats";
        }

        localStorage.setItem("statsVisible", statsVisible.toString());
    }

    // Load stats visibility preference from localStorage
    function loadStatsVisibility() {
        const savedVisibility = localStorage.getItem("statsVisible");
        if (savedVisibility !== null) {
            statsVisible = savedVisibility === "true";
        } else {
            statsVisible = true; // default: visible
        }

        const adaptiveStats = document.getElementById("adaptiveStats");
        if (statsVisible) {
            adaptiveStats.style.display = "inline-block";
            toggleStatsBtn.textContent = "Hide Stats";
        } else {
            adaptiveStats.style.display = "none";
            toggleStatsBtn.textContent = "Show Stats";
        }
    }

    // Load stats visibility on page load
    loadStatsVisibility();

    toggleStatsBtn.addEventListener("click", toggleStatsDisplay);

    // Change Layout debug button (triggers a new grid layout)
    const changeLayoutBtn = document.getElementById("changeLayoutBtn");
    changeLayoutBtn.addEventListener("click", () => {
        deactivatedCells = selectDeactivatedCells();
        applyDeactivatedCells();
        console.log(`Debug: Changed layout, ${deactivatedCells.length} cells hidden [${deactivatedCells.join(', ') || 'none'}]`);
    });

    // Place Color debug button (places one random color in one random available cell)
    const placeColorBtn = document.getElementById("placeColorBtn");
    let debugPlacedCell = null;

    placeColorBtn.addEventListener("click", () => {
        // Clear previously placed cell
        if (debugPlacedCell) {
            debugPlacedCell.style.background = "transparent";
            debugPlacedCell.style.outline = "none";
            debugPlacedCell.classList.remove("cell-colored");
        }

        const cells = getPlayableCells();
        // Filter out deactivated cells
        const overlayGrid = document.getElementById("overlay-grid");
        const availableCells = cells.filter((cell) => {
            const actualIndex = Array.from(overlayGrid.children).indexOf(cell);
            return !deactivatedCells.includes(actualIndex);
        });

        if (availableCells.length === 0) {
            console.log("Debug: No available cells to place color");
            debugPlacedCell = null;
            return;
        }

        // Pick a random available cell
        const randomCellIndex = Math.floor(Math.random() * availableCells.length);
        const randomCell = availableCells[randomCellIndex];

        // Pick a random color
        const randomColorIndex = Math.floor(Math.random() * COLORS.length);
        const randomColor = COLORS[randomColorIndex];

        // Place the color
        randomCell.style.background = randomColor.color;
        randomCell.style.outline = "1px solid rgba(0, 0, 0, 0.15)";
        randomCell.classList.add("cell-colored");
        debugPlacedCell = randomCell;

        console.log(`Debug: Placed ${randomColor.name} (${randomColor.color}) in cell`);
    });

    // Fill Heatmap debug button (fills heatmap with various playtimes to test colors)
    const fillHeatmapBtn = document.getElementById("fillHeatmapBtn");
    if (fillHeatmapBtn) {
        fillHeatmapBtn.addEventListener("click", () => {
            const today = new Date();

            // Last 7 days: force level-4 streak (20+ min each)
            for (let i = 0; i <= 7; i++) {
                const date = new Date(today);
                date.setDate(date.getDate() - i);
                const dateStr = formatDateLocal(date);

                const existing = performanceHistory.get(dateStr) || {
                    n: 2, hits: 0, misses: 0, falseAlarms: 0, correctRejections: 0, sumLoad: 0, maxLoad: 0, playTime: 0
                };
                existing.playTime = 1200 + Math.floor(Math.random() * 600); // 20-30 min
                performanceHistory.set(dateStr, existing);
            }

            // Also set today's elapsed time to trigger streak for current day
            elapsedSeconds = 1200 + Math.floor(Math.random() * 600);
            pendingPerformance.playTime = elapsedSeconds;
            savePerformanceToDisk();

            // Fill remaining days (8-90) with random playtimes
            for (let i = 8; i <= 90; i++) {
                const date = new Date(today);
                date.setDate(date.getDate() - i);
                const dateStr = formatDateLocal(date);

                // Random level distribution
                const rand = Math.random();
                let playTime;
                if (rand < 0.15) {
                    playTime = 0; // level 0: no play
                } else if (rand < 0.35) {
                    playTime = 30 + Math.floor(Math.random() * 250); // level 1: 30s to 280s
                } else if (rand < 0.55) {
                    playTime = 300 + Math.floor(Math.random() * 300); // level 2: 5 to 10 min
                } else if (rand < 0.75) {
                    playTime = 600 + Math.floor(Math.random() * 600); // level 3: 10 to 20 min
                } else {
                    playTime = 1200 + Math.floor(Math.random() * 600); // level 4: 20+ min
                }

                const existing = performanceHistory.get(dateStr) || {
                    n: 2, hits: 0, misses: 0, falseAlarms: 0, correctRejections: 0, sumLoad: 0, maxLoad: 0, playTime: 0
                };
                existing.playTime = playTime;
                performanceHistory.set(dateStr, existing);
            }

            // Save and re-render
            savePerformanceToDisk();
            renderActivityHeatmap();
            showBanner(false);

            console.log("Debug: Filled heatmap with 7-day streak + random playtimes");
        });
    }

    // Show or hide debug tools section based on DEBUG flag
    const debugSection = document.getElementById("debugSection");
    if (debugSection) {
        debugSection.style.display = IS_LOCAL_HOST ? "block" : "none";
    }

    // ------------------ Debug: History Display ------------------

    const showHistoryBtn = document.getElementById("showHistoryBtn");
    const historyContainer = document.getElementById("historyContainer");
    const historyDisplay = document.getElementById("historyDisplay");

    function updateHistoryDisplay() {
        if (!IS_LOCAL_HOST) return;

        // Read last 10 trials from trialHistory (single source of truth)
        const roundTrials = getCurrentRoundTrials();
        const last10 = roundTrials.slice(-10);

        if (last10.length === 0) {
            historyDisplay.innerHTML = '<p style="color: #999;">No trials yet. Start a game to see history.</p>';
            return;
        }

        let html = '<div style="display: flex; gap: 6px; flex-wrap: wrap; justify-content: center; min-height: 170px;">';

        last10.forEach((trial) => {
            const colorEntry = COLORS.find(c => c.name === trial.color);
            const colorHex = colorEntry ? colorEntry.color : '#999';
            const isMatch = trial.wasMatch;
            const userClicked = trial.userClicked;
            const isError = (userClicked && !isMatch) || (!userClicked && isMatch);

            // Background color based on status
            let bgColor = '#fff';
            if (isError) {
                bgColor = '#ffebee'; // light red for errors
            } else if (isMatch && userClicked) {
                bgColor = '#e8f5e9'; // light green for correct matches
            }

            html += `<div style="background: ${bgColor}; padding: 8px; border-radius: 4px; display: flex; flex-direction: column; align-items: center; gap: 4px; min-width: 70px;">`;

            // Color swatch and name
            html += `<div style="width: 26px; height: 26px; background: ${colorHex}; border-radius: 3px; border: 2px solid #ccc;"></div>`;
            html += `<div style="font-size: 10px; font-weight: 500;">${trial.color}</div>`;

            // Badges (compact icons/symbols)
            html += `<div style="display: flex; gap: 3px; flex-wrap: wrap; justify-content: center;">`;

            if (isMatch) {
                html += `<span style="background: #4caf50; color: white; padding: 1px 4px; border-radius: 2px; font-size: 9px; font-weight: bold;">M</span>`;
            }

            if (isError) {
                const errorSymbol = userClicked && !isMatch ? '✗' : '!';
                html += `<span style="background: #f44336; color: white; padding: 1px 4px; border-radius: 2px; font-size: 9px; font-weight: bold;">${errorSymbol}</span>`;
            }

            if (userClicked) {
                html += `<span style="background: #ffeb3b; padding: 1px 4px; border-radius: 2px; font-size: 9px; font-weight: bold;">✓</span>`;
            }

            html += `</div>`;
            html += `</div>`;
        });

        html += '</div>';
        historyDisplay.innerHTML = html;
    }

    function showTrialHistory() {
        if (historyShowing) {
            hideTrialHistory();
            return;
        }

        historyShowing = true;
        showHistoryBtn.textContent = "Hide History";
        historyContainer.style.display = "block";
        updateHistoryDisplay();
    }

    function hideTrialHistory() {
        historyShowing = false;
        showHistoryBtn.textContent = "Show History";
        historyContainer.style.display = "none";
    }

    showHistoryBtn.addEventListener("click", showTrialHistory);

    // ------------------ Debug: Baseline Graph Display ------------------

    const showGraphBtn = document.getElementById("showGraphBtn");
    const graphContainer = document.getElementById("graphContainer");
    const graphDisplay = document.getElementById("graphDisplay");

    function updateGraphDisplay() {
        if (!IS_LOCAL_HOST) return;

        const trials = getCurrentRoundTrials();
        if (trials.length === 0) {
            graphDisplay.innerHTML = '<p style="color: #999; text-align: center; padding-top: 130px;">No data yet. Start a game to see the graph.</p>';
            return;
        }

        const width = graphDisplay.offsetWidth;
        const height = 300;
        const padding = { top: 20, right: 20, bottom: 30, left: 40 };
        const graphWidth = width - padding.left - padding.right;
        const graphHeight = height - padding.top - padding.bottom;

        // Get data range (maxUniqueColors = n + 1)
        const maxUniqueColors = n + 1;
        const minLoad = 1;
        const trialCount = trials.length;

        // Create SVG
        let svg = `<svg width="${width}" height="${height}" style="font-family: Arial, sans-serif; font-size: 11px;">`;

        // Background
        svg += `<rect x="${padding.left}" y="${padding.top}" width="${graphWidth}" height="${graphHeight}" fill="rgba(240, 240, 240, 0.3)"/>`;

        // Y-axis labels and grid lines (from minLoad to maxUniqueColors)
        for (let i = minLoad; i <= maxUniqueColors; i++) {
            const y = padding.top + graphHeight - ((i - minLoad) / (maxUniqueColors - minLoad)) * graphHeight;
            svg += `<line x1="${padding.left}" y1="${y}" x2="${width - padding.right}" y2="${y}" stroke="#e0e0e0" stroke-width="1"/>`;
            svg += `<text x="${padding.left - 5}" y="${y + 4}" text-anchor="end" fill="#666">${i}</text>`;
        }

        // Target line (maxUniqueColors)
        const targetY = padding.top;
        svg += `<line x1="${padding.left}" y1="${targetY}" x2="${width - padding.right}" y2="${targetY}" stroke="#999" stroke-width="2" stroke-dasharray="5,5"/>`;
        svg += `<text x="${width - padding.right + 5}" y="${targetY + 4}" fill="#666" font-size="10px">Max</text>`;

        // Current load line
        let pathData = '';
        trials.forEach((t, i) => {
            const x = padding.left + (i / Math.max(trialCount - 1, 1)) * graphWidth;
            const y = padding.top + graphHeight - ((t.currentLoad - minLoad) / (maxUniqueColors - minLoad)) * graphHeight;

            if (i === 0) {
                pathData += `M ${x} ${y}`;
            } else {
                pathData += ` L ${x} ${y}`;
            }
        });

        svg += `<path d="${pathData}" fill="none" stroke="#2196F3" stroke-width="2"/>`;

        // Trial outcome markers (dots)
        // Green = correct match click, Red = error (missed match or false positive)
        for (let i = 0; i < trialCount; i++) {
            const t = trials[i];

            // Skip if outcome not yet recorded
            if (t.wasMatch === null || t.userClicked === null) continue;

            const x = padding.left + (i / Math.max(trialCount - 1, 1)) * graphWidth;
            const y = padding.top + graphHeight - ((t.currentLoad - minLoad) / (maxUniqueColors - minLoad)) * graphHeight;

            if (t.wasMatch && t.userClicked) {
                svg += `<circle cx="${x}" cy="${y}" r="6" fill="#4caf50" stroke="white" stroke-width="1.5" opacity="0.9"/>`;
            } else if ((t.wasMatch && !t.userClicked) || (!t.wasMatch && t.userClicked)) {
                svg += `<circle cx="${x}" cy="${y}" r="6" fill="#f44336" stroke="white" stroke-width="1.5" opacity="0.9"/>`;
            }
        }

        // X-axis
        svg += `<line x1="${padding.left}" y1="${height - padding.bottom}" x2="${width - padding.right}" y2="${height - padding.bottom}" stroke="#666" stroke-width="1"/>`;

        // X-axis label
        svg += `<text x="${width / 2}" y="${height - 5}" text-anchor="middle" fill="#666">Trials</text>`;

        // Y-axis
        svg += `<line x1="${padding.left}" y1="${padding.top}" x2="${padding.left}" y2="${height - padding.bottom}" stroke="#666" stroke-width="1"/>`;

        // Y-axis label
        svg += `<text x="10" y="15" fill="#666" font-size="11px">Load</text>`;

        svg += '</svg>';
        graphDisplay.innerHTML = svg;
    }

    function showBaselineGraph() {
        if (graphShowing) {
            hideBaselineGraph();
            return;
        }

        graphShowing = true;
        showGraphBtn.textContent = "Hide Graph";
        graphContainer.style.display = "block";
        updateGraphDisplay();
    }

    function hideBaselineGraph() {
        graphShowing = false;
        showGraphBtn.textContent = "Show Graph";
        graphContainer.style.display = "none";
    }

    showGraphBtn.addEventListener("click", showBaselineGraph);


    // Debug: Test unlock button
    const testUnlockBtn = document.getElementById("testUnlockBtn");
    testUnlockBtn.addEventListener("click", () => {
        if (highestUnlockedLevel < 6) {
            // Unlock next level with animation (immediate for debug)
            highestUnlockedLevel++;
            saveUnlockedLevel();
            updateNBackButtons();
            animateUnlockedButton(highestUnlockedLevel);
            testUnlockBtn.textContent = `Test Unlock (${highestUnlockedLevel}/6)`;
        } else {
            // Reset to level 2 for testing again
            highestUnlockedLevel = 2;
            saveUnlockedLevel();
            updateNBackButtons();
            testUnlockBtn.textContent = "Test Unlock (Reset)";
        }
    });

    // Debug: Toggle mastery for current level
    const testMasteryBtn = document.getElementById("testMasteryBtn");
    testMasteryBtn.addEventListener("click", () => {
        if (isLevelMastered(n)) {
            masteredLevels.delete(n);
        } else {
            masteredLevels.set(n, MASTERY_REQUIRED_COUNT);
        }
        saveMasteredLevels();
        updateNBackButtons();
        testMasteryBtn.textContent = `Toggle Mastery (${n}: ${isLevelMastered(n) ? "ON" : "OFF"})`;
    });

    // Debug: Confetti button
    const confettiBtn = document.getElementById("confettiBtn");
    if (confettiBtn) {
        confettiBtn.addEventListener("click", () => {
            launchConfetti();
        });
    }

    // Debug: Bar step button - adds 2 minutes of real play time each click (no cap, segments repeat per chunk)
    const barColorStepBtn = document.getElementById("barColorStepBtn");
    if (barColorStepBtn) {
        barColorStepBtn.addEventListener("click", () => {
            // Drive the actual underlying time value, not just the bar
            elapsedAtRoundStart = elapsedSeconds; // pretend this was a played round
            elapsedSeconds += 120; // 2 minutes
            pendingPerformance.playTime = elapsedSeconds;
            savePerformanceToDisk();

            timerProgress.style.visibility = "";
            timerFill.style.display = "block";
            renderTimerSegment(true);
            updateNBackButtons();

            barColorStepBtn.textContent = `+2min (${Math.floor(elapsedSeconds / 60)}min)`;
        });
    }

} // end IS_LOCAL_HOST debug block
