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

    // O ID da inscrição é obrigatório: vem do data-id ou da própria URL.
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

    // Dados do card: prioridade para a URL, depois para os atributos da página.
    const params = new URLSearchParams(window.location.search);
    const data = {
      name: (params.get('name') ?? composer.getAttribute('data-name') ?? '').trim(),
      group: (params.get('group') ?? composer.getAttribute('data-group') ?? '').trim(),
      city: (params.get('city') ?? composer.getAttribute('data-city') ?? '').trim(),
    };

    const ctx = canvas.getContext('2d');

    function loadImage(src) {
      return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = reject;
        img.src = src;
      });
    }

    // A foto vem do BLOB no banco; se não existir, cai para o arquivo em disco.
    async function loadPhoto() {
      const avatarVersion = (composer.getAttribute('data-avatar-version') || '').trim();
      const avatarUrl = `/inscricao/avatar-data/${regId}${avatarVersion ? `?v=${encodeURIComponent(avatarVersion)}` : ''}`;
      try {
        const res = await fetch(avatarUrl);
        if (res.ok) {
          const url = URL.createObjectURL(await res.blob());
          const img = await loadImage(url);
          img.__blobUrl = url;
          return img;
        }
      } catch (_) { /* tenta o arquivo em disco */ }
      const avatarPath = (composer.getAttribute('data-avatar-path') || '').trim();
      if (avatarPath) {
        const src = avatarPath.startsWith('/public/') ? avatarPath : `/public/${avatarPath.replace(/^\/*/, '')}`;
        try { return await loadImage(src); } catch (_) { /* segue sem foto */ }
      }
      return null;
    }

    async function compose() {
      try {
        // Completa nome/grupo/cidade pelo endpoint quando a página não os trouxe.
        if (!data.name || (!data.group && !data.city)) {
          try {
            const res = await fetch(`/inscricao/card-data/${regId}`, { headers: { Accept: 'application/json' } });
            if (res.ok) {
              const j = await res.json();
              data.name = data.name || (j.name || '');
              data.group = data.group || (j.group || '');
              data.city = data.city || (j.city || '');
            }
          } catch (_) { /* segue com o que já tem */ }
        }

        // URL versionada (com hash) para o navegador não reutilizar o molde antigo
        // que ficou em cache — algo comum no celular.
        const moldeUrl = (composer.getAttribute('data-molde') || '').trim() || '/public/img/moldeCard-hollow.png';
        const molde = await loadImage(moldeUrl);
        const photo = await loadPhoto();

        canvas.width = molde.width;
        canvas.height = molde.height;
        canvas.style.width = '100%';
        canvas.style.height = 'auto';
        canvas.style.display = 'block';

        // As fontes precisam estar carregadas antes de medir o texto.
        await CardRender.ensureFonts(molde.width);
        CardRender.drawCard(ctx, { molde, photo, name: data.name, group: data.group, city: data.city });

        if (photo && photo.__blobUrl) URL.revokeObjectURL(photo.__blobUrl);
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
