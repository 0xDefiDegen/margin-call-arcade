const REELS = ['asset', 'direction', 'leverage', 'takeProfitPct'];
const CRUISE_MS = 1450;
const STOPS = [950, 1720, 2460, 3200];
const ROW_MS = 125;
const ENDS = { asset: 'BTC', direction: null, leverage: null, takeProfitPct: null };

function faceValue(kind, value) {
  if (kind === 'asset') return value === 'ETH' ? ['ETH', 'Ξ'] : ['BTC', '₿'];
  if (kind === 'direction') {
    if (value === 'up') return ['UP', ''];
    if (value === 'down') return ['DOWN', ''];
    return ['Up/Down', ''];
  }
  if (kind === 'takeProfitPct') {
    return Number.isSafeInteger(value) && value >= 50 && value <= 1000 ? [`${value}%`, ''] : ['Target', '%'];
  }
  return Number.isSafeInteger(value) && value > 0 ? [`${value}×`, ''] : ['Boost', '×'];
}

function paint(face, kind, value) {
  const [label, symbol] = faceValue(kind, value);
  const reading = face.querySelector('strong');
  if (reading.textContent !== label) {
    if ((kind === 'leverage' || kind === 'takeProfitPct') && !symbol) {
      const unit = face.ownerDocument.createElement('span');
      unit.className = 'reel-unit';
      unit.textContent = label.slice(-1);
      const digits = label.slice(0, -1);
      reading.textContent = digits;
      reading.append(unit);
      reading.style.setProperty('--reel-digits', String(digits.length));
    } else {
      reading.textContent = label;
      reading.style.removeProperty('--reel-digits');
    }
  }
  const icon = face.querySelector('.drum-icon');
  if (icon) icon.textContent = symbol;
  if (kind === 'direction' && (value === 'up' || value === 'down')) {
    face.dataset.symbol = value;
  } else {
    delete face.dataset.symbol;
  }
}

function passingValue(kind, index, bounds) {
  if (kind === 'asset') return 'BTC';
  if (kind === 'direction') {
    const sides = bounds.directions;
    return sides[(index % sides.length + sides.length) % sides.length];
  }
  if (kind === 'takeProfitPct') return 50 + ((index * 137 % 951 + 951) % 951);
  if (!bounds.width) return null;
  const { min, width } = bounds;
  return min + ((index * 97 % width + width) % width);
}

function movementBounds(options) {
  const { minLeverage = 1, maxLeverage, directions } = options ?? {};
  const width = Number.isSafeInteger(minLeverage) && Number.isSafeInteger(maxLeverage) &&
    minLeverage >= 1 && maxLeverage >= minLeverage ? maxLeverage - minLeverage + 1 : 0;
  const sides = Array.isArray(directions) ? directions.filter(side => side === 'up' || side === 'down') : [];
  return { min: minLeverage, width, directions: sides.length ? sides : ['up', 'down'] };
}

function createTrack(reel) {
  const { drum, strip, face } = reel;
  const track = drum.ownerDocument.createElement('div');
  track.className = 'drum-motion';
  track.setAttribute('aria-hidden', 'true');
  Object.assign(track.style, {
    position: 'absolute', left: '0', top: '0', pointerEvents: 'none', willChange: 'transform',
  });
  const cells = Array.from({ length: 5 }, () => {
    const cell = face.cloneNode(true);
    cell.querySelector('strong').removeAttribute('id');
    Object.assign(cell.style, { width: '100%', boxSizing: 'border-box', flexShrink: '0' });
    track.append(cell);
    return cell;
  });
  const previous = { visibility: strip.style.visibility, drumPosition: drum.style.position };
  if (drum.ownerDocument.defaultView.getComputedStyle(drum).position === 'static') drum.style.position = 'relative';
  drum.append(track);
  strip.style.visibility = 'hidden';
  return { track, cells, previous, lastIndex: null };
}

function placeTrack(reel, motion, phase, bounds, destination) {
  const index = Math.floor(phase);
  const { face, drum, kind } = reel;
  const { track, cells } = motion;
  const showing = face.getBoundingClientRect();
  const window = drum.getBoundingClientRect();
  const stride = showing.height;
  const x = showing.left - window.left - drum.clientLeft;
  const y = showing.top - window.top - drum.clientTop - (2 + phase - index) * stride;
  track.style.transform = `translate3d(${x}px, ${y}px, 0)`;
  if (motion.width !== showing.width) {
    motion.width = showing.width;
    track.style.width = `${showing.width}px`;
  }
  if (motion.stride !== stride) {
    motion.stride = stride;
    for (const cell of cells) cell.style.height = `${stride}px`;
  }
  if (motion.lastIndex !== index || motion.destination !== destination) {
    motion.lastIndex = index;
    motion.destination = destination;
    cells.forEach((cell, position) => {
      const row = index + position - 2;
      const value = destination && row === destination.row
        ? destination.value
        : passingValue(kind, row, bounds);
      paint(cell, kind, value);
    });
  }
}

