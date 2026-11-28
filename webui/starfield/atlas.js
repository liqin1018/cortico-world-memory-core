import { createGalaxy, orbitFor, overview, sectors } from './scene.js';

const sectorById = new Map(sectors.map(sector => [sector.id, sector]));

export function createOrbitAtlas(canvas, label, { kinds, onSelect, onZoom, onLost }) {
  const galaxy = createGalaxy(canvas);
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const sectorLabels = kinds.map(kind => {
    const element = document.createElement('span');
    element.className = 'orbit-sector';
    element.textContent = kind.label;
    element.dataset.orbitSector = kind.id;
    element.style.setProperty('--signal', sectorById.get(kind.id).color);
    element.setAttribute('aria-hidden', 'true');
    element.hidden = true;
    label.before(element);
    return { id: kind.id, element, card: undefined };
  });
  let cards = [], byId = new Map(), selected, result, hovered, hoverAt, pointer;
  let active = false, lost = false, frame, previous, arrive = 0;
  let clock = Number(sessionStorage.getItem('mcore-orbit-time')) || 0;
  let view = overview;
  const usable = () => active && !lost && !document.hidden && canvas.clientWidth > 0 && canvas.clientHeight > 0;

  function schedule() {
    if (usable() && !frame) frame = requestAnimationFrame(draw);
  }

  function hit(x, y, margin = 15) {
    const bounds = canvas.getBoundingClientRect();
    let found;
    for (const card of cards) {
      const [left, top, depth] = galaxy.project(card);
      const range = Math.hypot(x - bounds.left - left, y - bounds.top - top);
      if (Math.abs(depth) <= 1 && range < margin) { found = card; margin = range; }
    }
    return found;
  }

  function draw(now) {
    frame = 0;
    if (!usable()) { previous = undefined; return; }
    const elapsed = previous === undefined ? 0 : (now - previous) / 1000;
    previous = now;
    clock += elapsed * (motion.matches ? .55 : 1);
    const trace = motion.matches ? 1 : Math.max(0, now - arrive) / 590;
    galaxy.render(view, clock, selected, trace, result);
    for (const { element, card } of sectorLabels) {
      const [left, top, depth] = galaxy.project(card);
      element.hidden = Math.abs(depth) > 1 || left < 15 || left > canvas.clientWidth - 76 || top < 85 || top > canvas.clientHeight - 64;
      if (!element.hidden) element.style.transform = `translate(${left}px,${top}px)`;
    }
    hovered = hoverAt && !pointer ? hit(...hoverAt) : undefined;
    placeLabel(hovered ?? selected ?? result);
    schedule();
  }

  function placeLabel(card) {
    const [left, top, depth] = card ? galaxy.project(card) : [0, 0, Infinity];
    label.hidden = Math.abs(depth) > 1 || left < 8 || left > canvas.clientWidth - 8 || top < 32 || top > canvas.clientHeight - 8;
    canvas.style.cursor = pointer?.dragged ? 'grabbing' : hovered ? 'pointer' : '';
    if (label.hidden) return;
    if (label.textContent !== card.title) label.textContent = card.title;
    label.style.setProperty('--signal', card.sector.color);
    label.style.transform = `translate(${left}px,${top}px)`;
    label.classList.toggle('label-left', left > canvas.clientWidth * .65);
  }

  function resetTime() {
    previous = undefined;
    if (!usable() && frame) { cancelAnimationFrame(frame); frame = 0; }
    schedule();
  }

  function setView(next) { view = next; onZoom(1 / view.distance); schedule(); }
  function zoomBy(factor) {
    setView({ ...view, distance: Math.min(1.8, Math.max(.4, view.distance / factor)) });
  }

  canvas.addEventListener('wheel', event => {
    event.preventDefault();
    zoomBy(Math.exp(Math.max(-.30, Math.min(.30, -event.deltaY * .001))));
  }, { passive: false });
  canvas.addEventListener('pointerdown', event => {
    if (event.button !== 0 || pointer) return;
    hoverAt = hovered = undefined;
    pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, view };
    canvas.setPointerCapture(event.pointerId);
    schedule();
  });
  canvas.addEventListener('pointermove', event => {
    if (!pointer) {
      if (event.pointerType !== 'touch') { hoverAt = [event.clientX, event.clientY]; schedule(); }
      return;
    }
    if (pointer.id !== event.pointerId) return;
    const dx = event.clientX - pointer.x, dy = event.clientY - pointer.y;
    if (!pointer.dragged && Math.hypot(dx, dy) < 5) return;
    pointer.dragged = true;
    canvas.style.cursor = 'grabbing';
    setView({ ...pointer.view, yaw: pointer.view.yaw - dx * .006, pitch: Math.max(.13, Math.min(1.34, pointer.view.pitch + dy * .004)) });
  });
  canvas.addEventListener('pointerup', event => {
    if (pointer?.id !== event.pointerId) return;
    if (!pointer.dragged) {
      const card = hit(event.clientX, event.clientY, event.pointerType === 'touch' ? 21 : 15);
      if (card) onSelect(card.id);
    }
    pointer = undefined;
    schedule();
  });
  canvas.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || !(selected ?? result)) return;
    event.preventDefault();
    event.stopPropagation();
    onSelect((selected ?? result).id);
  });
  canvas.addEventListener('lostpointercapture', () => { pointer = undefined; schedule(); });
  canvas.addEventListener('pointerleave', () => { hoverAt = hovered = undefined; schedule(); });
  canvas.addEventListener('webglcontextlost', () => {
    lost = true;
    resetTime();
    onLost();
  });
  document.addEventListener('visibilitychange', resetTime);
  window.addEventListener('pagehide', () => sessionStorage.setItem('mcore-orbit-time', String(clock)));
  motion.addEventListener('change', resetTime);
  new ResizeObserver(schedule).observe(canvas);
  function watchDensity() {
    matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener('change', () => {
      watchDensity();
      schedule();
    }, { once: true });
  }
  watchDensity();

  return {
    setActive(value) {
      if (active === value) return;
      active = value;
      if (!active) { hoverAt = hovered = undefined; label.hidden = true; }
      else onZoom(1 / view.distance);
      resetTime();
    },
    setCards(nodes) {
      cards = nodes.map(node => {
        const sector = sectorById.get(node.cluster);
        return { ...node, sector, orbit: orbitFor(node.id, sector), title: node.title.replace(/\s+/g, ' ').trim().slice(0, 54) };
      });
      byId = new Map(cards.map(card => [card.id, card]));
      for (const sectorLabel of sectorLabels) {
        const sector = sectorById.get(sectorLabel.id);
        const distance = ({ orbit }) => Math.hypot(orbit.radius - sector.radius, (orbit.angle - sector.angle) * sector.radius);
        sectorLabel.card = cards.reduce((closest, card) => card.sector === sector && (!closest || distance(card) < distance(closest)) ? card : closest, undefined);
      }
      hovered = undefined;
      galaxy.setCards(cards);
    },
    update(id, searching) {
      if (id !== selected?.id) arrive = performance.now();
      selected = byId.get(id);
      result = searching ? cards[0] : undefined;
      schedule();
    },
    reset() { setView(overview); },
    zoomBy,
  };
}
