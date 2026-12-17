/**
 * Composição do card de identificação — fonte única de verdade.
 *
 * O card é montado em duas camadas sobre o "molde vazado" (moldeCard-hollow.png):
 *   1. a foto do inscrito, recortada em círculo e centralizada;
 *   2. o molde POR CIMA, cujo interior do círculo é transparente — assim a foto
 *      aparece no círculo e o brasão e o "EU VOU!" continuam opacos, cobrindo a foto.
 *
 * Este arquivo é usado pelos três renderizadores (servidor com sharp e as duas
 * prévias em canvas: card individual e ZIP do design), evitando que a geometria
 * saia de sincronia entre eles.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CardRender = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Geometria e estilo, em frações da largura/altura do molde (1080x1920).
  const LAYOUT = {
    // Círculo onde entra a foto. O raio tem uma folga proposital em relação à
    // borda real do buraco do molde: o molde é desenhado por cima, então sobrar
    // alguns pixels de foto não aparece — e assim nunca falta foto na emenda.
    circle: { cx: 0.5, cy: 0.4177083, r: 0.4092593 },
    photoMargin: 4, // px de folga somados ao raio do círculo
    font: {
      family: 'Bebas Neue Cyrillic, Bebas Neue, Poppins, Arial, Helvetica, sans-serif',
      weight: 700,
      size: 0.0333,    // tamanho máximo, em fração da largura
      minSize: 0.02,   // tamanho mínimo, em fração da largura
      avgChar: 0.46,   // largura média de caractere (só para medir no servidor)
      color: '#01234d',
    },
    // Caixas brancas: rótulo (NOME:/GRUPO:/CIDADE:) na linha de cima; o valor é
    // desenhado na linha de BAIXO, alinhado à esquerda com o início do rótulo.
    textLeft: 0.2296296,
    rightPad: 0.0166667,
    fields: [
      { key: 'name', baseline: 0.8307292, right: 0.5166667 },
      { key: 'group', baseline: 0.8817708, right: 0.5018519 },
      { key: 'city', baseline: 0.9328125, right: 0.4888889 },
    ],
  };

  // Nomes longos não cabem na caixa branca: mantém 3 palavras quando a segunda é
  // partícula ("de", "da"...), senão 2.
  const PARTICLES = new Set(['de', 'do', 'da', 'dos', 'das', 'e']);

  function shortName(raw) {
    const parts = String(raw || '').trim().split(/\s+/).filter(Boolean);
    const keep = (parts.length >= 3 && PARTICLES.has(String(parts[1] || '').toLowerCase())) ? 3 : 2;
    return parts.slice(0, keep).join(' ').toUpperCase();
  }

  // Linhas de texto já posicionadas em pixels do molde.
  function textRows(W, H, data) {
    const values = {
      name: shortName(data && data.name),
      group: String((data && data.group) || '').trim().toUpperCase(),
      city: String((data && data.city) || '').trim().toUpperCase(),
    };
    const left = W * LAYOUT.textLeft;
    const pad = W * LAYOUT.rightPad;
    return LAYOUT.fields.map((f) => ({
      text: values[f.key],
      left,
      baseline: H * f.baseline,
      maxWidth: W * f.right - pad - left,
    }));
  }

  // Um único tamanho de fonte para as três linhas: o maior que caiba em todas.
  // `measure(text, size)` devolve a largura em pixels.
  function fitFontSize(rows, W, measure) {
    const max = Math.round(W * LAYOUT.font.size);
    const min = Math.round(W * LAYOUT.font.minSize);
    const fits = (s) => rows.every((r) => !r.text || measure(r.text, s) <= r.maxWidth);
    let size = max;
    while (size > min && !fits(size)) size -= 1;
    return size;
  }

  function font(size) {
    return `${LAYOUT.font.weight} ${size}px ${LAYOUT.font.family}`;
  }

  // No servidor não há métrica de fonte: a largura é aproximada.
  function approxMeasure(text, size) {
    return String(text).length * size * LAYOUT.font.avgChar;
  }

  // Garante as fontes carregadas antes de medir/desenhar no canvas (senão as
  // métricas saem do fallback e o texto pode estourar a caixa).
  async function ensureFonts(W) {
    if (typeof document === 'undefined' || !document.fonts) return;
    const s = Math.round(W * LAYOUT.font.size);
    try {
      await Promise.all([
        document.fonts.load(`${LAYOUT.font.weight} ${s}px "Bebas Neue"`),
        document.fonts.load(`${LAYOUT.font.weight} ${s}px "Poppins"`),
      ]);
    } catch (_) { /* segue com o fallback */ }
  }

  // Desenha o card completo (foto + molde + textos) no canvas.
  function drawCard(ctx, opts) {
    const molde = opts.molde;
    const W = molde.width;
    const H = molde.height;
    const cx = W * LAYOUT.circle.cx;
    const cy = H * LAYOUT.circle.cy;
    const r = W * LAYOUT.circle.r;
    const m = LAYOUT.photoMargin;
    const box = Math.round(r * 2 + m * 2);
    const left = Math.round(cx - r - m);
    const top = Math.round(cy - r - m);

    ctx.clearRect(0, 0, W, H);

    // 1) Foto em "cover", centralizada, limitada ao círculo.
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, r + m, 0, Math.PI * 2);
    ctx.clip();
    const photo = opts.photo;
    if (photo && photo.width && photo.height) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      const scale = Math.max(box / photo.width, box / photo.height);
      const dw = photo.width * scale;
      const dh = photo.height * scale;
      ctx.drawImage(photo, left + box / 2 - dw / 2, top + box / 2 - dh / 2, dw, dh);
    } else {
      ctx.fillStyle = '#e9eef5';
      ctx.fillRect(left, top, box, box);
    }
    ctx.restore();

    // 2) Molde por cima: revela a foto no círculo e preserva brasão e "EU VOU!".
    ctx.drawImage(molde, 0, 0, W, H);

    // 3) Nome/grupo/cidade nas caixas brancas do molde.
    const rows = textRows(W, H, opts);
    const size = fitFontSize(rows, W, (text, s) => {
      ctx.font = font(s);
      return ctx.measureText(text).width;
    });
    ctx.font = font(size);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = LAYOUT.font.color;
    for (const row of rows) {
      if (row.text) ctx.fillText(row.text, row.left, row.baseline);
    }
  }

  return { LAYOUT, shortName, textRows, fitFontSize, font, approxMeasure, ensureFonts, drawCard };
});
