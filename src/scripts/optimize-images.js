const path = require('path');
const fs = require('fs');
const sharp = require('sharp');

const imgDir = path.join(__dirname, '..', '..', 'public', 'img');

const targets = [
  { file: 'fundoMato.png',               quality: 72, maxWidth: 1920, force: true },
  { file: 'peixefundo.png',               quality: 82, maxWidth: 1600, force: true },
  { file: 'moldeCard.png',                quality: 80, maxWidth: 1200, force: true },
  { file: 'logo.png',                     quality: 80, maxWidth: 1200, force: true },
  { file: 'modeloPraExibir NoCardDeBaixar.png', quality: 78, maxWidth: 1200, force: true },
  { file: 'rota.png',                     quality: 82, maxWidth: 1600, force: true },
];

function toKB(bytes) { return Math.round(bytes / 1024) + ' KB'; }
function toMB(bytes) { return (bytes / 1024 / 1024).toFixed(2) + ' MB'; }

async function run() {
  const files = fs.readdirSync(imgDir).filter(f => /\.(png|jpe?g)$/i.test(f));
  console.log('Pasta de imagens:', imgDir);
  console.log('Arquivos encontrados:', files.join(', '), '\n');

  let totalBefore = 0;
  let totalAfter = 0;

  for (const f of files) {
    const src = path.join(imgDir, f);
    const stats = fs.statSync(src);
    const ext = path.extname(f).toLowerCase();
    const base = path.basename(f, ext);

    const target = targets.find(t => t.file === f) || { quality: 78, maxWidth: 1600, toFormat: ext === '.jpeg' || ext === '.jpg' ? 'jpeg' : undefined };

    // Passo 1: Converter/copiar imagem original OTIMIZADA mantendo o formato (para fallback)
    const origSize = stats.size;
    totalBefore += origSize;

    let s = sharp(src).rotate();
    const meta = await s.metadata().catch(() => ({}));
    const curW = Number(meta.width) || 0;
    const maxW = Number(target.maxWidth) || 0;
    if (maxW && curW > maxW) s = s.resize({ width: maxW, withoutEnlargement: true });

    const bufOrig = await (target.toFormat === 'jpeg' || ext === '.jpeg' || ext === '.jpg'
      ? s.jpeg({ quality: target.quality || 82, progressive: true, mozjpeg: true }).toBuffer()
      : s.png({ quality: target.quality || 80, compressionLevel: 9, palette: true, effort: 10 }).toBuffer());
    if (bufOrig.length < origSize) {
      fs.writeFileSync(src, bufOrig);
      console.log(`✓ [ORIGINAL] ${f} — ${toKB(origSize)} → ${toKB(bufOrig.length)}  (${((1-bufOrig.length/origSize)*100).toFixed(0)}% menor)`);
    } else {
      console.log(`○ [ORIGINAL] ${f} — manteve ${toKB(origSize)} (já estava bom)`);
    }
    const writtenOrig = fs.statSync(src).size;
    totalAfter += writtenOrig;

    // Passo 2: Gerar versão WebP OTIMIZADA. Além de "não existe" e target.force,
    // regenera quando o PNG/JPG de origem for mais NOVO que o WebP — senão, ao
    // substituir a imagem original, o navegador continuaria recebendo o WebP antigo
    // (o <picture> sempre prefere o .webp).
    const webpFile = path.join(imgDir, `${base}.webp`);
    const webpExiste = fs.existsSync(webpFile);
    const webpDesatualizado = webpExiste && fs.statSync(src).mtimeMs > fs.statSync(webpFile).mtimeMs;
    const needsWebp = target.force || !webpExiste || webpDesatualizado;
    if (needsWebp) {
      let w = sharp(src).rotate();
      if (maxW && curW > maxW) w = w.resize({ width: maxW, withoutEnlargement: true });
      const bufWebp = await w.webp({ quality: target.quality || 76, effort: 6, preset: 'photo' }).toBuffer();
      fs.writeFileSync(webpFile, bufWebp);
      const ratio = ((1 - bufWebp.length / writtenOrig) * 100).toFixed(0);
      console.log(`  └─ [WEBP]     ${base}.webp — ${toKB(bufWebp.length)}  (-${ratio}% vs PNG/JPG atual)`);
    } else {
      const sz = fs.statSync(webpFile).size;
      console.log(`  └─ [WEBP]     ${base}.webp — já existe (${toKB(sz)})`);
    }
  }

  console.log('\n══════════════════════════════════════════');
  console.log('ANTES (todas as imagens originais):', toMB(totalBefore));
  console.log('DEPOIS (originais comprimidas):     ', toMB(totalAfter));
  const savings = totalBefore - totalAfter;
  if (savings > 0) {
    console.log('Economia (só originais):            ', toKB(savings), `(${(savings/totalBefore*100).toFixed(0)}% menor)`);
  }
  console.log('══════════════════════════════════════════');
  console.log('✓ WebP gerado para cada PNG/JPG. Atualize o .css para usar .webp primeiro (fallback .png automatico via media-url).');
}

