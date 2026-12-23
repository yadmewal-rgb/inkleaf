// Retro Flip Pomodoro & Clock widget: study countdown, presets, round tracking, and tap-to-peek real time.
import { h, uid } from './util.js';
import { I } from './icons.js';
import { popover, toast, modal, chipGroup } from './ui.js';
import { SEC_COLORS, TM } from './editor-consts.js';

const TM_KEY = 'inkleaf.tm';
try {
  const saved = JSON.parse(localStorage.getItem(TM_KEY) || 'null');
  if (saved && typeof saved === 'object') {
    if (Array.isArray(saved.presets) && saved.presets.length) TM.presets = saved.presets;
    if (typeof saved.activeTag === 'string') TM.activeTag = saved.activeTag;
    if (typeof saved.activeColor === 'string') TM.activeColor = saved.activeColor;
    if (typeof saved.dur === 'number' && saved.dur > 0) TM.dur = TM.focusDur = saved.dur;
    if (typeof saved.breakDur === 'number' && saved.breakDur > 0) TM.breakDur = saved.breakDur;
    if (typeof saved.loops === 'number' && saved.loops > 0) TM.loops = saved.loops;
    if (typeof saved.compact === 'boolean') TM.compact = saved.compact;
    if (typeof saved.autoStart === 'boolean') TM.autoStart = saved.autoStart;
    if (saved.type === 'pomodoro' || saved.type === 'stopwatch') TM.type = saved.type;
    // vB50: a stopwatch goes on after a reload (iPadOS closes tabs in the background), also while the app was closed
    const w = saved.sw;
    if (w && TM.type === 'stopwatch' && Number.isFinite(w.acc) && w.acc >= 0 && Number.isFinite(w.t0)) {
      TM.acc = w.acc;
      TM.t0 = Math.min(w.t0, Date.now());
      TM.running = w.running === true;
    }
  }
} catch {}

function saveTmPrefs() {
  try {
    localStorage.setItem(TM_KEY, JSON.stringify({
      presets: TM.presets,
      activeTag: TM.activeTag,
      activeColor: TM.activeColor,
      dur: TM.focusDur || TM.dur,
      breakDur: TM.breakDur,
      loops: TM.loops,
      compact: TM.compact,
      autoStart: TM.autoStart,
      type: TM.type,
      sw: TM.type === 'stopwatch' ? { acc: TM.acc, t0: TM.t0, running: TM.running, open: TM.open } : null
    }));
  } catch {}
}

function beep() {
  try {
    const A = new (window.AudioContext || window.webkitAudioContext)();
    for (let i = 0; i < 3; i++) {
      const o = A.createOscillator(), g = A.createGain();
      o.frequency.value = 880;
      o.connect(g); g.connect(A.destination);
      g.gain.setValueAtTime(0.25, A.currentTime + i * 0.35);
      g.gain.setValueAtTime(0, A.currentTime + i * 0.35 + 0.2);
      o.start(A.currentTime + i * 0.35);
      o.stop(A.currentTime + i * 0.35 + 0.22);
    }
    setTimeout(() => A.close(), 1500);
  } catch { /* no sound available */ }
}

