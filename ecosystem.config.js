// Configuração do PM2 para produção (trilhadapiaba.online)
// Uso no VPS, dentro da pasta do projeto:
//   pm2 start ecosystem.config.js
//   pm2 save
//
// Observações importantes:
// - instances: 1  → o app mantém caches em memória (throttle de consulta ao
//   Mercado Pago e pré-geração de PIX). Com mais de 1 processo esses caches
//   ficam duplicados. Para o volume deste evento, 1 instância é o correto.
// - NODE_ENV=production é obrigatório (ativa cache de assets, sem logs SQL, etc.).
// - O restante da configuração (preços, banco, Mercado Pago) vem do arquivo .env.
module.exports = {
  apps: [
    {
      name: 'trilha-da-piaba',
      script: 'src/app.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '512M',
      time: true,
      env: {
        NODE_ENV: 'production',
      },
    },
  ],
};