// Gera apenas os .webp que estão FALTANDO ou DESATUALIZADOS (origem mais nova que
// o webp), sem tocar nos arquivos originais. Chamado no start do servidor: assim,
// ao trocar uma imagem e reiniciar o PM2, o .webp também é refeito. Sem isso o
// <picture> continuaria servindo o .webp antigo e a imagem nova nunca apareceria.
async function syncWebp() {
  if (!fs.existsSync(imgDir)) return { gerados: 0, total: 0 };
  const files = fs.readdirSync(imgDir).filter(f => /\.(png|jpe?g)$/i.test(f));
  let gerados = 0;
  for (const f of files) {
    const src = path.join(imgDir, f);
    const ext = path.extname(f).toLowerCase();
    const base = path.basename(f, ext);
    const target = targets.find(t => t.file === f) || { quality: 78, maxWidth: 1600 };

    const webpFile = path.join(imgDir, `${base}.webp`);
    const webpExiste = fs.existsSync(webpFile);
    if (webpExiste && fs.statSync(src).mtimeMs <= fs.statSync(webpFile).mtimeMs) continue;

    let w = sharp(src).rotate();
    const meta = await w.metadata().catch(() => ({}));
    const curW = Number(meta.width) || 0;
    const maxW = Number(target.maxWidth) || 0;
    if (maxW && curW > maxW) w = w.resize({ width: maxW, withoutEnlargement: true });

    const buf = await w.webp({ quality: target.quality || 76, effort: 6, preset: 'photo' }).toBuffer();
    fs.writeFileSync(webpFile, buf);
    gerados++;
    console.log(`[webp] ${base}.webp regerado (${toKB(buf.length)})`);
  }
  return { gerados, total: files.length };
}

