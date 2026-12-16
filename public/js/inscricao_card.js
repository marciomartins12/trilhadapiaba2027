(function(){
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
  function init() {
  const composer = document.getElementById('card-composer');
  const canvas = document.getElementById('card-canvas');
  const downloadBtn = document.getElementById('download-card');
  if (!composer || !canvas) return;
  // Obter ID de forma resiliente: atributo data-id ou URL
  let regId = (composer.getAttribute('data-id') || '').trim();
  if (!regId) {
    const m = (window.location.pathname || '').match(/\/inscricao\/card\/(\d+)/);
    if (m) regId = m[1];
  }
  if (!regId) {
    console.error('ID da inscrição não encontrado na página.');
    const msg = document.createElement('p');
    msg.style.marginTop = '12px';
    msg.style.color = '#ffd9d9';
    msg.textContent = 'ID da inscrição não encontrado. Abra a página correta do seu card.';
    composer.appendChild(msg);
    return;
  }
  const paramsGlobal = new URLSearchParams(window.location.search);
  let name = (paramsGlobal.get('name') ?? composer.getAttribute('data-name') ?? '').trim();
  let group = (paramsGlobal.get('group') ?? composer.getAttribute('data-group') ?? '').trim();
  let city = (paramsGlobal.get('city') ?? composer.getAttribute('data-city') ?? '').trim();
  let type = (paramsGlobal.get('type') ?? composer.getAttribute('data-type') ?? '').trim();

  const ctx = canvas.getContext('2d');

  // O card é montado sobre o "molde vazado": o interior do círculo onde entra a
  // foto é transparente, e o molde (com o brasão) é desenhado por cima da foto.

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = src;
    });
  }

  async function ensureData() {
    if (name && (group || city)) return; // já temos dados
    try {
      const res = await fetch(`/inscricao/card-data/${regId}`, { headers: { 'Accept': 'application/json' } });
      if (res.ok) {
        const data = await res.json();
        name = name || (data.name || '');
        group = group || (data.group || '');
        city = city || (data.city || '');
        type = type || (data.type || '');
      }
    } catch (e) {
      // silencioso
    }
  }

  async function compose() {
    try {
      await ensureData();
      const bg = await loadImage('/public/img/moldeCard-hollow.png');
      // Carrega somente do endpoint binário (BLOB no banco)
      let avatarImg;
      const avatarPathAttr = (composer.getAttribute('data-avatar-path') || '').trim();
      try {
        const avatarRes = await fetch(`/inscricao/avatar-data/${regId}`);
        if (avatarRes.ok) {
          const avatarBlob = await avatarRes.blob();
          const avatarUrl = URL.createObjectURL(avatarBlob);
          avatarImg = await loadImage(avatarUrl);
          // não revogar aqui; revogamos após desenhar
          avatarImg.__blobUrl = avatarUrl;
        }
      } catch (_) {
        // Se falhar, seguimos sem avatar
      }

      // Fallback: se não veio do banco, tentar caminho em disco público
      if (!avatarImg && avatarPathAttr) {
        try {
          const src = avatarPathAttr.startsWith('/public/') ? avatarPathAttr : `/public/${avatarPathAttr.replace(/^\/*/, '')}`;
          avatarImg = await loadImage(src);
        } catch (_) {
          // mantém sem avatar
        }
      }

      // Dimensiona canvas ao tamanho do molde
      canvas.width = bg.width;
      canvas.height = bg.height;
      // Exibir responsivamente dentro do card
      canvas.style.width = '100%';
      canvas.style.height = 'auto';
      canvas.style.display = 'block';

      ctx.clearRect(0, 0, canvas.width, canvas.height);

      // Geometria medida do molde (proporções da largura/altura). A foto entra no
      // círculo central; nome/grupo/cidade vão nas caixas brancas inferiores.
      const W = canvas.width;
      const H = canvas.height;
      const cx = W * 0.5;
      const cy = H * 0.4177083;
      const r = W * 0.4092593;

      // Foto quadrada (cover) posicionada sobre o círculo. O molde vazado,
      // desenhado depois, cobre tudo fora do círculo e revela só a parte redonda.
      const photoSize = Math.round(r * 2 + 8);
      const photoLeft = Math.round(cx - r - 4);
      const photoTop = Math.round(cy - r - 4);

      if (avatarImg) {
        ctx.save();
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        const scale = Math.max(photoSize / avatarImg.width, photoSize / avatarImg.height);
        const drawW = avatarImg.width * scale;
        const drawH = avatarImg.height * scale;
        ctx.drawImage(avatarImg, photoLeft + photoSize / 2 - drawW / 2, photoTop + photoSize / 2 - drawH / 2, drawW, drawH);
        ctx.restore();
      } else {
        // Sem avatar: preencher o círculo com um tom neutro para não ficar vazado.
        ctx.save();
        ctx.fillStyle = '#e9eef5';
        ctx.fillRect(photoLeft, photoTop, photoSize, photoSize);
        ctx.restore();
      }

      // Molde vazado POR CIMA (revela a foto no círculo e preserva o brasão).
      ctx.drawImage(bg, 0, 0, W, H);

      // Nome/grupo/cidade nas caixas brancas do molde: os três com o MESMO
      // tamanho, alinhados logo após cada rótulo, sem passar da área branca.
      let nameText = (name || '').trim();
      const parts = nameText.split(/\s+/).filter(Boolean);
      const particles = new Set(['de', 'do', 'da', 'dos', 'das', 'e']);
      const chosenParts = (parts.length >= 3 && particles.has(String(parts[1] || '').toLowerCase()))
        ? parts.slice(0, 3)
        : parts.slice(0, 2);
      nameText = chosenParts.join(' ').toUpperCase();
      const groupText = (group || '').trim().toUpperCase();
      const cityText = (city || '').trim().toUpperCase();

      const textFont = (sz) => `700 ${sz}px "Bebas Neue Cyrillic","Bebas Neue","Poppins",Arial, Helvetica, sans-serif`;
      // Garante as fontes carregadas antes de medir/desenhar (senão as métricas
      // saem do fallback e o texto pode estourar a caixa).
      try {
        await Promise.all([
          document.fonts.load('700 40px "Bebas Neue"'),
          document.fonts.load('700 40px "Poppins"')
        ]);
      } catch (_) {}

      // Início comum do texto (logo após o rótulo mais longo) e limite direito
      // de cada caixa branca, com folga para as bordas inclinadas.
      const textLeft = W * 0.1685;
      const rightPad = W * 0.0166667;
      const rows = [
        { cy: H * 0.824, right: W * 0.5166667, text: nameText },
        { cy: H * 0.874, right: W * 0.5018519, text: groupText },
        { cy: H * 0.925, right: W * 0.4888889, text: cityText }
      ];

      // Um único tamanho para os três: reduz até todos caberem nas suas caixas.
      let size = Math.round(W * 0.044);
      const minSize = Math.round(W * 0.02);
      const fitsAll = (s) => {
        ctx.font = textFont(s);
        return rows.every((row) => !row.text || ctx.measureText(row.text).width <= (row.right - rightPad - textLeft));
      };
      while (size > minSize && !fitsAll(size)) size -= 1;

      ctx.font = textFont(size);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
      ctx.fillStyle = '#01234d';
      for (const row of rows) {
        if (!row.text) continue;
        ctx.fillText(row.text, textLeft, row.cy + size * 0.35);
      }

      // Não exibir tipo (ATLETA/ACOMPANHANTE)

      if (avatarImg && avatarImg.__blobUrl) URL.revokeObjectURL(avatarImg.__blobUrl);
    } catch (err) {
      console.error('Falha ao compor card:', err);
      const msg = document.createElement('p');
      msg.style.marginTop = '12px';
      msg.style.color = '#0e5af0';
      msg.textContent = 'Não foi possível gerar a prévia do card. Foto não encontrada no banco.';
      composer.appendChild(msg);
    }
  }

  compose();

  if (downloadBtn) {
    downloadBtn.addEventListener('click', () => {
      try {
        const dataUrl = canvas.toDataURL('image/png');
        const form = document.createElement('form');
        form.method = 'POST';
        form.action = `/inscricao/card-download-canvas/${regId}`;
        const input = document.createElement('input');
        input.type = 'hidden';
        input.name = 'data';
        input.value = dataUrl;
        form.appendChild(input);
        document.body.appendChild(form);
        form.submit();
        document.body.removeChild(form);
      } catch (e) {
        console.error('Falha ao baixar card:', e);
      }
    });
  }
  }
})();
