import * as THREE from './three.module.min.js';

export const sectors = [
  { id: 'fact', color: '#7ddacb', angle: 2.6, radius: 247 },
  { id: 'self', color: '#c3acfa', angle: 4.2, radius: 139 },
  { id: 'episode', color: '#91beff', angle: 5.75, radius: 234 },
  { id: 'promise', color: '#f0c87f', angle: .34, radius: 165 },
  { id: 'note', color: '#e5a2b4', angle: 1.34, radius: 286 },
];

const sceneRadius = 368;
const tau = Math.PI * 2;
const orbitRadii = [90, 200, 324];
const orbitPeriods = [116, 228, 432];
const armRate = tau / 640;
const bulgeSize = 1;
const memoryGlow = .23;
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const mix = (from, to, fraction) => from + (to - from) * fraction;
const ease = fraction => {
  const bounded = clamp(fraction, 0, 1);
  return bounded * bounded * (3 - 2 * bounded);
};

function randomFrom(seed) {
  return () => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296);
}

function orbitPeriod(radius) {
  const index = radius <= orbitRadii[1] ? 0 : 1;
  const fraction = (radius - orbitRadii[index]) / (orbitRadii[index + 1] - orbitRadii[index]);
  return orbitPeriods[index] * (orbitPeriods[index + 1] / orbitPeriods[index]) ** fraction;
}

export function orbitFor(id, sector) {
  let seed = 2166136261;
  for (const character of id) seed = Math.imul(seed ^ character.charCodeAt(0), 16777619);
  const random = randomFrom(seed);
  random();
  const radius = clamp(sector.radius + (random() - .5) * 191, orbitRadii[0], orbitRadii[2]);
  const angle = sector.angle + (random() - .5) * 1.60;
  const height = (random() + random() - 1) * 21;
  return { radius, angle, height, period: orbitPeriod(radius) };
}

export function orbitPosition(orbit, seconds) {
  const angle = orbit.angle + seconds * tau / orbit.period;
  return [Math.cos(angle) * orbit.radius, orbit.height, Math.sin(angle) * orbit.radius];
}

export const overview = { yaw: .17, pitch: .59, distance: 1 };

export function linksFor(selected, memories) {
  if (!selected) return [];
  const related = memories.filter(memory => memory !== selected);
  const recorded = related.filter(memory => selected.related.includes(memory.id) || memory.related.includes(selected.id));
  const topical = related.filter(memory => !recorded.includes(memory) && memory.tags.some(tag => selected.tags.includes(tag))).slice(0, 3);
  return [...recorded.map(memory => ({ memory, recorded: true })), ...topical.map(memory => ({ memory, recorded: false }))];
}

function tint(hex) {
  return new THREE.Color(hex).convertLinearToSRGB().toArray();
}

