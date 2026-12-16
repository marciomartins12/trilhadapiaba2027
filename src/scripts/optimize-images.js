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

// Gera (quando faltando/desatualizado) a versão "vazada" do molde do card.
// O interior do círculo (onde entra a foto) fica transparente para que a foto
// apareça através dele, mas preservando o brasão que invade o topo do círculo.
// O servidor e o canvas do navegador desenham a foto e depois esse molde por
// cima, revelando a foto recortada em círculo.
async function ensureMoldeHollow() {
  const src = path.join(imgDir, 'moldeCard.png');
  const out = path.join(imgDir, 'moldeCard-hollow.png');
  if (!fs.existsSync(src)) return null;
  if (fs.existsSync(out) && fs.statSync(src).mtimeMs <= fs.statSync(out).mtimeMs) return out;

  const { data, info } = await sharp(src).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const W = info.width, H = info.height, ch = info.channels;
  // Geometria medida do molde (proporções da largura/altura).
  const CX = W * 0.5, CY = H * 0.4177083, R = W * 0.4092593;
  const N = [1, 35, 77], S = [65, 124, 139]; // navy (silhueta) -> slate (disco)
  const V = [S[0] - N[0], S[1] - N[1], S[2] - N[2]];
  const VV = V[0] * V[0] + V[1] * V[1] + V[2] * V[2];
  const distSeg = (r, g, b) => {
    let t = ((r - N[0]) * V[0] + (g - N[1]) * V[1] + (b - N[2]) * V[2]) / VV;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(r - (N[0] + V[0] * t), g - (N[1] + V[1] * t), b - (N[2] + V[2] * t));
  };
  // Tolerância pequena de propósito: o disco (slate) e a silhueta (navy) são cores
  // chapadas (d≈0), enquanto a borda interna escura do anel (≈ 0,22,53) fica a ~27
  // do navy. Com TOL alta essa borda é removida de forma irregular, deixando uma
  // linha serrilhada. Com TOL baixa ela é preservada inteira e o recorte fica limpo.
  const TOL = 12;
  const inside = (x, y) => { const dx = x - CX, dy = y - CY; return dx * dx + dy * dy <= R * R; };

  // Máscara do "fundo do furo" (disco slate + silhueta navy) dentro do círculo.
  const back = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (!inside(x, y)) continue;
    const i = (y * W + x) * ch;
    if (distSeg(data[i], data[i + 1], data[i + 2]) < TOL) back[y * W + x] = 1;
  }
  // Flood-fill a partir da borda interna do círculo: só o fundo REALMENTE ligado à
  // borda vira transparente. Assim o brasão (que invade o topo) é preservado com
  // contorno suave e seus "buracos" internos não deixam a foto vazar por dentro.
  const reach = new Uint8Array(W * H);
  const stack = new Int32Array(W * H);
  let sp = 0;
  const band = 4;
  const outer = R - band;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = y * W + x;
    if (!back[p] || reach[p]) continue;
    const dx = x - CX, dy = y - CY;
    if (dx * dx + dy * dy >= outer * outer) { reach[p] = 1; stack[sp++] = p; }
  }
  // Segurança: se a faixa não achou semente (borda coberta pela moldura), trata todo
  // o fundo como transparente (comportamento simples, sem preencher buracos).
  if (sp === 0) { for (let p = 0; p < W * H; p++) if (back[p]) reach[p] = 1; }
  while (sp > 0) {
    const p = stack[--sp];
    const y = (p / W) | 0, x = p - y * W;
    if (x > 0 && back[p - 1] && !reach[p - 1]) { reach[p - 1] = 1; stack[sp++] = p - 1; }
    if (x < W - 1 && back[p + 1] && !reach[p + 1]) { reach[p + 1] = 1; stack[sp++] = p + 1; }
    if (y > 0 && back[p - W] && !reach[p - W]) { reach[p - W] = 1; stack[sp++] = p - W; }
    if (y < H - 1 && back[p + W] && !reach[p + W]) { reach[p + W] = 1; stack[sp++] = p + W; }
  }
  for (let p = 0; p < W * H; p++) if (reach[p]) data[p * ch + 3] = 0;

  await sharp(data, { raw: { width: W, height: H, channels: ch } }).png().toFile(out);
  console.log(`[molde] moldeCard-hollow.png gerado (${W}x${H})`);
  return out;
}

module.exports = { run, syncWebp, ensureMoldeHollow };

if (require.main === module) {
  run().catch(e => { console.error('Erro na otimização:', e); process.exit(1); });
}
