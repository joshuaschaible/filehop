// FileHop's device pictures. The rendered images live in src/devices/*.webp; the vector illustrations
// below (one per kind of computer, silver for Macs and graphite for PCs) stand in if an image can't load.
// window.deviceArt(kind, apple) returns the markup for one device picture.
(function () {
  const W = 160; // every picture uses a 160 x 100 canvas
  const H = 100;

  const FINISH = {
    silver: { top: ['#fbfbfc', '#e2e4e8'], front: ['#e6e8eb', '#b6bac1'], edge: '#c3c6cc', dark: '#a7abb2', shine: 'rgba(255,255,255,.85)', foot: '#cfd2d7' },
    graphite: { top: ['#7a7d83', '#50535a'], front: ['#4a4d53', '#232529'], edge: '#3c3f44', dark: '#18191c', shine: 'rgba(255,255,255,.22)', foot: '#2e3034' },
  };

  const grad = (id, [a, b], vertical = true) =>
    `<linearGradient id="${id}" x1="0" y1="0" x2="${vertical ? 0 : 1}" y2="${vertical ? 1 : 0}"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient>`;

  // Shared pieces: soft floor shadow, a colourful wallpaper for screens, a dark tinted glass panel.
  const defs = `
    <radialGradient id="fh-shadow"><stop offset="0" stop-color="#000" stop-opacity=".32"/><stop offset="1" stop-color="#000" stop-opacity="0"/></radialGradient>
    <linearGradient id="fh-sky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#3f3aa8"/><stop offset=".45" stop-color="#9b54c4"/><stop offset=".8" stop-color="#f08a8a"/><stop offset="1" stop-color="#ffbf86"/>
    </linearGradient>
    <linearGradient id="fh-glass" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1d2230"/><stop offset="1" stop-color="#0b0d12"/></linearGradient>
    <radialGradient id="fh-glow"><stop offset="0" stop-color="#7aa2ff" stop-opacity=".9"/><stop offset="1" stop-color="#7aa2ff" stop-opacity="0"/></radialGradient>
    <linearGradient id="fh-sheen" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".22"/><stop offset=".5" stop-color="#fff" stop-opacity="0"/></linearGradient>
    <symbol id="fh-wall" viewBox="0 0 100 60" preserveAspectRatio="xMidYMid slice">
      <rect width="100" height="60" fill="url(#fh-sky)"/>
      <circle cx="68" cy="33" r="8" fill="#ffe2b8" opacity=".9"/>
      <path d="M0 41 L12 34 L22 38 L36 27 L50 36 L63 30 L77 37 L90 31 L100 35 V60 H0Z" fill="#8b3f9c" opacity=".75"/>
      <path d="M0 49 L16 41 L30 46 L46 37 L62 45 L77 40 L100 47 V60 H0Z" fill="#4b2a7c"/>
      <path d="M0 56 L22 50 L44 55 L66 49 L100 55 V60 H0Z" fill="#2c1b55"/>
    </symbol>`;

  const shadow = (cx, cy, rx, ry) => `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="url(#fh-shadow)"/>`;
  const screen = (x, y, w, h) => `<use href="#fh-wall" x="${x}" y="${y}" width="${w}" height="${h}"/>`
    + `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="url(#fh-sheen)"/>`;

  function art(kind, f, id) {
    const F = FINISH[f];
    const top = `url(#${id}-top)`;
    const front = `url(#${id}-front)`;
    switch (kind) {
      case 'laptop':
        return `${shadow(80, 90, 68, 5)}
          <rect x="31" y="8" width="98" height="67" rx="5.5" fill="${F.edge}"/>
          <rect x="32.3" y="9.3" width="95.4" height="64.4" rx="4.6" fill="#141518"/>
          ${screen(35.5, 12.5, 89, 58)}
          <path d="M17 75.5 H143 L151.5 84.5 Q152 87.5 148.6 87.5 H11.4 Q8 87.5 8.5 84.5 Z" fill="${front}"/>
          <path d="M17 75.5 H143 L144.6 77.3 H15.4 Z" fill="${F.shine}"/>
          <rect x="67" y="75.5" width="26" height="2.6" rx="1.3" fill="${F.dark}"/>`;
      case 'allinone':
        return `${shadow(80, 93, 40, 4)}
          <path d="M71 74 L66 90 H94 L89 74 Z" fill="${front}"/>
          <rect x="56" y="88.6" width="48" height="3.6" rx="1.8" fill="${F.foot}"/>
          <rect x="21" y="5" width="118" height="74" rx="5" fill="${top}"/>
          <rect x="21" y="5" width="118" height="74" rx="5" fill="none" stroke="${F.edge}" stroke-width=".8"/>
          <rect x="24.5" y="8.5" width="111" height="58" rx="2.4" fill="#141518"/>
          ${screen(26.5, 10.5, 107, 54)}
          <rect x="72" y="71" width="16" height="2.2" rx="1.1" fill="${F.dark}" opacity=".55"/>`;
      case 'mini':
        return `${shadow(80, 80, 64, 6)}
          <rect x="22" y="49" width="116" height="28" rx="10" fill="${front}"/>
          <rect x="22" y="36" width="116" height="30" rx="12" fill="${top}"/>
          <rect x="22" y="36" width="116" height="30" rx="12" fill="none" stroke="${F.edge}" stroke-width=".8"/>
          <rect x="30" y="39" width="100" height="6" rx="3" fill="${F.shine}" opacity=".55"/>
          <circle cx="33" cy="71.5" r="1.4" fill="${f === 'silver' ? '#ffffff' : '#9bf5b8'}"/>
          <rect x="108" y="70" width="7" height="2.6" rx="1.3" fill="${F.dark}"/>
          <rect x="118" y="70" width="7" height="2.6" rx="1.3" fill="${F.dark}"/>`;
      case 'studio':
        return `${shadow(80, 90, 54, 5.5)}
          <rect x="33" y="31" width="94" height="55" rx="9" fill="${front}"/>
          <rect x="33" y="17" width="94" height="28" rx="11.5" fill="${top}"/>
          <rect x="33" y="17" width="94" height="28" rx="11.5" fill="none" stroke="${F.edge}" stroke-width=".8"/>
          <rect x="41" y="20" width="78" height="6" rx="3" fill="${F.shine}" opacity=".55"/>
          <rect x="45" y="70" width="3.2" height="8" rx="1.6" fill="${F.dark}"/>
          <rect x="51.5" y="70" width="3.2" height="8" rx="1.6" fill="${F.dark}"/>
          <rect x="59" y="73" width="13" height="2.2" rx="1.1" fill="${F.dark}"/>
          <circle cx="116" cy="75" r="1.4" fill="${f === 'silver' ? '#ffffff' : '#9bf5b8'}"/>`;
      case 'tower': {
        const silver = f === 'silver';
        const frontFace = silver
          ? `<path d="M42 12 L64 17 L64 92 L42 86 Z" fill="${F.top[1]}"/>
             ${Array.from({ length: 13 }, (_, r) => Array.from({ length: 4 }, (_, c) => `<circle cx="${47 + c * 4.6}" cy="${22 + r * 5 + c * 1.1}" r="1.25" fill="${F.dark}" opacity=".7"/>`).join('')).join('')}`
          : `<path d="M42 12 L64 17 L64 92 L42 86 Z" fill="#2b2d32"/>
             ${Array.from({ length: 9 }, (_, r) => `<path d="M46 ${30 + r * 5} L60 ${33.2 + r * 5}" stroke="#141518" stroke-width="1.6" stroke-linecap="round"/>`).join('')}
             <circle cx="53" cy="22" r="2" fill="none" stroke="#9bf5b8" stroke-width="1"/>`;
        const side = silver
          ? `<path d="M64 17 L122 10 L122 85 L64 92 Z" fill="${front}"/>
             <path d="M70 21 L116 15.5 L116 23 L70 28.5 Z" fill="${F.shine}" opacity=".5"/>`
          : `<path d="M64 17 L122 10 L122 85 L64 92 Z" fill="${front}"/>
             <path d="M69 22 L117 16.2 L117 80 L69 86 Z" fill="url(#fh-glass)"/>
             <ellipse cx="93" cy="36" rx="18" ry="12" fill="url(#fh-glow)" opacity=".55"/>
             <circle cx="93" cy="37" r="8.5" fill="none" stroke="#8fb0ff" stroke-opacity=".75" stroke-width="1.3"/>
             <circle cx="93" cy="62" r="8.5" fill="none" stroke="#b48cff" stroke-opacity=".7" stroke-width="1.3"/>
             <path d="M69 22 L117 16.2 L117 30 L69 36 Z" fill="#fff" opacity=".06"/>`;
        return `${shadow(84, 92, 46, 4.5)}
          <path d="M42 12 L100 5.5 L122 10 L64 17 Z" fill="${top}"/>
          ${side}
          ${frontFace}
          <path d="M42 12 L100 5.5 L122 10" fill="none" stroke="${F.shine}" stroke-width=".8"/>`;
      }
      default: // a desktop computer we know nothing more about: a monitor
        return `${shadow(80, 92, 34, 3.5)}
          <rect x="74" y="66" width="12" height="20" fill="${front}"/>
          <path d="M58 87 Q80 83 102 87 V90 H58 Z" fill="${F.foot}"/>
          <rect x="18" y="5" width="124" height="66" rx="4" fill="${F.edge}"/>
          <rect x="19.3" y="6.3" width="121.4" height="63.4" rx="3.2" fill="#141518"/>
          ${screen(22, 9, 116, 58)}`;
    }
  }

  // Build every kind x finish once as a reusable <symbol>, so each card only needs a tiny <use>.
  const kinds = ['laptop', 'allinone', 'mini', 'studio', 'tower', 'desktop'];
  let symbols = '';
  let gradients = '';
  for (const f of Object.keys(FINISH)) {
    for (const k of kinds) {
      const id = `fh-${k}-${f}`;
      gradients += grad(`${id}-top`, FINISH[f].top) + grad(`${id}-front`, FINISH[f].front);
      symbols += `<symbol id="${id}" viewBox="0 0 ${W} ${H}">${art(k, f, id)}</symbol>`;
    }
  }
  const sprite = document.createElement('div');
  // Not display:none: browsers skip gradients defined inside hidden SVG.
  sprite.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden';
  sprite.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="0" height="0" style="position:absolute"><defs>${defs}${gradients}</defs>${symbols}</svg>`;
  document.body.prepend(sprite);

  const drawing = (k, apple) => `<svg viewBox="0 0 ${W} ${H}" aria-hidden="true"><use href="#fh-${k}-${apple ? 'silver' : 'graphite'}"/></svg>`;

  // Rendered pictures (src/devices/*.webp, made with ChatGPT image generation); the drawings above
  // stand in if one can't be loaded.
  window.deviceArt = (kind, apple) => {
    const k = kinds.includes(kind) ? kind : 'desktop';
    return `<img class="dev-img" src="/devices/${k}-${apple ? 'silver' : 'graphite'}.webp" alt="" draggable="false" data-kind="${k}" data-apple="${apple ? 1 : 0}">`;
  };
  document.addEventListener('error', (e) => {
    const img = e.target;
    if (img instanceof HTMLImageElement && img.classList.contains('dev-img')) img.outerHTML = drawing(img.dataset.kind, img.dataset.apple === '1');
  }, true);
}());