function sprites(particles, kind, pixelHeight, density, elapsed) {
  const geometry = new THREE.BufferGeometry();
  for (const field of ['position', 'shade', 'profile']) {
    geometry.setAttribute(field, new THREE.Float32BufferAttribute(particles.flatMap(particle => particle[field]), 3));
  }
  geometry.setAttribute('orbitRate', new THREE.Float32BufferAttribute(particles.map(particle => particle.rate ?? 0), 1));
  const material = new THREE.ShaderMaterial({
    transparent: true, depthTest: false, depthWrite: false, blending: THREE.AdditiveBlending,
    uniforms: { pixelHeight, density, elapsed, armRate: { value: armRate }, kind: { value: kind }, glowAmount: { value: memoryGlow } },
    vertexShader: `
      attribute vec3 shade;
      attribute vec3 profile;
      attribute float orbitRate;
      varying vec3 hue;
      varying vec2 optics;
      uniform float pixelHeight, density, kind, elapsed, armRate;
      vec2 turn(vec2 point, float angle) {
        float c = cos(angle), s = sin(angle);
        return mat2(c, s, -s, c) * point;
      }
      float armAngle(vec2 point) {
        return atan(point.y, point.x + 0.001) - log(max(12.0, length(point)) / 32.0) * 1.27;
      }
      float dust(vec3 at) {
        if (at.y >= 5.0) return 1.0;
        vec3 hit = mix(at, cameraPosition, clamp((5.0 - at.y) / max(1.0, cameraPosition.y - at.y), 0.0, 1.0));
        float r = length(hit.xz);
        vec2 lanePoint = turn(hit.xz, -elapsed * armRate);
        float twist = armAngle(lanePoint);
        float grit = 0.64 + 0.21 * sin(lanePoint.x * 0.12 + sin(lanePoint.y * 0.16)) + 0.14 * sin(lanePoint.y * 0.31 + lanePoint.x * 0.20);
        float ripple = sin((twist - 0.24) * 1.5);
        float lane = exp(-18.0 * ripple * ripple) * smoothstep(23.0, 58.0, r) * (1.0 - smoothstep(246.0, 350.0, r));
        float seam = lanePoint.y - 14.0 + lanePoint.x * 0.17 + 3.2 * sin(lanePoint.x * 0.17);
        float foreground = exp(-seam * seam / 26.0 - lanePoint.x * lanePoint.x / 820.0);
        return 1.0 - min(0.80, (lane * 0.78 + foreground * 0.91) * grit);
      }
      void main() {
        vec3 at = position;
        if (orbitRate > 0.0) at.xz = turn(at.xz, elapsed * orbitRate);
        vec4 view = kind > 2.5 ? vec4(at, 1.0) : modelViewMatrix * vec4(at, 1.0);
        gl_Position = projectionMatrix * view;
        float size = profile.x * pixelHeight / max(1.0, -view.z);
        gl_PointSize = kind > 1.5 && kind < 2.5 ? clamp(size, 11.0 * density, 24.0 * density) : clamp(size, density, 116.0 * density);
        hue = shade;
        float depthShade = kind < 1.5 ? dust(at) * mix(1.0, 0.72, smoothstep(740.0, 1080.0, -view.z)) : 1.0;
        float armLight = 1.0;
        if (kind < 0.5 && orbitRate > 0.0) {
          float phase = armAngle(at.xz) - elapsed * armRate;
          float ripple = sin(phase * 1.5);
          armLight = 0.42 + 0.58 * exp(-4.0 * ripple * ripple);
        }
        optics = vec2(profile.y * depthShade * armLight, profile.z);
      }`,
    fragmentShader: `
      uniform float kind, glowAmount;
      varying vec3 hue;
      varying vec2 optics;
      void main() {
        vec2 uv = gl_PointCoord - 0.5;
        float radius = length(uv);
        if (radius > 0.499) discard;
        float glow = exp(-18.0 * radius * radius);
        float envelope = 1.0 - smoothstep(0.26, 0.5, radius);
        if (kind > 1.5 && kind < 2.5) {
          float edge = fwidth(radius) * 0.72;
          float heart = 1.0 - smoothstep(0.115 - edge, 0.115 + edge, radius);
          float rim = 1.0 - smoothstep(edge, edge * 2.2, abs(radius - 0.34));
          vec3 light = vec3(1.0, 0.99, 0.96) * heart * 0.92 + mix(vec3(0.83, 0.89, 1.0), hue, optics.y) * glow * glowAmount * (0.48 + optics.y) + hue * rim * optics.y * 0.32;
          float coverage = max(light.r, max(light.g, light.b));
          gl_FragColor = vec4(light / max(coverage, 0.001), optics.x * envelope * coverage);
        } else {
          float strength = kind > 0.5 && kind < 1.5 ? glow : exp(-20.0 * radius * radius);
          gl_FragColor = vec4(hue, optics.x * strength * envelope);
        }
      }`,
  });
  const object = new THREE.Points(geometry, material);
  object.frustumCulled = false;
  return object;
}

