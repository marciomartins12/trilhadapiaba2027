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
// o recorte é feito por DUAS inundações de fundo:
//   1. Do centro do círculo para fora, parando nos pixels de ARTE (anel azul,
//      navy, branco do brasão/texto e amarelo do selo) => marca a área da foto.
//   2. Da borda da imagem para dentro, parando na arte => marca o "fora".
// O furo é tudo que NÃO é alcançável pela borda. Assim, manchas claras/escuras
// da própria foto (céu, sombras, folhagem) que ficaram ilhadas dentro do
// círculo continuam pertencendo ao furo — sem sobras opacas grudadas no anel.
//
// Detalhe importante: NÃO tratamos pixels escuros como arte. As sombras da foto
// são escuras; se virassem "arte", formariam manchas opacas no meio do círculo.
// A barreira real (anel branco/azul/navy + brasão) é suficiente para conter as
// inundações.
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

  const stack = new Int32Array(n);

  // 2) Inunda a partir do centro do círculo: marca a área da foto.
  const inside = new Uint8Array(n);
  let sp = 0;
  const seed = Math.round(H * 0.4177083) * W + Math.round(W * 0.5);
  if (!barrier[seed]) { inside[seed] = 1; stack[sp++] = seed; }
  while (sp > 0) {
    const p = stack[--sp];
    const x = p % W, y = (p - x) / W;
    if (x > 0 && !barrier[p - 1] && !inside[p - 1]) { inside[p - 1] = 1; stack[sp++] = p - 1; }
    if (x < W - 1 && !barrier[p + 1] && !inside[p + 1]) { inside[p + 1] = 1; stack[sp++] = p + 1; }
    if (y > 0 && !barrier[p - W] && !inside[p - W]) { inside[p - W] = 1; stack[sp++] = p - W; }
    if (y < H - 1 && !barrier[p + W] && !inside[p + W]) { inside[p + W] = 1; stack[sp++] = p + W; }
  }

  // 3) Inunda a partir da borda da imagem: marca o que está fora do círculo.
  const outside = new Uint8Array(n);
  let sp2 = 0;
  const pushOut = (p) => { if (!inside[p] && !outside[p]) { outside[p] = 1; stack[sp2++] = p; } };
  for (let x = 0; x < W; x++) { pushOut(x); pushOut((H - 1) * W + x); }
  for (let y = 0; y < H; y++) { pushOut(y * W); pushOut(y * W + W - 1); }
  while (sp2 > 0) {
    const p = stack[--sp2];
    const x = p % W, y = (p - x) / W;
    if (x > 0) pushOut(p - 1);
    if (x < W - 1) pushOut(p + 1);
    if (y > 0) pushOut(p - W);
    if (y < H - 1) pushOut(p + W);
  }

  // 4) Furo = tudo que não é alcançável pela borda (foto + ilhas internas).
  const alpha = Buffer.alloc(n, 255);
  for (let i = 0; i < n; i++) if (!outside[i]) alpha[i] = 0;

  // 5) Suaviza a emenda (3 canais: o blur do sharp promove 1 canal para 3).
  const a3 = Buffer.alloc(n * 3);
  for (let i = 0; i < n; i++) { const v = alpha[i]; a3[i * 3] = v; a3[i * 3 + 1] = v; a3[i * 3 + 2] = v; }
  const blur = await sharp(a3, { raw: { width: W, height: H, channels: 3 } }).blur(0.8).raw().toBuffer();
  const outBuf = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) {
    const p = i * ch;
    outBuf[i * 4] = data[p];
    outBuf[i * 4 + 1] = data[p + 1];
    outBuf[i * 4 + 2] = data[p + 2];
    outBuf[i * 4 + 3] = blur[i * 3];
  }

  await sharp(outBuf, { raw: { width: W, height: H, channels: 4 } }).png().toFile(out);
  console.log(`[molde] moldeCard-hollow.png gerado (${W}x${H})`);
  await ensureMoldeCropMask(true);
  return out;
}

// Gera um OVERLAY de referência para a TELA DE CORTE da foto: recorta o molde
// vazado na caixa do círculo e pinta de VERMELHO translúcido tudo que, dentro do
// círculo, fica coberto pela arte do molde (aro, logo no topo e "EU VOU!" na base).
// Assim, na hora de posicionar a foto, o usuário vê exatamente o que NÃO aparecerá.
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

  const outBuf = Buffer.alloc(box * box * 4);
  for (let y = 0; y < box; y++) {
    for (let x = 0; x < box; x++) {
      const i = y * box + x;
      // Dentro do círculo e opaco no molde => a foto fica escondida atrás da arte.
      const hidden = Math.hypot(x - half, y - half) <= half + 1 && data[i * ch + 3] > 128;
      outBuf[i * 4] = 220;
      outBuf[i * 4 + 1] = 38;
      outBuf[i * 4 + 2] = 38;
      outBuf[i * 4 + 3] = hidden ? 150 : 0;
    }
  }

  await sharp(outBuf, { raw: { width: box, height: box, channels: 4 } }).png().toFile(out);
  console.log(`[molde] moldeCard-crop-mask.png gerado (${box}x${box})`);
  return out;
}

module.exports = { run, syncWebp, ensureMoldeHollow, ensureMoldeCropMask };

if (require.main === module) {
  run().catch(e => { console.error('Erro na otimização:', e); process.exit(1); });
}