function removeTrack(reel, motion) {
  if (!motion) return;
  motion.track.remove();
  reel.strip.style.visibility = motion.previous.visibility;
  reel.drum.style.position = motion.previous.drumPosition;
}

export function createReels(root) {
  const view = root.ownerDocument.defaultView;
  const motionPreference = view.matchMedia('(prefers-reduced-motion: reduce)');
  const reels = REELS.map(kind => {
    const panel = root.querySelector(`[data-reel="${kind}"]`);
    const drum = panel.querySelector('.drum-window');
    const strip = drum.querySelector('.drum-strip');
    const face = strip.querySelector('.drum-face');
    return { kind, panel, drum, strip, face };
  });
  let active = null;

  function drawFace(reel, outcome) {
    const { kind, panel, face } = reel;
    const value = outcome?.[kind] ?? ENDS[kind];
    paint(face, kind, value);
    if (kind === 'direction' && (value === 'up' || value === 'down')) panel.dataset.symbol = value;
    else delete panel.dataset.symbol;
    if (kind === 'asset') {
      const icon = faceValue(kind, value)[1];
      panel.querySelectorAll('.drum-peek').forEach(peek => { peek.textContent = icon; });
    }
  }

  function stopReel(run, i, outcome) {
    const reel = reels[i];
    removeTrack(reel, run.motions[i]);
    run.motions[i] = null;
    reel.panel.classList.remove('is-rolling', 'is-landing');
    drawFace(reel, outcome);
  }

  function finish(run, outcome, completed) {
    if (active !== run) return;
    active = null;
    view.cancelAnimationFrame(run.frame);
    view.clearTimeout(run.timer);
    reels.forEach((_, i) => stopReel(run, i, outcome));
    root.classList.remove('is-spinning');
    root.removeAttribute('aria-busy');
    run.resolve?.(completed);
  }

  function show(outcome) {
    if (active) finish(active, outcome, false);
    else reels.forEach(reel => drawFace(reel, outcome));
  }

  function frame(run, now) {
    if (active !== run) return;
    if (motionPreference.matches) {
      if (run.landing) finish(run, run.landing.outcome, true);
      else reels.forEach((_, i) => stopReel(run, i, null));
      return;
    }
    const phase = Math.max(0, now - run.started) / ROW_MS;
    for (let i = 0; i < reels.length; i += 1) {
      const motion = run.motions[i];
      if (!motion) continue;
      if (!run.landing || now < run.landing.time) {
        placeTrack(reels[i], motion, phase, run.bounds);
        continue;
      }
      if (reels[i].panel.classList.replace('is-rolling', 'is-landing')) {
        motion.lastIndex = null;
      }
      const { time, startPhase, targets, outcome } = run.landing;
      const progress = Math.max(0, (now - time) / STOPS[i]);
      if (progress >= 1) {
        stopReel(run, i, outcome);
        continue;
      }
      const target = targets[i];
      const eased = progress * (2 - progress);
      const position = startPhase + eased * (target.row - startPhase);
      placeTrack(reels[i], motion, position, run.bounds, target);
    }
    if (run.landing && run.motions.every(motion => !motion)) {
      finish(run, run.landing.outcome, true);
    } else {
      run.frame = view.requestAnimationFrame(time => frame(run, time));
    }
  }

  function start(options) {
    if (active) return false;
    const run = {
      started: view.performance.now(), bounds: movementBounds(options), motions: [],
    };
    active = run;
    root.setAttribute('aria-busy', 'true');
    root.classList.add('is-spinning');
    reels.forEach(reel => drawFace(reel, null));
    if (!motionPreference.matches) {
      run.motions = reels.map(reel => {
        reel.panel.classList.add('is-rolling');
        return createTrack(reel);
      });
      frame(run, run.started);
    }
    return true;
  }

  function land(outcome) {
    if (!active) return Promise.resolve(false);
    const run = active;
    if (run.promise) return run.promise;
    if (motionPreference.matches || run.motions.every(motion => !motion)) {
      finish(run, outcome, true);
      return Promise.resolve(true);
    }
    const now = view.performance.now();
    const time = Math.max(now, run.started + CRUISE_MS);
    const startPhase = (time - run.started) / ROW_MS;
    run.landing = {
      time, startPhase, outcome,
      targets: reels.map((reel, i) => ({
        row: Math.round(startPhase + STOPS[i] / (2 * ROW_MS)),
        value: outcome?.[reel.kind] ?? ENDS[reel.kind],
      })),
    };
    run.promise = new Promise(resolve => { run.resolve = resolve; });
    // Finish from the elapsed clock when animation frames are suspended in a background tab.
    run.timer = view.setTimeout(() => finish(run, outcome, true), time - now + STOPS.at(-1) + 80);
    return run.promise;
  }

  return { show, start, land, cancel: () => show(null) };
}