function atmosphere(detail) {
  const random = randomFrom(98215);
  const cool = ['#7793b5', '#879cba', '#b5c4d6', '#c6b8ad', '#d7d3cc'].map(tint);
  const warm = ['#d8ad80', '#e8c7a2', '#f5e4c9', '#fff2da'].map(tint);
  const mist = ['#71999f', '#85819b', '#65949e'].map(tint);
  const stars = [], haze = [], sky = [];
  const scatter = () => random() + random() + random() - 1.5;
  for (let index = 0; index < 21000 * detail; index += 1) {
    const radius = 11 + random() ** 1.32 * sceneRadius;
    const arm = index % 3;
    const spine = arm * tau / 3 + Math.log(radius / 32) * 1.27;
    const clump = (.67 + .33 * Math.sin(radius * .057 + arm * 2.1) ** 2) * (arm === 1 ? .65 : 1);
    const loose = index % 7 < 2;
    const angle = spine + (loose ? random() * tau : scatter() * (.29 + 53 / (radius + 70)));
    const position = [Math.cos(angle) * radius, scatter() * (12 + radius * .043), Math.sin(angle) * radius];
    const edge = (1 - ease((radius - 246) / 136)) * clump;
    const palette = radius < 95 && index % 3 ? warm : cool;
    const shade = palette[index % palette.length];
    stars.push({ position, shade, rate: tau / orbitPeriod(radius), profile: [1.3 + random() ** 2.8 * 2.1, edge * (.18 + random() ** 2 * .41) * (loose ? .72 : 1), 0] });
    if (index % 12 === 0 && radius > 45 && !loose) haze.push({ position, shade: mist[arm], rate: armRate, profile: [10 + random() ** 1.4 * 48, edge * (.022 + random() ** 3 * .043) / detail, 0] });
  }
  for (let index = 0; index < 4100 * detail; index += 1) {
    const radius = (4 + random() ** 1.55 * 78) * bulgeSize;
    const angle = random() * tau;
    const position = [Math.cos(angle) * radius * 1.09 + 1.4, scatter() * (5 + radius * .25), Math.sin(angle) * radius * .79];
    const bright = (.053 + .33 * Math.exp(-radius / (23 * bulgeSize)) + random() ** 4 * .17) / detail;
    const shade = warm[index % warm.length];
    stars.push({ position, shade, profile: [1.25 + random() ** 2.8 * 2.65, bright, 0] });
    if (index % 8 === 0) haze.push({ position, shade, profile: [(12 + random() ** 2 * 53) * bulgeSize, bright * (radius < 28 * bulgeSize ? .068 : .044), 0] });
  }
  for (let index = 0; index < 2300 * detail; index += 1) {
    const position = [(random() - .5) * 3030, (random() - .5) * 860, -1100];
    sky.push({ position, shade: cool[index % cool.length], profile: [1.6 + random() ** 5 * 3, .075 + random() ** 2.5 * .24, 0] });
  }
  for (const [radius, angle, shade] of [[104, 1.42, mist[0]], [157, 2.45, mist[2]], [220, 4.16, mist[0]], [263, 5.9, mist[1]]]) {
    const rate = tau / orbitPeriod(radius);
    for (let index = 0; index < 44 * detail; index += 1) {
      const spread = scatter();
      const distance = radius + spread * 26;
      const bearing = angle + spread * .29 + scatter() * .18;
      const position = [Math.cos(bearing) * distance, scatter() * 15 - 5, Math.sin(bearing) * distance];
      haze.push({ position, shade, rate, profile: [12 + random() ** 1.7 * 39, (.032 + random() ** 2 * .064) / detail, 0] });
    }
  }
  return { stars, haze, sky };
}