// Gera a versão "vazada" do molde do card: o interior do círculo (onde entra a
// foto) fica transparente, preservando o anel, o brasão e o "EU VOU!" — que
// passam por cima do círculo no molde e por isso continuam opacos.
//
// Como o interior do círculo do molde é uma FOTO de trilha (não uma cor plana),
// o recorte NÃO pode ser feito só por classificação de cor (sombras e folhagem
// viram "arte" por engano). O algoritmo é:
//   1. Inundação do centro do círculo para fora, parando na ARTE (anel azul,
//      navy, branco do brasão/texto e amarelo do selo) => marca a área da foto.
//   2. "keep" = trechos opacos LIGADOS à borda da imagem (anel, brasão, "EU VOU!"
//      e fundo). Tudo o que ficou ILHADO no miolo é resíduo (folhagem que virou
//      "arte") e é descartado — são justamente os "pontinhos" na borda.
//   3. Mede, por ângulo, a borda interna do anel (percentil alto = raio real do
//      círculo), usada só como limite seguro do furo.
//   4. Furo = tudo que NÃO é arte dentro do círculo. Brasão (topo) e "EU VOU!"
//      (base) SÃO arte, então ficam opacos por cima da foto com o contorno exato
//      de cada letra — sem a foto invadir as letras e sem vão entre elas.
async function ensureMoldeHollow(force = false) {
  const src = path.join(imgDir, 'moldeCard.png');
  const out = path.join(imgDir, 'moldeCard-hollow.png');
  if (!fs.existsSync(src)) return null;

  // Reaproveita um vazado já válido (centro do círculo transparente) para não
  // perder o furo quando o mtime do PNG ficar mais novo (como ocorre no deploy).
  if (!force && fs.existsSync(out)) {
    try {
      const sm = await sharp(src).metadata();
      const SW = sm.width || 1080, SH = sm.height || 1920;
      const { data: px } = await sharp(out).ensureAlpha()
        .extract({ left: Math.round(SW * 0.5) - 1, top: Math.round(SH * 0.4177083) - 1, width: 3, height: 3 })
        .raw().toBuffer({ resolveWithObject: true });
      if (px[3] === 0) { await ensureMoldeCropMask(); return out; }
    } catch (_) { return out; }
  }

  const { data, info } = await sharp(src).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const W = info.width, H = info.height, ch = info.channels;
  const n = W * H;
  const cx = W * 0.5, cy = H * 0.4177083;

  // 1) Barreira = só a ARTE do molde (anel azul/navy, branco e amarelo do selo).
  const barrier = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const p = i * ch, R = data[p], G = data[p + 1], B = data[p + 2];
    const mn = R < G ? (R < B ? R : B) : (G < B ? G : B);
    if ((B > R + 30 && B > 120)                 // azul vivo do anel/texto
      || (B > R + 8 && B < 135 && R < 95)       // navy escuro do anel
      || (mn > 165)                             // branco do brasão/texto
      || (R > 190 && G - B > 70 && B < 100)) {  // amarelo do selo
      barrier[i] = 1;
    }
  }

  // 2) Inunda a partir do centro do círculo: marca a área da foto (o "miolo").
  const inside = new Uint8Array(n);
  const stack = new Int32Array(n);
  let sp = 0;
  const seed = Math.round(cy) * W + Math.round(cx);
  if (!barrier[seed]) { inside[seed] = 1; stack[sp++] = seed; }
  while (sp > 0) {
    const p = stack[--sp];
    const x = p % W, y = (p - x) / W;
    if (x > 0 && !barrier[p - 1] && !inside[p - 1]) { inside[p - 1] = 1; stack[sp++] = p - 1; }
    if (x < W - 1 && !barrier[p + 1] && !inside[p + 1]) { inside[p + 1] = 1; stack[sp++] = p + 1; }
    if (y > 0 && !barrier[p - W] && !inside[p - W]) { inside[p - W] = 1; stack[sp++] = p - W; }
    if (y < H - 1 && !barrier[p + W] && !inside[p + W]) { inside[p + W] = 1; stack[sp++] = p + W; }
  }

  // 3) "keep" = trechos opacos LIGADOS à borda da imagem (anel, brasão, "EU VOU!"
  //    e fundo). Os resíduos internos (folhagem que virou "arte") ficam ilhados
  //    e são descartados — são exatamente os "pontinhos" que apareciam na borda.
  const keep = new Uint8Array(n), seen = new Uint8Array(n);
  const st2 = new Int32Array(n), members = new Int32Array(n);
  for (let start = 0; start < n; start++) {
    if (inside[start] || seen[start]) continue;
    let sp2 = 0, mc = 0, border = false;
    st2[sp2++] = start; seen[start] = 1;
    while (sp2 > 0) {
      const p = st2[--sp2]; members[mc++] = p;
      const x = p % W, y = (p - x) / W;
      if (x === 0 || y === 0 || x === W - 1 || y === H - 1) border = true;
      if (x > 0 && !inside[p - 1] && !seen[p - 1]) { seen[p - 1] = 1; st2[sp2++] = p - 1; }
      if (x < W - 1 && !inside[p + 1] && !seen[p + 1]) { seen[p + 1] = 1; st2[sp2++] = p + 1; }
      if (y > 0 && !inside[p - W] && !seen[p - W]) { seen[p - W] = 1; st2[sp2++] = p - W; }
      if (y < H - 1 && !inside[p + W] && !seen[p + W]) { seen[p + W] = 1; st2[sp2++] = p + W; }
    }
    if (border) for (let k = 0; k < mc; k++) keep[members[k]] = 1;
  }

  // 4) Borda interna do anel (por ângulo): distância até a 1ª massa de arte.
  //    O percentil alto descarta os pontinhos e as protrusões (brasão e
  //    "EU VOU!"), devolvendo o raio real do círculo (usado como limite seguro).
  const STEPS = 2880, TAU = Math.PI * 2, maxD = Math.ceil(Math.max(W, H));
  const rawR = new Float32Array(STEPS);
  for (let s = 0; s < STEPS; s++) {
    const ang = (s / STEPS) * TAU, dx = Math.cos(ang), dy = -Math.sin(ang);
    let e = maxD;
    for (let d = 0; d <= maxD; d++) {
      const bx = Math.round(cx + dx * d), by = Math.round(cy + dy * d);
      if (bx < 0 || by < 0 || bx >= W || by >= H) { e = d; break; }
      let cnt = 0;
      for (let k = 0; k < 4; k++) {
        const xx = Math.round(cx + dx * (d + k)), yy = Math.round(cy + dy * (d + k));
        if (xx >= 0 && yy >= 0 && xx < W && yy < H && keep[yy * W + xx]) cnt++;
      }
      if (cnt >= 4) { e = d; break; }
    }
    rawR[s] = e;
  }
  const sortedR = [...rawR].sort((a, b) => a - b);
  const GUARD = sortedR[Math.floor(STEPS * 0.98)] + 3;

  // 5) Furo = tudo que NÃO é arte dentro do círculo. Como o brasão (topo) e o
  //    "EU VOU!" (base) SÃO arte, eles permanecem opacos por cima da foto, com
  //    o contorno exato de cada letra — é uma máscara 2D real, e não um raio por
  //    ângulo (que não consegue representar a forma das letras). Assim a foto
  //    não invade as letras e não sobra vão entre elas.
  const hole = new Uint8Array(n);
  const y0 = Math.max(0, Math.floor(cy - GUARD)), y1 = Math.min(H - 1, Math.ceil(cy + GUARD));
  const x0 = Math.max(0, Math.floor(cx - GUARD)), x1 = Math.min(W - 1, Math.ceil(cx + GUARD));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      if (Math.hypot(x - cx, y - cy) > GUARD) continue;
      const i = y * W + x;
      if (!keep[i]) hole[i] = 1;
    }
  }

  // 6) Fechamento morfológico: remove "pontinhos" (brilhos da folhagem do fundo
  //    lidos como arte) grudados no anel, deixando o contorno liso. O raio é
  //    pequeno de propósito: não afeta o brasão nem as letras do "EU VOU!".
  const KR = 3;
  const bx0 = Math.max(0, x0 - KR), bx1 = Math.min(W - 1, x1 + KR);
  const by0 = Math.max(0, y0 - KR), by1 = Math.min(H - 1, y1 + KR);
  const dil = new Uint8Array(n);
  for (let y = by0; y <= by1; y++) {
    for (let x = bx0; x <= bx1; x++) {
      let v = 0;
      for (let oy = -KR; oy <= KR && !v; oy++) {
        const yy = y + oy; if (yy < 0 || yy >= H) continue;
        const row = yy * W;
        for (let ox = -KR; ox <= KR; ox++) {
          const xx = x + ox; if (xx < 0 || xx >= W) continue;
          if (hole[row + xx]) { v = 1; break; }
        }
      }
      dil[y * W + x] = v;
    }
  }
  const clo = new Uint8Array(n);
  for (let y = by0; y <= by1; y++) {
    for (let x = bx0; x <= bx1; x++) {
      let v = 1;
      for (let oy = -KR; oy <= KR && v; oy++) {
        const yy = y + oy; if (yy < 0 || yy >= H) { v = 0; break; }
        const row = yy * W;
        for (let ox = -KR; ox <= KR; ox++) {
          const xx = x + ox; if (xx < 0 || xx >= W) { v = 0; break; }
          if (!dil[row + xx]) { v = 0; break; }
        }
      }
      clo[y * W + x] = v;
    }
  }

  // 6b) Remove "pontinhos/marcas brancas": pixels de FOLHAGEM clara do molde que
  //     a classificação leu como arte e ficaram presos à borda interna do anel —
  //     sobre a foto aparecem como pequenos dentes/notches claros no contorno.
  //     São manchas CLARAS, pequenas e ENCOSTADAS no furo. Estruturas legítimas e
  //     grandes (brasão, "EU VOU!") são preservadas; textos claros ENCLAUSURADOS na
  //     arte (ex.: letras brancas da faixa do brasão) não tocam o furo e ficam.
  const light = new Uint8Array(n);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (clo[i]) continue;                                        // já é furo
      if (Math.hypot(x - cx, y - cy) > GUARD + 4) continue;        // só na área do círculo
      const p = i * ch, R = data[p], G = data[p + 1], B = data[p + 2];
      if (R > 190 && G - B > 70 && B < 100) continue;              // amarelo do selo "2027"
      if ((R + G + B) / 3 > 110) light[i] = 1;                     // claro (folhagem/branco)
    }
  }
  const seenC = new Uint8Array(n), stC = new Int32Array(n);
  const SPEC = 300;                                                // área máx. de um "pontinho"
  let specks = 0, speckPx = 0;
  for (let s = 0; s < n; s++) {
    if (!light[s] || seenC[s]) continue;
    let spC = 0, touch = false;
    stC[spC++] = s; seenC[s] = 1;
    const comp = [];
    while (spC > 0) {
      const p = stC[--spC]; comp.push(p);
      const x = p % W, y = (p - x) / W;
      for (let oy = -1; oy <= 1; oy++) {
        const yy = y + oy; if (yy < 0 || yy >= H) continue;
        for (let ox = -1; ox <= 1; ox++) {
          const xx = x + ox; if (xx < 0 || xx >= W) continue;
          const ni = yy * W + xx;
          if (clo[ni]) { touch = true; continue; }                 // encosta no furo
          if (light[ni] && !seenC[ni]) { seenC[ni] = 1; stC[spC++] = ni; }
        }
      }
    }
    if (touch && comp.length <= SPEC) {
      for (const p of comp) clo[p] = 1;
      specks++; speckPx += comp.length;
    }
  }
  if (specks) console.log(`[molde] pontinhos claros removidos: ${specks} mancha(s), ${speckPx} px`);

  // 7) Suaviza a emenda (3 canais: o blur do sharp promove 1 canal para 3).
  const a3 = Buffer.alloc(n * 3);
  for (let i = 0; i < n; i++) { const v = clo[i] ? 0 : 255; a3[i * 3] = v; a3[i * 3 + 1] = v; a3[i * 3 + 2] = v; }
  const blur = await sharp(a3, { raw: { width: W, height: H, channels: 3 } }).blur(0.8).raw().toBuffer();

  // 8) Sangria de cor na emenda: o RGB dos pixels na transição do furo herdou a
  //    FOTO de trilha do molde — folhagem clara. Sobre a foto do atleta isso vira
  //    "pontinhos/marcas brancas" ao longo do contorno. Aqui propagamos o RGB da
  //    ARTE (anel/brasão/"EU VOU!" = pixels opacos) para dentro da emenda, de modo
  //    que a mistura da borda use a cor da arte (escura), eliminando o brilho claro.
  const rgb = Buffer.alloc(n * 3);
  for (let i = 0; i < n; i++) { const p = i * ch; rgb[i * 3] = data[p]; rgb[i * 3 + 1] = data[p + 1]; rgb[i * 3 + 2] = data[p + 2]; }
  // Fonte = arte totalmente opaca (clo=0 e alpha=255). Alvo = pixels da emenda
  // (alpha < 255). A propagação é 8-vizinhança, 1px por iteração, para dentro.
  const assigned = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (!clo[i] && blur[i * 3] >= 255) assigned[i] = 1;
  for (let it = 0; it < 8; it++) {
    const snap = Buffer.from(rgb);
    const snapA = Uint8Array.from(assigned);
    let any = false;
    for (let y = by0; y <= by1; y++) {
      for (let x = bx0; x <= bx1; x++) {
        const i = y * W + x;
        if (snapA[i]) continue; // já é arte / já recebeu cor: mantém
        for (let oy = -1; oy <= 1 && !assigned[i]; oy++) {
          const yy = y + oy; if (yy < 0 || yy >= H) continue;
          for (let ox = -1; ox <= 1; ox++) {
            const xx = x + ox; if (xx < 0 || xx >= W) continue;
            const ni = yy * W + xx;
            if (snapA[ni]) { const q = ni * 3; rgb[i * 3] = snap[q]; rgb[i * 3 + 1] = snap[q + 1]; rgb[i * 3 + 2] = snap[q + 2]; assigned[i] = 1; any = true; break; }
          }
        }
      }
    }
    if (!any) break;
  }

  const outBuf = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) {
    outBuf[i * 4] = rgb[i * 3];
    outBuf[i * 4 + 1] = rgb[i * 3 + 1];
    outBuf[i * 4 + 2] = rgb[i * 3 + 2];
    outBuf[i * 4 + 3] = blur[i * 3];
  }

  // PNG SEM perda, porém com compressão no máximo: o default gerava ~5 MB, o que
  // fazia o card demorar a abrir no celular. Com level 9 + effort 10 o arquivo cai
  // para ~600 KB mantendo os pixels IDÊNTICOS (zero risco de artefato no furo).
  await sharp(outBuf, { raw: { width: W, height: H, channels: 4 } })
    .png({ compressionLevel: 9, effort: 10 })
    .toFile(out);
  console.log(`[molde] moldeCard-hollow.png gerado (${W}x${H}, ${(fs.statSync(out).size / 1024).toFixed(0)} KB)`);
  await ensureMoldeCropMask(true);
  return out;
}

