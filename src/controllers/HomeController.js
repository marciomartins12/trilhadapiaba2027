module.exports = {
  index: (req, res) => {
    res.render('home', {
      pageTitle: 'Trilha da Piaba',
      subtitle: 'Aventura, natureza e adrenalina',
      description:
        'Aventura, natureza e adrenalina em um percurso cheio de desafios e paisagens únicas, com toda a estrutura para garantir conforto e segurança a cada participante.',
      // Métricas da trilha
      distance: '35 km',
      tipo: 'misto',
      tempoMedio: '4h',
     
    });
  },
};