export function createGalaxy(canvas) {
  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: 'low-power' });
  renderer.setClearColor(0, 0);
  const camera = new THREE.PerspectiveCamera(40, 1, 2, 3800);
  const scene = new THREE.Scene();
  const ray = new THREE.Vector3();
  const pixelHeight = { value: 1 };
  const density = { value: 1 };
  const elapsed = { value: 0 };
  const detail = (navigator.deviceMemory ?? 8) <= 4 || (navigator.hardwareConcurrency ?? 8) <= 4 ? .53 : 1;
  const { stars, haze, sky } = atmosphere(detail);
  const far = sprites(sky, 3, pixelHeight, density, elapsed), disk = sprites(stars, 0, pixelHeight, density, elapsed), veil = sprites(haze, 1, pixelHeight, density, elapsed);
  let memories = [], dots, positions;
  const projections = new Map();
  const tracer = new THREE.Group();
  disk.renderOrder = 1;
  veil.renderOrder = 1;
  tracer.renderOrder = 3;
  scene.add(far, disk, veil, tracer);

  let activeKey, width = 0, height = 0;
  function setCards(cards) {
    if (dots) { scene.remove(dots); dots.geometry.dispose(); dots.material.dispose(); }
    memories = cards;
    projections.clear();
    activeKey = undefined;
    dots = sprites(memories.map(memory => ({ position: orbitPosition(memory.orbit, 0), shade: tint(memory.sector.color), profile: [0, 0, 0] })), 2, pixelHeight, density, elapsed);
    positions = dots.geometry.getAttribute('position').setUsage(THREE.DynamicDrawUsage);
    dots.renderOrder = 5;
    scene.add(dots);
  }
  function render(view, time, selected, lineProgress, result) {
    const newWidth = canvas.clientWidth, newHeight = canvas.clientHeight;
    const newDensity = Math.min(window.devicePixelRatio || 1, 2);
    if (!newWidth || !newHeight) return;
    elapsed.value = time;
    if (width !== newWidth || height !== newHeight || newDensity !== density.value) {
      width = newWidth;
      height = newHeight;
      camera.setViewOffset(width, height, 0, width > height ? height * .048 : 0, width, height);
      density.value = newDensity;
      renderer.setDrawingBufferSize(width, height, newDensity);
      pixelHeight.value = height * newDensity / (2 * Math.tan(camera.fov * Math.PI / 360));
    }
    const radius = Math.max(720, (camera.aspect < 1 ? mix(1180, 1410, camera.aspect) : 1410) / camera.aspect) * view.distance;
    const pitch = clamp(view.pitch - clamp((camera.aspect - 1.75) * .21, 0, .14) + clamp(1 - camera.aspect, 0, .7) * .18, .13, 1.34);
    camera.position.set(radius * Math.sin(view.yaw) * Math.cos(pitch), radius * Math.sin(pitch), radius * Math.cos(view.yaw) * Math.cos(pitch));
    camera.lookAt(0, 0, 0);
    camera.rotateZ(.25);
    camera.updateMatrixWorld();

    const key = `${selected?.id ?? ''}|${result?.id ?? ''}`;
    if (key !== activeKey) {
      activeKey = key;
      for (const line of [...tracer.children]) {
        tracer.remove(line);
        line.geometry.dispose();
        line.material.dispose();
      }
      const links = linksFor(selected, memories);
      const markers = dots.geometry.getAttribute('profile');
      for (const [index, memory] of memories.entries()) {
        const focused = memory === selected || memory === result;
        const brightness = focused ? 1.07 : .83 + .16 * Math.exp(-memory.days / 30);
        markers.setXYZ(index, (12 + memory.weight * 13) * (focused ? 1.36 : 1), brightness, focused ? .82 : .04);
      }
      markers.needsUpdate = true;
      for (const { memory, recorded } of links) {
        const parameters = { color: recorded ? '#c6ddf2' : '#8daab4', opacity: recorded ? .56 : .41, transparent: true, depthWrite: false };
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(23 * 3), 3));
        geometry.setAttribute('lineDistance', new THREE.BufferAttribute(new Float32Array(23), 1));
        const line = new THREE.Line(geometry, recorded ? new THREE.LineBasicMaterial(parameters) : new THREE.LineDashedMaterial({ ...parameters, dashSize: 4, gapSize: 5 }));
        line.frustumCulled = false;
        line.userData.memory = memory;
        tracer.add(line);
      }
    }
    for (const [index, memory] of memories.entries()) {
      positions.setXYZ(index, ...orbitPosition(memory.orbit, time));
      const position = ray.fromBufferAttribute(positions, index).toArray();
      projections.set(memory, { position, screen: projectPoint(position) });
    }
    positions.needsUpdate = true;
    for (const line of tracer.children) {
      const from = projections.get(selected).position, to = projections.get(line.userData.memory).position;
      const path = line.geometry.getAttribute('position'), distances = line.geometry.getAttribute('lineDistance');
      let previous = from, distance = 0;
      for (let step = 0; step < 23; step += 1) {
        const part = step / 22;
        const point = [mix(from[0], to[0], part), mix(from[1], to[1], part) + 48 * part * (1 - part), mix(from[2], to[2], part)];
        distance += Math.hypot(...point.map((value, index) => value - previous[index]));
        path.setXYZ(step, ...point);
        distances.setX(step, distance);
        previous = point;
      }
      path.needsUpdate = distances.needsUpdate = true;
      line.material.opacity = (line.material.isLineDashedMaterial ? .41 : .56) * ease(lineProgress);
    }
    renderer.render(scene, camera);
  }

  function projectPoint(position) {
    ray.set(...position).project(camera);
    return [(ray.x * .5 + .5) * width, (.5 - ray.y * .5) * height, ray.z];
  }

  return { setCards, render, project: entry => projections.get(entry)?.screen ?? [0, 0, Infinity] };
}