// Gera um OVERLAY de referência para a TELA DE CORTE da foto: recorta o molde
// vazado na caixa do círculo e pinta de VERMELHO translúcido o que, dentro do
// círculo, fica coberto pela LOGO (topo) e pelo "EU VOU!" (base) — deixando a
// borda do círculo limpa, como um círculo perfeito.
//
// Por que não marcar também o "aro": o aro é uma faixa FINA (≈ até 13px) colada à
// borda, em volta de TODO o círculo, e com bordas irregulares — marcar isso faz o
// círculo parecer deformado. Já a logo e o "EU VOU!" são manchas ESPESSAS que
// afundam para dentro do círculo. Então medimos, em cada direção (raio), o tamanho
// do trecho opaco colado à borda: trecho FINO = aro (ignora); trecho ESPESSO =
// logo/"EU VOU!" (pinta). Assim a borda fica perfeita e só sobra vermelho em cima
// e embaixo.
//
// O quadrado do corte é 1:1 e corresponde à caixa do círculo (mesma proporção da
// foto no card), então este overlay se alinha à área de seleção em qualquer zoom.
async function ensureMoldeCropMask(force = false) {
  const hollow = path.join(imgDir, 'moldeCard-hollow.png');
  const out = path.join(imgDir, 'moldeCard-crop-mask.png');
  if (!fs.existsSync(hollow)) return null;
  if (!force && fs.existsSync(out) && fs.statSync(out).mtimeMs >= fs.statSync(hollow).mtimeMs) return out;

  const meta = await sharp(hollow).metadata();
  const SW = meta.width || 1080, SH = meta.height || 1920;
  // Mesma geometria do card (public/js/card-render.js — LAYOUT.circle).
  const cx = SW * 0.5, cy = SH * 0.4177083, r = SW * 0.4092593, m = 4;
  const box = Math.round(r * 2 + m * 2);
  const left = Math.round(cx - r - m), top = Math.round(cy - r - m);

  const { data, info } = await sharp(hollow).ensureAlpha()
    .extract({ left, top, width: box, height: box })
    .raw().toBuffer({ resolveWithObject: true });
  const ch = info.channels;
  const half = box / 2;
  const radius = half - m;          // raio do círculo dentro da caixa extraída
  const opaque = (x, y) => x >= 0 && y >= 0 && x < box && y < box && data[((y * box) + x) * ch + 3] > 128;

  // Trecho opaco colado à borda com espessura MENOR que isto é tratado como aro.
  const RING_MAX = 15;

  const red = new Uint8Array(box * box);
  const steps = Math.max(3600, box * 8); // passos angulares (bem finos p/ não falhar pixel)
  for (let s = 0; s < steps; s++) {
    const ang = (s / steps) * Math.PI * 2;
    const dx = Math.cos(ang), dy = -Math.sin(ang);
    let runStart = -1;
    const dMax = Math.ceil(radius);
    for (let d = 0; d <= dMax + 1; d++) {
      const op = d <= radius && opaque(Math.round(half + dx * d), Math.round(half + dy * d));
      if (op) {
        if (runStart < 0) runStart = d;
      } else if (runStart >= 0) {
        // Trecho espesso (logo / "EU VOU!") => pinta; trecho fino (aro) => ignora.
        if (d - runStart > RING_MAX) {
          for (let k = runStart; k < d; k++) {
            const x = Math.round(half + dx * k), y = Math.round(half + dy * k);
            if (x >= 0 && y >= 0 && x < box && y < box) red[y * box + x] = 1;
          }
        }
        runStart = -1;
      }
    }
  }

  // Fecha micro-falhas entre raios vizinhos (1px) para não ficar pontilhado.
  const filled = Uint8Array.from(red);
  for (let y = 0; y < box; y++) {
    for (let x = 0; x < box; x++) {
      if (red[y * box + x]) continue;
      let any = false;
      for (let oy = -1; oy <= 1 && !any; oy++) {
        for (let ox = -1; ox <= 1; ox++) {
          const nx = x + ox, ny = y + oy;
          if (nx >= 0 && ny >= 0 && nx < box && ny < box && red[ny * box + nx]) { any = true; break; }
        }
      }
      if (any) filled[y * box + x] = 1;
    }
  }

  const outBuf = Buffer.alloc(box * box * 4);
  for (let i = 0; i < box * box; i++) {
    outBuf[i * 4] = 220;
    outBuf[i * 4 + 1] = 38;
    outBuf[i * 4 + 2] = 38;
    outBuf[i * 4 + 3] = filled[i] ? 150 : 0;
  }

  await sharp(outBuf, { raw: { width: box, height: box, channels: 4 } }).png().toFile(out);
  console.log(`[molde] moldeCard-crop-mask.png gerado (${box}x${box})`);
  return out;
}

module.exports = { run, syncWebp, ensureMoldeHollow, ensureMoldeCropMask };

if (require.main === module) {
  run().catch(e => { console.error('Erro na otimização:', e); process.exit(1); });
}