export function createPomodoro({ overlay, timerBtn }) {
  let timerEl = null, timerInt = 0, peekTimeout = 0, doneTimeout = 0;
  const tmNow = () => TM.acc + (TM.running ? Date.now() - TM.t0 : 0);

  function toggleTimer(open = !TM.open) {
    TM.open = open;
    saveTmPrefs();
    timerBtn.classList.toggle('on', open);
    clearInterval(timerInt);
    clearTimeout(peekTimeout);
    clearTimeout(doneTimeout);
    if (timerEl) { timerEl.remove(); timerEl = null; }
    if (!open) return;

    if (!TM.dur) TM.dur = 25 * 60000;
    if (!TM.focusDur) TM.focusDur = TM.dur;
    if (!TM.mode) TM.mode = 'focus';
    if (!TM.round) TM.round = 1;

    let lastTap = 0, lastRunning = null;

    const leftDigits = h('span', { class: 'flip-digits' }, '25');
    const rightDigits = h('span', { class: 'flip-digits' }, '00');
    const roundTag = h('span', { class: 'flip-round-tag' }, String(TM.round).padStart(2, '0'));
    const statusTag = h('span', { class: 'flip-status-tag' }, TM.mode === 'focus' ? 'FOCUS' : 'BREAK');

    const leftCard = h('div', { class: 'flip-card' }, statusTag, leftDigits, roundTag);
    const rightCard = h('div', { class: 'flip-card' }, rightDigits);
    const hourDigits = h('span', { class: 'flip-digits' }, '0');
    const hourCard = h('div', { class: 'flip-card flip-hours', style: 'display: none;' }, hourDigits); // a stopwatch past 60 minutes
    const cards = h('div', { class: 'flip-cards', title: 'Tap: Peek Clock (1.5s) · Double-tap: Toggle Size' }, hourCard, leftCard, rightCard);

    const tagDot = h('span', { class: 'pomo-tag-dot', style: `background: ${TM.activeColor || '#e03131'};` });
    const tagText = h('span', { class: 'pomo-tag-text' }, TM.activeTag || 'Focus');
    const tagArrow = h('span', { class: 'pomo-tag-arrow' }, '›');
    const tagPill = h('button', {
      class: 'pomo-tag-pill',
      type: 'button',
      title: 'Select Tag / Preset',
      onclick: e => { e.stopPropagation(); openPresetPicker(tagPill); }
    }, tagDot, tagText, tagArrow);

    const leftCol = h('div', { class: 'pomo-left-col' }, tagPill, cards);
    const peekClockEl = h('div', { class: 'pomo-peek-clock', style: 'display: none;' });

    const showPeekClock = () => {
      clearTimeout(peekTimeout);
      const now = new Date();
      let hours = now.getHours();
      const minutes = now.getMinutes();
      const ampm = hours >= 12 ? 'PM' : 'AM';
      hours = hours % 12 || 12;

      peekClockEl.textContent = `⏰ ${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')} ${ampm}`;
      const leftPos = timerEl ? timerEl.offsetLeft : 0;
      peekClockEl.classList.toggle('on-right', leftPos < 130);
      peekClockEl.style.display = 'flex';

      peekTimeout = setTimeout(() => { peekClockEl.style.display = 'none'; }, 1500);
    };

    const selectPreset = p => {
      TM.activeTag = p.name;
      TM.activeColor = p.color || '#e03131';
      TM.dur = TM.focusDur = (p.dur || 25) * 60000;
      TM.breakDur = (p.breakDur || 5) * 60000;
      TM.loops = p.loops || 4;
      TM.autoStart = p.autoStart !== false;
      TM.type = p.type || 'pomodoro';
      TM.mode = 'focus';
      TM.round = 1;
      TM.acc = 0;
      TM.running = false;
      tagDot.style.background = TM.activeColor;
      tagText.textContent = TM.activeTag;
      if (timerEl) timerEl.classList.remove('done');
      saveTmPrefs();
      tick();
    };

    const openPresetPicker = anchor => {
      let closePop = null;
      const items = (TM.presets || []).map(p => {
        const isActive = p.name === TM.activeTag;
        return h('div', {
          class: 'pomo-preset-item' + (isActive ? ' active' : ''),
          onclick: () => { selectPreset(p); if (closePop) closePop(); }
        },
        h('div', { class: 'pomo-preset-left' },
          h('span', { class: 'pomo-preset-dot', style: `background: ${p.color || '#e03131'};` }),
          h('span', { class: 'pomo-preset-title' }, p.name)),
        h('div', { class: 'pomo-preset-right' },
          h('span', { class: 'pomo-preset-dur' }, `${p.dur}:00`),
          isActive ? h('span', { class: 'pomo-preset-check' }, '✓') : null));
      });

      const addBtn = h('button', {
        class: 'pomo-add-btn', type: 'button',
        onclick: () => { if (closePop) closePop(); openSettingsModal(null); }
      }, '+ Add New Preset');

      const content = h('div', { class: 'pomo-preset-pop' },
        h('div', { class: 'pomo-preset-head' }, 'Select Tag'),
        h('div', { class: 'pomo-preset-list' }, ...items),
        addBtn);
      closePop = popover(anchor, content);
    };

    const openSettingsModal = (initPreset = null) => {
      let selMode = (initPreset && initPreset.type) || TM.type || 'pomodoro';
      let selColor = (initPreset && initPreset.color) || TM.activeColor || '#e03131';
      let selAutoStart = (initPreset && initPreset.autoStart !== undefined) ? initPreset.autoStart : (TM.autoStart !== false);

      const modeField = chipGroup('Timer mode', [
        { v: 'pomodoro', label: 'Pomodoro' },
        { v: 'stopwatch', label: 'Stopwatch' }
      ], selMode, v => { selMode = v; });

      const nameInp = h('input', {
        class: 'inp', type: 'text',
        value: initPreset ? initPreset.name : (TM.activeTag || 'Focus'),
        placeholder: 'e.g. Focus, pre ans reading, Study'
      });
      const nameField = h('div', { class: 'field' }, h('label', null, 'Tag name'), nameInp);
      const colorField = chipGroup('Tag color', SEC_COLORS.map(c => ({ v: c, label: '', swatch: c })), selColor, c => { selColor = c; });

      const durVal = initPreset ? initPreset.dur : Math.round((TM.focusDur || TM.dur || 25 * 60000) / 60000);
      const breakVal = initPreset ? initPreset.breakDur : Math.round((TM.breakDur || 5 * 60000) / 60000);
      const loopsVal = initPreset ? initPreset.loops : (TM.loops || 4);

      const durInp = h('input', { class: 'inp', type: 'number', min: '1', max: '180', value: String(durVal) });
      const breakInp = h('input', { class: 'inp', type: 'number', min: '1', max: '60', value: String(breakVal) });
      const loopsInp = h('input', { class: 'inp', type: 'number', min: '1', max: '12', value: String(loopsVal) });

      const form = h('div', { class: 'pomo-settings-form' },
        modeField, nameField, colorField,
        h('div', { class: 'row two' },
          h('div', { class: 'field' }, h('label', null, 'Focus duration (min)'), durInp),
          h('div', { class: 'field' }, h('label', null, 'Break duration (min)'), breakInp)),
        h('div', { class: 'field' }, h('label', null, 'Number of rounds / loops'), loopsInp),
        chipGroup('Next round', [
          { v: true, label: 'Auto-start next round' },
          { v: false, label: 'Pause after each round' }
        ], selAutoStart, v => { selAutoStart = v; }));

      modal({
        title: 'Timer Settings',
        body: form,
        actions: [
          { label: 'Cancel' },
          {
            label: 'Save', primary: true,
            onClick: () => {
              const name = nameInp.value.trim() || 'Focus';
              const dur = Math.max(1, parseInt(durInp.value, 10) || 25);
              const breakDur = Math.max(1, parseInt(breakInp.value, 10) || 5);
              const loops = Math.max(1, parseInt(loopsInp.value, 10) || 4);

              // Only the name, the colour or "next round" changed: the time goes on (vB50).
              const keep = selMode === TM.type && (selMode === 'stopwatch' ||
                (dur * 60000 === TM.focusDur && breakDur * 60000 === TM.breakDur && loops === TM.loops));
              TM.type = selMode;
              TM.activeTag = name;
              TM.activeColor = selColor;
              TM.focusDur = dur * 60000;
              TM.breakDur = breakDur * 60000;
              TM.loops = loops;
              TM.autoStart = selAutoStart;
              if (!keep) {
                TM.dur = TM.focusDur;
                TM.mode = 'focus';
                TM.round = 1;
                TM.acc = 0;
                TM.running = false;
              }

              if (!TM.presets) TM.presets = [];
              const existing = TM.presets.find(p => p.name.toLowerCase() === name.toLowerCase());
              if (existing) Object.assign(existing, { name, dur, breakDur, color: selColor, loops, type: selMode, autoStart: selAutoStart });
              else TM.presets.push({ id: uid(), name, dur, breakDur, color: selColor, loops, type: selMode, autoStart: selAutoStart });

              tagDot.style.background = selColor;
              tagText.textContent = name;
              if (timerEl) timerEl.classList.remove('done');
              saveTmPrefs();
              tick();
            }
          }
        ]
      });
    };

    const onPlayPause = () => {
      if (TM.running) {
        TM.acc = tmNow();
        TM.running = false;
      } else {
        if (TM.dur && TM.acc >= TM.dur && TM.type !== 'stopwatch') TM.acc = 0;
        TM.t0 = Date.now();
        TM.running = true;
      }
      saveTmPrefs();
      tick();
    };

    const onSkip = () => {
      if (TM.type === 'stopwatch') return;
      const maxRounds = TM.loops || 4;
      const curPreset = (TM.presets || []).find(p => p.name === TM.activeTag);
      const focusMs = TM.focusDur || (curPreset ? curPreset.dur : 25) * 60000;
      const breakMs = TM.breakDur || (curPreset ? curPreset.breakDur : 5) * 60000;

      if (TM.mode === 'focus') {
        const isLast = (TM.round || 1) >= maxRounds;
        TM.mode = isLast ? 'long' : 'break';
        TM.dur = isLast ? (breakMs * 3) : breakMs;
        toast(`Skipped to ${isLast ? 'Long break' : 'Break'}.`, 3000);
      } else {
        const wasLast = TM.mode === 'long' || (TM.round || 1) >= maxRounds;
        if (wasLast) {
          TM.running = false; TM.round = 1; TM.mode = 'focus'; TM.dur = focusMs; TM.acc = 0;
          toast(`All ${maxRounds} rounds completed!`, 4000);
          tick();
          return;
        }
        TM.round = (TM.round || 1) + 1;
        TM.mode = 'focus';
        TM.dur = focusMs;
        toast(`Skipped to Focus round ${TM.round}.`, 3000);
      }
      TM.acc = 0;
      TM.t0 = Date.now();
      if (timerEl) timerEl.classList.remove('done');
      tick();
    };

    const onReset = () => {
      TM.acc = 0; TM.t0 = Date.now(); TM.running = false;
      if (timerEl) timerEl.classList.remove('done');
      saveTmPrefs();
      tick();
    };

    const closeBtn = h('button', { class: 'flip-btn close', type: 'button', title: 'Close timer', html: I.close, onclick: () => toggleTimer(false) });
    const setBtn = h('button', { class: 'flip-btn', type: 'button', title: 'Timer Settings', html: I.settings, onclick: () => openSettingsModal() });
    const skipBtn = h('button', { class: 'flip-btn', type: 'button', title: 'Skip to next stage', html: I.skip, onclick: onSkip });
    const playBtn = h('button', { class: 'flip-btn', type: 'button', title: 'Start / Pause', html: TM.running ? I.pause : I.play, onclick: onPlayPause });
    const stopBtn = h('button', { class: 'flip-btn', type: 'button', title: 'Reset', html: I.stop, onclick: onReset });

    const actions = h('div', { class: 'flip-actions' }, closeBtn, setBtn, skipBtn, playBtn, stopBtn);

    timerEl = h('div', { class: 'timer' + (TM.compact !== false ? '' : ' standard'), title: 'Drag to move · Tap to peek clock' }, leftCol, actions, peekClockEl);
    if (TM.pos) {
      timerEl.style.left = TM.pos.left + 'px';
      timerEl.style.top = TM.pos.top + 'px';
      timerEl.style.right = 'auto';
    }

    let isDown = false, hasMoved = false, startX = 0, startY = 0, elemLeft = 0, elemTop = 0;
    timerEl.addEventListener('pointerdown', e => {
      if (e.target.closest('button')) return;
      isDown = true; hasMoved = false; startX = e.clientX; startY = e.clientY;
      elemLeft = timerEl.offsetLeft; elemTop = timerEl.offsetTop;
      try { timerEl.setPointerCapture(e.pointerId); } catch {}
    });

    timerEl.addEventListener('pointermove', e => {
      if (!isDown) return;
      const dx = e.clientX - startX, dy = e.clientY - startY;
      if (!hasMoved && (Math.abs(dx) > 3 || Math.abs(dy) > 3)) hasMoved = true;
      if (hasMoved) {
        const pad = 6;
        const maxW = (overlay.clientWidth || window.innerWidth) - timerEl.offsetWidth - pad;
        const maxH = (overlay.clientHeight || window.innerHeight) - timerEl.offsetHeight - pad;
        const newLeft = Math.max(pad, Math.min(maxW, elemLeft + dx));
        const newTop = Math.max(pad, Math.min(maxH, elemTop + dy));
        timerEl.style.left = newLeft + 'px';
        timerEl.style.top = newTop + 'px';
        timerEl.style.right = 'auto';
        TM.pos = { left: newLeft, top: newTop };
      }
    });

    const onPointerEnd = e => {
      if (!isDown) return;
      isDown = false;
      try { timerEl.releasePointerCapture(e.pointerId); } catch {}
      if (!hasMoved && !e.target.closest('button')) {
        const now = Date.now();
        if (now - lastTap < 350) {
          TM.compact = !TM.compact;
          timerEl.classList.toggle('standard', !TM.compact);
          lastTap = 0;
          clearTimeout(peekTimeout);
          peekClockEl.style.display = 'none';
          saveTmPrefs();
          tick();
        } else {
          lastTap = now;
          showPeekClock();
        }
      }
    };
    timerEl.addEventListener('pointerup', onPointerEnd);
    timerEl.addEventListener('pointercancel', onPointerEnd);

    // The box gets wider with the hours card: one moved to the right edge stays on the screen.
    const showHours = on => {
      const d = on ? '' : 'none';
      if (hourCard.style.display === d) return;
      hourCard.style.display = d;
      if (on && TM.pos && timerEl.offsetWidth) {
        const max = (overlay.clientWidth || window.innerWidth) - timerEl.offsetWidth - 6;
        if (TM.pos.left > max) { TM.pos.left = Math.max(6, max); timerEl.style.left = TM.pos.left + 'px'; }
      }
    };

    const tick = () => {
      if (!timerEl) return;
      const isWatch = TM.type === 'stopwatch';
      skipBtn.style.display = isWatch ? 'none' : ''; // a stopwatch has no next stage
      if (!isWatch) showHours(false);
      if (isWatch) {
        const s = Math.max(0, Math.floor(tmNow() / 1000));
        hourDigits.textContent = String(Math.floor(s / 3600));
        showHours(s >= 3600);
        leftDigits.textContent = String(Math.floor(s / 60) % 60).padStart(2, '0');
        rightDigits.textContent = String(s % 60).padStart(2, '0');
        roundTag.style.display = 'none';
        statusTag.textContent = 'STOPWATCH';
        statusTag.className = 'flip-status-tag';
      } else {
        let rem = Math.max(0, (TM.dur || 25 * 60000) - tmNow());
        if (TM.running && rem <= 0) {
          beep();
          timerEl.classList.add('done');
          clearTimeout(doneTimeout);
          doneTimeout = setTimeout(() => { if (timerEl) timerEl.classList.remove('done'); }, 3500);

          const maxRounds = TM.loops || 4;
          const curPreset = (TM.presets || []).find(p => p.name === TM.activeTag);
          const focusMs = TM.focusDur || (curPreset ? curPreset.dur : 25) * 60000;
          const breakMs = TM.breakDur || (curPreset ? curPreset.breakDur : 5) * 60000;
          const shouldAutoStart = TM.autoStart !== false;

          if (TM.mode === 'focus') {
            const isLast = (TM.round || 1) >= maxRounds;
            TM.mode = isLast ? 'long' : 'break';
            TM.dur = isLast ? (breakMs * 3) : breakMs;
            toast(`Focus round ${TM.round || 1} completed! ${isLast ? 'Long break' : 'Break'} started.`, 5000);
          } else {
            const wasLast = TM.mode === 'long' || (TM.round || 1) >= maxRounds;
            if (wasLast) {
              TM.running = false; TM.round = 1; TM.mode = 'focus'; TM.dur = focusMs; TM.acc = 0;
              toast(`🎉 All ${maxRounds} rounds completed! Great work!`, 8000);
              tick();
              return;
            }
            TM.round = (TM.round || 1) + 1;
            TM.mode = 'focus';
            TM.dur = focusMs;
            toast(`Break finished! Focus round ${TM.round} started.`, 5000);
          }
          TM.acc = 0; TM.t0 = Date.now(); TM.running = shouldAutoStart; rem = TM.dur;
        }

        const s = Math.max(0, Math.ceil(rem / 1000));
        leftDigits.textContent = String(Math.floor(s / 60)).padStart(2, '0');
        rightDigits.textContent = String(s % 60).padStart(2, '0');
        roundTag.textContent = String(TM.round || 1).padStart(2, '0');
        roundTag.style.display = 'block';
        statusTag.textContent = TM.mode === 'focus' ? 'FOCUS' : (TM.mode === 'long' ? 'LONG BREAK' : 'BREAK');
        statusTag.className = 'flip-status-tag' + (TM.mode !== 'focus' ? ' break-mode' : '');
      }

      if (lastRunning !== TM.running) {
        lastRunning = TM.running;
        playBtn.innerHTML = TM.running ? I.pause : I.play;
        playBtn.classList.toggle('active', TM.running);
      }
      if (TM.running) timerEl.classList.remove('done');
    };

    overlay.append(timerEl);
    tick();
    timerInt = setInterval(tick, 250);
  }

  function destroy() {
    clearInterval(timerInt);
    clearTimeout(peekTimeout);
    clearTimeout(doneTimeout);
  }

  return { toggleTimer, destroy };
}
