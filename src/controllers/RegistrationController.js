const path = require('path');
const fs = require('fs');
const multer = require('multer');
const sharp = require('sharp');
const { Sequelize } = require('sequelize');
const { sequelize } = require('../models');
const Registration = require('../models/Registration');
const CardRender = require('../../public/js/card-render');
const { createPixPayment, getPaymentById, cancelPayment } = require('../services/mercadoPago');

const MAX_PAIDORDER_RETRIES = 5;

// A coluna avatarData é um BLOB('long') com a foto processada (centenas de KB).
// Carregá-la em toda consulta desperdiça banda/IO do banco (e é chamada em loop
// no polling de status). Excluímos onde a imagem não é necessária.
const REG_LIGHT_ATTRS = { exclude: ['avatarData'] };
// No polling de status só precisamos de id/paymentStatus/mpPaymentId.
const REG_STATUS_ATTRS = { exclude: ['avatarData', 'avatarPath', 'mpQrCode', 'mpQrCodeBase64', 'mpTicketUrl'] };

// O front consulta /inscricao/status/:id a cada 5s. Consultar o Mercado Pago em
// TODA checagem onera o servidor sem necessidade. Revalidamos no MP no máximo a
// cada MP_STATUS_MIN_INTERVAL_MS por inscrição; nas checagens intermediárias
// devolvemos apenas o status já salvo no banco (consulta leve).
const MP_STATUS_MIN_INTERVAL_MS = 20000;
const lastMpStatusCheck = new Map();

// Criação do PIX disparada em background logo após a inscrição. Existe para que o
// QR já esteja pronto quando a página de pagamento abrir — sem isso, a PRIMEIRA
// visita precisa esperar a chamada ao Mercado Pago (vários segundos).
// O Map guarda a promessa em andamento para não gerar dois PIX para a mesma inscrição.
const pixPrefetchInFlight = new Map();

// ---------------------------------------------------------------------------
// PLACAS (paidOrder) e CONFIRMAÇÃO DE PAGAMENTO
//
// A coluna paidOrder tem índice UNIQUE, ou seja, o número é global na tabela —
// não apenas entre atletas. Por isso a próxima placa é SEMPRE MAX(paidOrder)+1
// sobre TODAS as linhas: se filtrarmos por type='ATLETA', uma linha de outro
// tipo que ainda segure um número faz o MAX "esquecer" esse valor, o novo
// registro tenta usar o mesmo número, o índice UNIQUE rejeita e o retry fica
// preso no mesmo valor para sempre (a placa "pula" e o atleta fica pago sem
// placa). Esse era o bug relatado no fluxo de placas.
// ---------------------------------------------------------------------------

function isPaidOrderConflict(e) {
  return (
    e instanceof Sequelize.UniqueConstraintError ||
    e instanceof Sequelize.DeadlockError ||
    (e.name === 'SequelizeDatabaseError' && /deadlock|lock wait timeout/i.test(e.message)) ||
    e.name === 'SequelizeUniqueConstraintError'
  );
}

function extractRegId(regOrId) {
  const id = typeof regOrId === 'object' && regOrId !== null
    ? (regOrId.id ?? regOrId.get?.('id'))
    : Number(regOrId);
  const num = Number(id);
  return Number.isFinite(num) ? num : null;
}

// Executa um trabalho dentro de uma transação REPEATABLE_READ, repetindo em caso
// de conflito de placa/deadlock. `work` recebe a transação e devolve o resultado.
async function runInPaidOrderTx(work, label) {
  let lastErr = null;
  for (let attempt = 1; attempt <= MAX_PAIDORDER_RETRIES; attempt++) {
    const tx = await sequelize.transaction({ isolationLevel: Sequelize.Transaction.ISOLATION_LEVELS.REPEATABLE_READ });
    try {
      const result = await work(tx);
      await tx.commit();
      return result;
    } catch (e) {
      try { await tx.rollback(); } catch (_) {}
      lastErr = e;
      if (isPaidOrderConflict(e) && attempt < MAX_PAIDORDER_RETRIES) {
        await new Promise((r) => setTimeout(r, 50 * attempt + Math.floor(Math.random() * 80)));
        continue;
      }
      console.warn(`[${label}] falha na tentativa ${attempt}/${MAX_PAIDORDER_RETRIES}:`, e.message);
      break;
    }
  }
  if (lastErr) console.warn(`[${label}] falhou após ${MAX_PAIDORDER_RETRIES} tentativas:`, lastErr.message);
  return null;
}

// Próximo número livre de placa. MAX sobre TODAS as linhas (ver nota acima).
async function nextPaidOrder(tx) {
  const [[row]] = await sequelize.query(
    'SELECT COALESCE(MAX(paidOrder), 0) + 1 AS nextOrder FROM registrations FOR UPDATE',
    { transaction: tx }
  );
  return Number(row?.nextOrder || 1);
}

// Atribui a placa a um ATLETA que ainda não tem (idempotente). Não marca como pago.
async function assignPaidOrderIfNeeded(regOrId, overrides) {
  const regId = extractRegId(regOrId);
  if (regId == null) {
    console.warn('assignPaidOrderIfNeeded: ID de inscrição inválido');
    return null;
  }
  return runInPaidOrderTx(async (tx) => {
    const locked = await Registration.findByPk(regId, { transaction: tx, lock: tx.LOCK.UPDATE });
    if (!locked) return null;
    if (locked.type !== 'ATLETA') return locked;
    if (locked.paidOrder && Number(locked.paidOrder) > 0) return locked;

    locked.paidOrder = await nextPaidOrder(tx);
    if (!locked.paymentConfirmedAt) {
      locked.paymentConfirmedAt = overrides?.paymentConfirmedAt || new Date();
    }
    if (!locked.paymentConfirmedBy) {
      locked.paymentConfirmedBy = overrides?.paymentConfirmedBy || 'Mercado Pago';
    }
    await locked.save({ transaction: tx });
    return locked;
  }, 'paidOrder');
}

// Marca como PAGO e atribui a placa na MESMA transação. Evita o estado
// "pago sem placa" quando apenas uma das duas escritas acontece (era possível
// no fluxo antigo, que salvava `paid` antes e chamava a placa em outra operação).
async function confirmPaymentAndAssignOrder(regOrId, overrides) {
  const regId = extractRegId(regOrId);
  if (regId == null) return null;
  return runInPaidOrderTx(async (tx) => {
    const locked = await Registration.findByPk(regId, { transaction: tx, lock: tx.LOCK.UPDATE });
    if (!locked) return null;

    locked.paymentStatus = 'paid';
    if (overrides?.paymentConfirmedAt) locked.paymentConfirmedAt = overrides.paymentConfirmedAt;
    if (overrides?.paymentConfirmedBy) locked.paymentConfirmedBy = overrides.paymentConfirmedBy;

    if (locked.type === 'ATLETA' && !(locked.paidOrder && Number(locked.paidOrder) > 0)) {
      locked.paidOrder = await nextPaidOrder(tx);
    }
    if (!locked.paymentConfirmedAt) locked.paymentConfirmedAt = new Date();
    if (!locked.paymentConfirmedBy) locked.paymentConfirmedBy = 'Mercado Pago';

    await locked.save({ transaction: tx });
    return locked;
  }, 'confirmPayment');
}

// Rede de segurança: corrige atletas PAGOS que ficaram sem placa (ex.: falha
// entre marcar pago e atribuir a placa). Chamado ao abrir a página de pagamento
// e após confirmações. É idempotente e barato (índice em paymentStatus/paidOrder).
async function reconcilePaidAthletesWithoutOrder() {
  try {
    const missing = await Registration.findAll({
      where: { type: 'ATLETA', paymentStatus: 'paid', paidOrder: null },
      attributes: ['id'],
      order: [['paymentConfirmedAt', 'ASC'], ['createdAt', 'ASC'], ['id', 'ASC']],
      limit: 100,
    });
    for (const m of missing) {
      await assignPaidOrderIfNeeded(m.id);
    }
    if (missing.length) console.log(`[reconcile] ${missing.length} atleta(s) pago(s) sem placa receberam numeração.`);
    return missing.length;
  } catch (e) {
    console.warn('[reconcile] falha ao reconciliar placas pendentes:', e.message);
    return 0;
  }
}

// Estado do PIX no Mercado Pago. Usado ANTES de cancelar um PIX: se o atleta já
// pagou e o webhook ainda não chegou, o status no banco ainda é 'pending' — e o
// código antigo cancelava um pagamento válido ao converter ATLETA→ACOMPANHANTE.
// Retorna: 'approved' | 'pending' | 'inactive' | 'unknown' | 'none'.
async function getPixState(mpPaymentId) {
  if (!mpPaymentId) return 'none';
  try {
    const payment = await getPaymentById(mpPaymentId);
    const status = String(payment?.status || '').toLowerCase();
    if (status === 'approved') return 'approved';
    if (['pending', 'in_process', 'authorized'].includes(status)) return 'pending';
    return 'inactive';
  } catch (e) {
    console.warn('Falha ao consultar PIX no Mercado Pago:', e.message);
    return 'unknown';
  }
}

// Cancela/limpa o PIX da inscrição APENAS quando é seguro. Nunca descarta um
// PIX já aprovado nem um de estado indeterminado (evita destruir um pagamento
// válido cujo webhook ainda não chegou).
// Retorna 'approved' | 'unknown' | 'cleared' | 'none'.
async function resetPixIfSafe(reg) {
  if (!reg.mpPaymentId) return 'none';
  const state = await getPixState(reg.mpPaymentId);
  if (state === 'approved' || state === 'unknown') return state;
  try { await cancelPayment(reg.mpPaymentId); } catch (_) {}
  reg.mpPaymentId = null;
  reg.mpQrCode = null;
  reg.mpQrCodeBase64 = null;
  reg.mpTicketUrl = null;
  return 'cleared';
}

// Se o limite de atletas foi atingido e a inscrição pendente é do tipo ATLETA,
// converte para ACOMPANHANTE (recalcula o valor e descarta o PIX antigo).
// NUNCA destrói um pagamento já aprovado: nesse caso confirma o pagamento.
// Retorna: 'converted' | 'paid' | 'kept' | 'none'.
async function convertPendingAthleteIfOverLimit(reg) {
  if (reg.paymentStatus === 'paid' || reg.type !== 'ATLETA') return 'none';
  if (!(await hasReachedAthleteLimit())) return 'none';

  const pixState = await resetPixIfSafe(reg);
  if (pixState === 'approved') {
    await confirmPaymentAndAssignOrder(reg.id);
    return 'paid';
  }
  if (pixState === 'unknown') {
    console.warn(`[inscricao] ${reg.id}: estado do PIX indeterminado; mantendo ATLETA para não cancelar um pagamento válido.`);
    return 'kept';
  }

  const newAmount = calcAmount('ACOMPANHANTE');
  reg.type = 'ACOMPANHANTE';
  reg.amount = newAmount;
  await reg.save();
  console.log(`[inscricao] ${reg.id} convertida de ATLETA para ACOMPANHANTE (novo valor ${newAmount})`);
  return 'converted';
}
// Leitura robusta dos preços a partir do .env com nomes alternativos
// Aceita: PRICE_ATLETA | PRECO_ATLETA | VALOR_ATLETA
//         PRICE_ACOMPANHANTE | PRECO_ACOMPANHANTE | VALOR_ACOMPANHANTE
function readEnvPrice(keys, fallback) {
  for (const k of keys) {
    const v = process.env[k];
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      // Aceitar formatos brasileiros com vírgula (ex: "49,90")
      const sanitized = String(v).trim().replace(',', '.');
      const num = Number(sanitized);
      if (!Number.isNaN(num)) return num;
    }
  }
  return undefined;
}

const PRICES = {
  ATLETA: readEnvPrice(['PRICE_ATLETA', 'PRECO_ATLETA', 'VALOR_ATLETA']),
  ACOMPANHANTE: readEnvPrice(['PRICE_ACOMPANHANTE', 'PRECO_ACOMPANHANTE', 'VALOR_ACOMPANHANTE']),
};

function calcAmount(type) {
  const v = PRICES[type];
  if (typeof v !== 'number') throw new Error('Preço de inscrição não configurado no .env');
  return v;
}

async function hasReachedAthleteLimit() {
  const limit = Number(process.env.ATHLETE_LIMIT || process.env.MEDAL_CUTOFF || 300);
  const count = await Registration.count({ where: { type: 'ATLETA', paymentStatus: 'paid' } });
  return count >= limit;
}

// Utilidades de validação
function onlyDigits(str) {
  return String(str || '').replace(/\D/g, '');
}

function isValidCPF(raw) {
  const cpf = onlyDigits(raw);
  if (!cpf || cpf.length !== 11) return false;
  if (/^(\d)\1{10}$/.test(cpf)) return false; // todos os dígitos iguais
  let sum = 0;
  for (let i = 0; i < 9; i++) sum += parseInt(cpf.charAt(i), 10) * (10 - i);
  let first = (sum * 10) % 11; if (first === 10) first = 0;
  if (first !== parseInt(cpf.charAt(9), 10)) return false;
  sum = 0;
  for (let i = 0; i < 10; i++) sum += parseInt(cpf.charAt(i), 10) * (11 - i);
  let second = (sum * 10) % 11; if (second === 10) second = 0;
  if (second !== parseInt(cpf.charAt(10), 10)) return false;
  return true;
}

function isValidPhone(raw) {
  const phone = onlyDigits(raw);
  // Brasil: 10 ou 11 dígitos (com DDD). Evitar letras já com onlyDigits
  return phone.length >= 10 && phone.length <= 11;
}

/**
 * Valida e normaliza data de nascimento.
 * Input pode ser: "DD/MM/AAAA", "DD-MM-AAAA", "YYYY-MM-DD" ou só números.
 * Retorna { dateISO: 'YYYY-MM-DD', age, dateObj } ou null se inválida.
 * Regras: não futuro, idade 5-122 anos, mês válido, dia do mês válido (inclui ano bissexto).
 */
function parseBirthDate(raw) {
  const str = String(raw || '').trim();
  if (!str) return null;
  // Se vier no formato ISO do banco
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    const [y, m, d] = str.split('-').map(Number);
    return validateYMD(y, m, d);
  }
  const digits = onlyDigits(str);
  if (digits.length !== 8) return null;
  // BR: DDMMAAAA
  const d = parseInt(digits.substring(0, 2), 10);
  const m = parseInt(digits.substring(2, 4), 10);
  const y = parseInt(digits.substring(4, 8), 10);
  return validateYMD(y, m, d);
}

function validateYMD(y, m, d) {
  if (!y || !m || !d || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dateObj = new Date(y, m - 1, d);
  const invalid =
    dateObj.getFullYear() !== y ||
    dateObj.getMonth() !== m - 1 ||
    dateObj.getDate() !== d;
  if (invalid) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  if (dateObj.getTime() > today.getTime()) return null;
  let age = today.getFullYear() - dateObj.getFullYear();
  const mo = today.getMonth() - dateObj.getMonth();
  if (mo < 0 || (mo === 0 && today.getDate() < dateObj.getDate())) age -= 1;
  if (age < 5 || age > 122) return null;
  const mm = String(m).padStart(2, '0');
  const dd = String(d).padStart(2, '0');
  return { dateISO: `${y}-${mm}-${dd}`, age, dateObj, y, m, d };
}

// Multer em memória para avatar da página do card (não salvar em disco)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype && file.mimetype.startsWith('image/')) return cb(null, true);
    cb(new Error('Arquivo deve ser uma imagem'));
  },
});

// Multer em memória para avatar enviado no formulário principal (sem id ainda)
const uploadInline = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 }, // limitar a 8MB no formulário principal
  fileFilter: (req, file, cb) => {
    if (file.mimetype && file.mimetype.startsWith('image/')) return cb(null, true);
    cb(new Error('Arquivo deve ser uma imagem'));
  },
});

async function formPage(req, res) {
  // Inscrição de atleta (Ciclista) fecha automaticamente ao atingir o limite
  // (padrão 300 pagos): a opção fica desabilitada no formulário, exibindo a
  // mensagem de limite atingido. Acompanhante segue disponível, sem limite.
  const athleteLimitReached = await hasReachedAthleteLimit();
  res.render('inscricao', { prices: PRICES, activeNav: 'inscricao', athleteLimitReached });
}

async function submit(req, res) {
  try {
    const { type, name, realName, cpf, birthDate, group, city, phone, terms, healthConsent } = req.body;
    const termsAccepted = !!terms;
    const healthAccepted = !!healthConsent;
    if (!type || !name || !cpf || !termsAccepted || !healthAccepted) {
      req.session.flash = { type: 'error', message: 'Preencha os campos obrigatórios e aceite os termos (responsabilidade e saúde).' };
      return res.redirect('/inscricao');
    }

    // Validações
    const cpfDigits = onlyDigits(cpf);
    if (!isValidCPF(cpfDigits)) {
      req.session.flash = { type: 'error', message: 'CPF inválido. Verifique e tente novamente.' };
      return res.redirect('/inscricao');
    }
    if (phone && !isValidPhone(phone)) {
      req.session.flash = { type: 'error', message: 'Telefone inválido. Use apenas números com DDD.' };
      return res.redirect('/inscricao');
    }
    const parsedBirth = birthDate ? parseBirthDate(birthDate) : null;
    if (birthDate && !parsedBirth) {
      req.session.flash = { type: 'error', message: 'Data de nascimento inválida. Use DD/MM/AAAA.' };
      return res.redirect('/inscricao');
    }
    const cleanRealName = realName && typeof realName === 'string' ? realName.trim() : null;

    const existing = await Registration.findOne({ where: { cpf: cpfDigits } });
    if (existing) {
      // Atualiza a inscrição existente com os dados NOVOS mais recentes (evita perda de correção de nome/cidade etc)
      // Apenas atualiza campos textuais/opcionais; amount É recalculado se o tipo mudar
      const oldType = existing.type;
      let dirty = false;
      const assignIfChanged = (field, newValue) => {
        const prev = existing[field];
        const normPrev = (prev === undefined || prev === null) ? null : (typeof prev === 'string' ? prev.trim() : prev);
        const normNew = (newValue === undefined || newValue === null) ? null : (typeof newValue === 'string' ? newValue.trim() : newValue);
        if (normPrev !== normNew && normNew !== null && normNew !== '') {
          existing[field] = newValue;
          dirty = true;
        }
      };
      if (type) assignIfChanged('type', type);
      if (name) assignIfChanged('name', name);
      assignIfChanged('realName', cleanRealName);
      assignIfChanged('group', group);
      assignIfChanged('city', city);
      assignIfChanged('phone', phone ? onlyDigits(phone) : null);
      if (parsedBirth) assignIfChanged('birthDate', parsedBirth.dateISO);

      // Se o tipo da inscrição mudou, recalcula o valor e invalida o PIX gerado com o valor antigo
      const typeChanged = existing.type && String(existing.type) !== String(oldType);
      if (typeChanged) {
        const newAmount = calcAmount(existing.type);
        if (existing.amount == null || Number(existing.amount) !== Number(newAmount)) {
          // Não invalida um PIX que possa já ter sido pago (webhook atrasado):
          // resetPixIfSafe só limpa/cancela quando o estado no Mercado Pago permite.
          const pixState = existing.mpPaymentId ? await resetPixIfSafe(existing) : 'none';
          if (pixState === 'approved' || pixState === 'unknown') {
            // Pagamento preservado: reverte o tipo para não invalidar o PIX existente.
            existing.type = oldType;
          } else {
            existing.amount = newAmount;
            dirty = true;
          }
        }
      }

      if (dirty) await existing.save();

      if (existing.paymentStatus === 'pending') {
        let notice = dirty ? 'Seus dados foram atualizados. Prossiga com o pagamento abaixo.' : 'Você já iniciou uma inscrição com este CPF. Prossiga com o pagamento abaixo.';
        // Limite de atletas atingido: converte a inscrição pendente para ACOMPANHANTE,
        // com o valor recalculado e o PIX antigo invalidado (mesma regra da página de pagamento).
        // Se o limite foi atingido, converte ATLETA→ACOMPANHANTE sem destruir um
        // PIX já aprovado (webhook atrasado): nesse caso confirma o pagamento.
        const conv = await convertPendingAthleteIfOverLimit(existing);
        if (conv === 'paid') {
          req.session.flash = { type: 'info', message: 'O limite de ciclistas foi atingido, mas seu pagamento já havia sido aprovado. Veja seu cartão abaixo.' };
          return res.redirect(`/inscricao/card/${existing.id}`);
        }
        if (conv === 'converted') {
          notice = 'O limite de ciclistas (atletas) foi atingido. Sua inscrição foi alterada para ACOMPANHANTE e o valor atualizado. Prossiga com o pagamento abaixo.';
        }
        req.session.flash = { type: 'info', message: notice };
        return res.redirect(`/inscricao/pagamento/${existing.id}`);
      }
      req.session.flash = { type: 'info', message: dirty ? 'Dados atualizados. Sua inscrição já está paga; veja seu cartão abaixo.' : 'Você já possui uma inscrição paga com este CPF.' };
      return res.redirect(`/inscricao/card/${existing.id}`);
    }

    if (type === 'ATLETA' && await hasReachedAthleteLimit()) {
      return res.render('inscricao_encerrada', { layout: 'main', activeNav: 'inscricao', limitAtletas: true });
    }
    const amount = calcAmount(type);
    const reg = await Registration.create({
      type,
      name,
      realName: cleanRealName || null,
      cpf: cpfDigits,
      birthDate: parsedBirth ? parsedBirth.dateISO : null,
      group,
      city,
      phone: onlyDigits(phone),
      termsAccepted,
      amount,
      paymentStatus: 'pending',
    });
    req.session.flash = { type: 'info', message: 'Dados enviados para o banco de dados. Faça o pagamento para confirmar sua inscrição.' };
    return res.redirect(`/inscricao/pagamento/${reg.id}`);
  } catch (err) {
    console.error('Erro ao submeter inscrição:', err);
    req.session.flash = { type: 'error', message: 'Erro ao processar inscrição.' };
    return res.redirect('/inscricao');
  }
}

const submitWithUpload = [uploadInline.single('avatar'), async (req, res) => {
  try {
    const { type, name, realName, cpf, birthDate, group, city, phone, terms, healthConsent } = req.body;
    if (!req.file) {
      req.session.flash = { type: 'error', message: 'Envie uma foto para concluir a inscrição.' };
      return res.redirect('/inscricao');
    }
    const termsAccepted = !!terms;
    const healthAccepted = !!healthConsent;
    if (!type || !name || !cpf || !termsAccepted || !healthAccepted) {
      req.session.flash = { type: 'error', message: 'Preencha os campos obrigatórios e aceite os termos (responsabilidade e saúde).' };
      return res.redirect('/inscricao');
    }

    // Validações
    const cpfDigits = onlyDigits(cpf);
    if (!isValidCPF(cpfDigits)) {
      req.session.flash = { type: 'error', message: 'CPF inválido. Verifique e tente novamente.' };
      return res.redirect('/inscricao');
    }
    if (phone && !isValidPhone(phone)) {
      req.session.flash = { type: 'error', message: 'Telefone inválido. Use apenas números com DDD.' };
      return res.redirect('/inscricao');
    }
    const parsedBirth = birthDate ? parseBirthDate(birthDate) : null;
    if (birthDate && !parsedBirth) {
      req.session.flash = { type: 'error', message: 'Data de nascimento inválida. Use DD/MM/AAAA.' };
      return res.redirect('/inscricao');
    }
    const cleanRealName = realName && typeof realName === 'string' ? realName.trim() : null;

    const existing = await Registration.findOne({ where: { cpf: cpfDigits } });
    if (existing) {
      // Mesmo fluxo: atualiza campos textuais/opcionais; amount É recalculado se o tipo mudar
      const oldType = existing.type;
      let dirty = false;
      const assignIfChanged = (field, newValue) => {
        const prev = existing[field];
        const normPrev = (prev === undefined || prev === null) ? null : (typeof prev === 'string' ? prev.trim() : prev);
        const normNew = (newValue === undefined || newValue === null) ? null : (typeof newValue === 'string' ? newValue.trim() : newValue);
        if (normPrev !== normNew && normNew !== null && normNew !== '') {
          existing[field] = newValue;
          dirty = true;
        }
      };
      if (type) assignIfChanged('type', type);
      if (name) assignIfChanged('name', name);
      assignIfChanged('realName', cleanRealName);
      assignIfChanged('group', group);
      assignIfChanged('city', city);
      assignIfChanged('phone', phone ? onlyDigits(phone) : null);
      if (parsedBirth) assignIfChanged('birthDate', parsedBirth.dateISO);

      // Se o tipo da inscrição mudou, recalcula o valor e invalida o PIX gerado com o valor antigo
      const typeChanged = existing.type && String(existing.type) !== String(oldType);
      if (typeChanged) {
        const newAmount = calcAmount(existing.type);
        if (existing.amount == null || Number(existing.amount) !== Number(newAmount)) {
          // Não invalida um PIX que possa já ter sido pago (webhook atrasado):
          // resetPixIfSafe só limpa/cancela quando o estado no Mercado Pago permite.
          const pixState = existing.mpPaymentId ? await resetPixIfSafe(existing) : 'none';
          if (pixState === 'approved' || pixState === 'unknown') {
            // Pagamento preservado: reverte o tipo para não invalidar o PIX existente.
            existing.type = oldType;
          } else {
            existing.amount = newAmount;
            dirty = true;
          }
        }
      }

      if (!existing.avatarData || !existing.avatarPath || String(existing.avatarData || '').length < 100) {
        try {
          existing.avatarData = req.file.buffer;
          existing.avatarPath = `uploads/avatar-reg-${existing.id}.${(req.file.mimetype || '').split('/').pop() || 'jpg'}`;
          dirty = true;
        } catch (_) {}
      }
      if (dirty) await existing.save();

      if (existing.paymentStatus === 'pending') {
        let notice = dirty ? 'Dados atualizados (inclusive foto). Prossiga com o pagamento.' : 'Você já iniciou uma inscrição com este CPF. Prossiga com o pagamento abaixo.';
        // Limite de atletas atingido: converte a inscrição pendente para ACOMPANHANTE,
        // com o valor recalculado e o PIX antigo invalidado (mesma regra da página de pagamento).
        // Se o limite foi atingido, converte ATLETA→ACOMPANHANTE sem destruir um
        // PIX já aprovado (webhook atrasado): nesse caso confirma o pagamento.
        const conv = await convertPendingAthleteIfOverLimit(existing);
        if (conv === 'paid') {
          req.session.flash = { type: 'info', message: 'O limite de ciclistas foi atingido, mas seu pagamento já havia sido aprovado. Veja seu cartão abaixo.' };
          return res.redirect(`/inscricao/card/${existing.id}`);
        }
        if (conv === 'converted') {
          notice = 'O limite de ciclistas (atletas) foi atingido. Sua inscrição foi alterada para ACOMPANHANTE e o valor atualizado. Prossiga com o pagamento abaixo.';
        }
        req.session.flash = { type: 'info', message: notice };
        setImmediate(() => prefetchPix(existing.id));
        return res.redirect(`/inscricao/pagamento/${existing.id}`);
      }
      req.session.flash = { type: 'info', message: dirty ? 'Dados atualizados. Sua inscrição já está paga; veja seu cartão abaixo.' : 'Você já possui uma inscrição paga com este CPF.' };
      return res.redirect(`/inscricao/card/${existing.id}`);
    }

    if (type === 'ATLETA' && await hasReachedAthleteLimit()) {
      return res.render('inscricao_encerrada', { layout: 'main', activeNav: 'inscricao', limitAtletas: true });
    }

    const amount = calcAmount(type);
    const reg = await Registration.create({
      type,
      name,
      realName: cleanRealName || null,
      cpf: cpfDigits,
      birthDate: parsedBirth ? parsedBirth.dateISO : null,
      group,
      city,
      phone: onlyDigits(phone),
      termsAccepted,
      amount,
      paymentStatus: 'pending',
    });

    if (req.file && req.file.buffer) {
      // Comprimir/normalizar imagem para reduzir tamanho e evitar max_allowed_packet
      let processed = req.file.buffer;
      try {
        // O corte é 1:1 (círculo do card) — guardamos também em 1:1. Salvar em
        // proporção diferente (ex.: 1024x818) recortava a foto de novo e o card
        // recortava outra vez, causando o efeito de "zoom"/desalinhamento.
        // O median(3) remove os "pontinhos" claros (ruído isolado) que apareciam
        // na foto sem borrar bordas/detalhes — mudança média < 1 nível por canal.
        processed = await sharp(processed)
          .rotate()
          .resize({ width: 1024, height: 1024, fit: 'cover' })
          .median(3)
          .toFormat('webp', { quality: 82 })
          .toBuffer();
      } catch (_) {}

      try {
        reg.avatarData = processed;
        reg.avatarPath = null; // preferir BLOB quando possível
        await reg.save();
      } catch (e) {
        console.error('Falha ao salvar avatar em BLOB:', e);
        // Fallback: salvar em disco e referenciar por caminho público
        try {
          const filename = `avatar_${reg.id}.webp`;
          const filePath = path.join(uploadDir, filename);
          fs.writeFileSync(filePath, processed);
          reg.avatarPath = path.join('uploads', 'avatars', filename).replace(/\\/g, '/');
          reg.avatarData = null;
          await reg.save();
        } catch (e2) {
          console.error('Falha ao salvar avatar no disco:', e2);
        }
      }
    }
    req.session.flash = { type: 'info', message: 'Dados enviados para o banco de dados. Faça o pagamento para confirmar sua inscrição.' };
    setImmediate(() => prefetchPix(reg.id));
    return res.redirect(`/inscricao/pagamento/${reg.id}`);
  } catch (err) {
    console.error('Erro ao submeter inscrição (com upload):', err);
    req.session.flash = { type: 'error', message: 'Erro ao processar inscrição.' };
    return res.redirect('/inscricao');
  }
}];

// Descrição do PIX exibida no comprovante do Mercado Pago: identifica o atleta
// pelo nome e pelo ID da inscrição (em vez do genérico "Inscrição Atleta").
function pixDescription(reg) {
  const nome = (reg.realName || reg.name || '').toString().trim();
  return nome ? `${nome} - ID ${reg.id}` : `Inscrição - ID ${reg.id}`;
}

// Garante que exista um PIX válido para a inscrição (cria se necessário e
// recupera o QR quando o pagamento já existe mas o QR não foi salvo).
// É a operação "cara" (chamada externa ao Mercado Pago) — deve rodar fora do
// caminho crítico de renderização da página.
async function ensurePixForRegistration(reg) {
  const amountUsed = Number(reg.amount);
  if (!reg.mpPaymentId) {
    const payment = await createPixPayment({ amount: reg.amount, description: pixDescription(reg), cpf: reg.cpf, email: null, name: reg.realName || reg.name, externalReference: reg.id });
    console.log('Pagamento PIX criado:', { id: payment?.id, status: payment?.status });
    const tx = payment.point_of_interaction?.transaction_data || {};
    reg.mpPaymentId = payment?.id ? String(payment.id) : reg.mpPaymentId;
    reg.mpQrCode = tx.qr_code || null;
    reg.mpQrCodeBase64 = tx.qr_code_base64 || null;
    reg.mpTicketUrl = tx.ticket_url || null;
    await reg.save();
    return await reconcilePixAmount(reg, amountUsed);
  }

  const payment = await getPaymentById(reg.mpPaymentId);
  const status = String(payment?.status || '').toLowerCase();
  const tx = payment?.point_of_interaction?.transaction_data || {};
  if (['expired', 'cancelled', 'rejected', 'refunded', 'charged_back'].includes(status)) {
    const newPayment = await createPixPayment({ amount: reg.amount, description: pixDescription(reg), cpf: reg.cpf, email: null, name: reg.realName || reg.name, externalReference: reg.id });
    const ntx = newPayment?.point_of_interaction?.transaction_data || {};
    reg.mpPaymentId = newPayment?.id ? String(newPayment.id) : reg.mpPaymentId;
    reg.mpQrCode = ntx.qr_code || null;
    reg.mpQrCodeBase64 = ntx.qr_code_base64 || null;
    reg.mpTicketUrl = ntx.ticket_url || null;
  } else if (status === 'approved') {
    // PIX aprovado no MP mas ainda 'pending' no banco (webhook atrasado):
    // confirma aqui para o pagamento não ficar pendente para sempre.
    await confirmPaymentAndAssignOrder(reg.id);
    return (await Registration.findByPk(reg.id, { attributes: REG_LIGHT_ATTRS })) || reg;
  } else {
    reg.mpQrCode = tx.qr_code || reg.mpQrCode || null;
    reg.mpQrCodeBase64 = tx.qr_code_base64 || reg.mpQrCodeBase64 || null;
    reg.mpTicketUrl = tx.ticket_url || reg.mpTicketUrl || null;
  }
  await reg.save();
  return await reconcilePixAmount(reg, amountUsed);
}

// Descartar um PIX criado com valor desatualizado. Cobre a corrida entre a
// pré-geração do PIX (que usa um snapshot do valor) e a conversão do tipo da
// inscrição (ex.: ATLETA→ACOMPANHANTE) feita na página de pagamento. Se o valor
// no banco mudou desde o snapshot, cancela o PIX e limpa os campos para que um
// novo PIX seja gerado com o valor correto.
async function reconcilePixAmount(reg, amountUsed) {
  const fresh = await Registration.findByPk(reg.id, { attributes: ['id', 'amount'] });
  if (!fresh || Number(fresh.amount) === Number(amountUsed)) return reg;
  // Nunca descartar um PIX já pago (webhook pode não ter chegado ainda).
  const state = await getPixState(reg.mpPaymentId);
  if (state === 'approved') {
    await confirmPaymentAndAssignOrder(reg.id);
    return reg;
  }
  if (state === 'unknown') {
    console.warn(`[pix] valor divergente, mas estado do PIX indeterminado na inscrição ${reg.id}; não descartando.`);
    return reg;
  }
  if (reg.mpPaymentId) { try { await cancelPayment(reg.mpPaymentId); } catch (_) {} }
  reg.mpPaymentId = null;
  reg.mpQrCode = null;
  reg.mpQrCodeBase64 = null;
  reg.mpTicketUrl = null;
  reg.amount = fresh.amount;
  await reg.save();
  console.warn(`[pix] PIX descartado por divergência de valor na inscrição ${reg.id}`);
  return reg;
}

// Revalida o PIX no Mercado Pago sem bloquear a resposta da página.
// Se o pagamento expirou/foi cancelado, gera um novo QR code e salva no banco.
async function refreshPixInBackground(regId) {
  try {
    const reg = await Registration.findByPk(regId, { attributes: REG_LIGHT_ATTRS });
    if (!reg || !reg.mpPaymentId || reg.paymentStatus === 'paid') return;
    const amountUsed = Number(reg.amount);
    const payment = await getPaymentById(reg.mpPaymentId);
    const status = String(payment?.status || '').toLowerCase();
    if (['expired', 'cancelled', 'rejected', 'refunded', 'charged_back'].includes(status)) {
      const newPayment = await createPixPayment({ amount: reg.amount, description: pixDescription(reg), cpf: reg.cpf, email: null, name: reg.realName || reg.name, externalReference: reg.id });
      const ntx = newPayment?.point_of_interaction?.transaction_data || {};
      reg.mpPaymentId = newPayment?.id ? String(newPayment.id) : reg.mpPaymentId;
      reg.mpQrCode = ntx.qr_code || null;
      reg.mpQrCodeBase64 = ntx.qr_code_base64 || null;
      reg.mpTicketUrl = ntx.ticket_url || null;
      await reg.save();
      await reconcilePixAmount(reg, amountUsed);
    }
  } catch (e) {
    console.warn('Falha ao revalidar PIX em background:', e.message);
  }
}

// Dispara (sem bloquear) a criação do PIX logo após a inscrição. Nada aqui é
// aguardado pela resposta HTTP: se o Mercado Pago falhar, a página de pagamento
// simplesmente tenta de novo pelo endpoint /inscricao/pix/:id.
function prefetchPix(regId) {
  if (!regId) return null;
  const running = pixPrefetchInFlight.get(regId);
  if (running) return running;
  const task = (async () => {
    try {
      const reg = await Registration.findByPk(regId, { attributes: REG_LIGHT_ATTRS });
      if (!reg || reg.paymentStatus === 'paid') return;
      if (!reg.mpPaymentId || !reg.mpQrCode || !reg.mpQrCodeBase64) {
        await ensurePixForRegistration(reg);
      }
    } catch (e) {
      console.warn('Pré-geração do PIX falhou (será tentada na página de pagamento):', e.message);
    } finally {
      pixPrefetchInFlight.delete(regId);
    }
  })();
  pixPrefetchInFlight.set(regId, task);
  return task;
}

async function paymentPage(req, res) {
  const t0 = Date.now();
  try {
    const { id } = req.params;
    const reg = await Registration.findByPk(id, { attributes: REG_LIGHT_ATTRS });
    if (!reg) return res.status(404).send('Inscrição não encontrada');

    // Limite de atletas atingido: inscrições pendentes do tipo ATLETA (que ainda
    // não pagaram) são convertidas automaticamente para ACOMPANHANTE, com o valor
    // recalculado e o PIX antigo invalidado. Avisamos o usuário na própria página.
    //
    // IMPORTANTE: NÃO podemos converter/cancelar se o atleta JÁ pagou. O status no
    // banco pode ainda ser 'pending' enquanto o webhook não chegou, então antes de
    // mexer verificamos o PIX no Mercado Pago:
    //   - aprovado       => confirma o pagamento (não converte);
    //   - indeterminado  => não converte (evita cancelar um PIX possivelmente pago);
    //   - pendente/inativo => converte normalmente.
    let typeChangedNotice = null;
    if (reg.paymentStatus !== 'paid' && reg.type === 'ATLETA' && await hasReachedAthleteLimit()) {
      const pixState = await resetPixIfSafe(reg);
      if (pixState === 'approved') {
        await confirmPaymentAndAssignOrder(reg.id);
        return res.redirect(`/inscricao/card/${reg.id}`);
      }
      if (pixState === 'unknown') {
        console.warn(`[pagamento] inscrição ${reg.id}: estado do PIX indeterminado; mantendo ATLETA para não cancelar um pagamento válido.`);
      } else {
        try {
          const newAmount = calcAmount('ACOMPANHANTE');
          reg.type = 'ACOMPANHANTE';
          reg.amount = newAmount;
          await reg.save();
          typeChangedNotice = 'O limite de ciclistas (atletas) foi atingido. Sua inscrição, que ainda não foi paga, foi alterada de Ciclista para Acompanhante e o valor foi atualizado.';
          console.log(`[pagamento] inscrição ${reg.id} convertida de ATLETA para ACOMPANHANTE (novo valor ${newAmount})`);
        } catch (e) {
          console.warn('Falha ao converter inscrição ATLETA pendente:', e.message);
          return res.render('inscricao_encerrada', { layout: 'main', activeNav: 'inscricao', limitAtletas: true });
        }
      }
    }
    if (reg.paymentStatus === 'paid') return res.redirect(`/inscricao/card/${reg.id}`);

    // Garantir que amount esteja preenchido e consistente com o tipo atual.
    // Se o amount não bater com o preço do tipo (ex.: usuário mudou de ACOMPANHANTE para ATLETA
    // em uma submissão anterior sem o amount ter sido recalculado), recalcula e invalida o PIX antigo.
    if (reg.type) {
      try {
        const expectedAmount = calcAmount(reg.type);
        const amountMismatch = reg.amount == null || Number(reg.amount) !== Number(expectedAmount);
        if (amountMismatch) {
          reg.amount = expectedAmount;
          const pixState = await resetPixIfSafe(reg);
          if (pixState === 'approved') {
            await confirmPaymentAndAssignOrder(reg.id);
            return res.redirect(`/inscricao/card/${reg.id}`);
          }
          await reg.save();
        }
      } catch (e) {
        console.warn('Falha ao ajustar amount da inscrição:', e.message);
      }
    }

    // PIX: a renderização da página NUNCA espera o Mercado Pago.
    // - Se o QR já está salvo no banco, exibe imediatamente e revalida em background.
    // - Se ainda não existe, a página mostra "gerando..." e o front chama
    //   GET /inscricao/pix/:id, que cria/recupera o PIX fora do caminho crítico.
    const hasPix = !!(reg.mpPaymentId && reg.mpQrCode && reg.mpQrCodeBase64);
    if (hasPix) {
      setImmediate(() => { refreshPixInBackground(reg.id); });
    }
    // Rede de segurança: se algum atleta ficou pago sem placa (ex.: falha entre
    // marcar pago e atribuir a placa), corrige em background.
    setImmediate(() => { reconcilePaidAthletesWithoutOrder(); });

    const viewReg = reg?.get ? reg.get({ plain: true }) : reg;
    const displayAmount = viewReg?.amount != null ? Number(viewReg.amount).toFixed(2).replace('.', ',') : '';
    const greetingNameRaw = String(viewReg.realName || viewReg.name || '').trim();
    const cardNameRaw = String(viewReg.name || '').trim();
    const greetingName = greetingNameRaw;
    const showCardNameSub = !!viewReg.realName && (greetingNameRaw !== cardNameRaw);
    const cardNameSub = cardNameRaw;
    res.render('inscricao_pagamento', { reg: viewReg, displayAmount, activeNav: 'inscricao', greetingName, showCardNameSub, cardNameSub, typeChangedNotice });
    console.log(`[pagamento] inscrição ${viewReg.id} respondida em ${Date.now() - t0}ms`);
  } catch (err) {
    console.error('Erro ao exibir pagamento:', err);
    res.status(500).send('Erro interno');
  }
}

// Endpoint assíncrono chamado pela página de pagamento quando o QR ainda não
// está salvo. Cria/recupera o PIX e devolve os dados em JSON.
async function ensurePix(req, res) {
  try {
    const { id } = req.params;
    let reg = await Registration.findByPk(id, { attributes: REG_LIGHT_ATTRS });
    if (!reg) return res.status(404).json({ error: 'Inscrição não encontrada' });
    if (reg.paymentStatus === 'paid') return res.json({ status: 'paid' });

    if (!reg.mpPaymentId || !reg.mpQrCode || !reg.mpQrCodeBase64) {
      // Se a pré-geração disparada na inscrição ainda está rodando, apenas
      // aguardamos ela — em vez de criar um segundo PIX para a mesma inscrição.
      const inFlight = pixPrefetchInFlight.get(id);
      if (inFlight) {
        await inFlight.catch(() => {});
        reg = await Registration.findByPk(id, { attributes: REG_LIGHT_ATTRS }) || reg;
      } else {
        await ensurePixForRegistration(reg);
      }
    }

    return res.json({
      status: reg.paymentStatus,
      qrCode: reg.mpQrCode || null,
      qrCodeBase64: reg.mpQrCodeBase64 || null,
      ticketUrl: reg.mpTicketUrl || null,
    });
  } catch (e) {
    console.warn('Falha ao gerar PIX:', e.message);
    try {
      console.warn('Detalhes do erro (ensurePix):', { status: e?.status, cause: e?.cause, error: e?.error });
    } catch (_) {}
    return res.status(502).json({ error: 'Não foi possível gerar o PIX agora. Recarregue a página em instantes.' });
  }
}

async function webhook(req, res) {
  try {
    // Suportar diferentes formatos do webhook: query.id, body.data.id, body.id, body.resource
    let id = req.query?.id || req.body?.data?.id || req.body?.id || null;
    if (!id && req.body?.resource) {
      const m = String(req.body.resource).match(/\/payments\/(\d+)/);
      if (m) id = m[1];
    }
    if (!id) return res.status(400).send('ID ausente');
    const payment = await getPaymentById(id);
    if (String(payment?.status || '').toLowerCase() === 'approved') {
      const mpId = String(payment.id);
      let reg = await Registration.findOne({ where: { mpPaymentId: mpId }, attributes: REG_LIGHT_ATTRS });
      if (!reg) {
        const cpfRaw = payment?.payer?.identification?.number || '';
        const cpfDigits = onlyDigits(String(cpfRaw));
        if (cpfDigits) {
          reg = await Registration.findOne({ where: { cpf: cpfDigits }, attributes: REG_LIGHT_ATTRS });
          if (reg) {
            reg.mpPaymentId = mpId;
          }
        }
      }
      if (reg) {
        // Conferir o valor realmente pago contra o valor da inscrição
        // (tolerância de 1 centavo). Divergência = não confirmar automaticamente,
        // para não liberar placa a partir de um pagamento de valor errado.
        const paidAmount = Number(payment?.transaction_amount);
        const expected = Number(reg.amount);
        const mismatch = Number.isFinite(paidAmount) && Number.isFinite(expected) && Math.abs(paidAmount - expected) > 0.01;
        if (mismatch) {
          console.error(`[webhook] valor divergente na inscrição ${reg.id}: pago ${paidAmount} vs esperado ${expected}. NÃO confirmando automaticamente; verifique manualmente.`);
        } else {
          if (reg.mpPaymentId !== mpId) {
            reg.mpPaymentId = mpId;
            await reg.save();
          }
          // Confirma o pagamento E atribui a placa na mesma transação.
          await confirmPaymentAndAssignOrder(reg.id);
        }
      }
    }
    res.sendStatus(200);
  } catch (err) {
    console.error('Webhook erro:', err);
    res.sendStatus(500);
  }
}

// Endpoint de status para polling do front-end
async function paymentStatus(req, res) {
  try {
    const { id } = req.params;
    const reg = await Registration.findByPk(id, { attributes: REG_STATUS_ATTRS });
    if (!reg) return res.status(404).json({ error: 'Inscrição não encontrada' });

    // O front pede ?refresh=1 quando quer revalidar imediatamente (ex.: o usuário
    // acabou de pagar). Nesse caso ignoramos o throttle e consultamos o MP já.
    const forceRefresh = String(req.query?.refresh || '') === '1';

    // Fallback: se ainda estiver pendente e houver mpPaymentId, consultar status no
    // Mercado Pago — porém com throttle, para não bater na API a cada 5s.
    if (reg.paymentStatus !== 'paid' && reg.mpPaymentId) {
      const now = Date.now();
      const last = lastMpStatusCheck.get(reg.id) || 0;
      if (forceRefresh || now - last >= MP_STATUS_MIN_INTERVAL_MS) {
        lastMpStatusCheck.set(reg.id, now);
        try {
          const payment = await getPaymentById(reg.mpPaymentId);
          if (payment?.status === 'approved') {
            // Confirma e atribui a placa atomicamente.
            await confirmPaymentAndAssignOrder(reg.id);
            reg.paymentStatus = 'paid';
          }
        } catch (e) {
          // silencioso; manter pending
        }
      }
    } else if (reg.paymentStatus === 'paid') {
      // Já confirmado: libera a entrada do throttle.
      lastMpStatusCheck.delete(reg.id);
    }

    return res.json({ id: reg.id, status: reg.paymentStatus });
  } catch (err) {
    console.error('Erro ao obter status de pagamento:', err);
    return res.status(500).json({ error: 'Erro interno' });
  }
}
async function avatarPage(req, res) {
  try {
    const { id } = req.params;
    const reg = await Registration.findByPk(id, { attributes: REG_LIGHT_ATTRS });
    if (!reg) return res.status(404).send('Inscrição não encontrada');
    if (reg.paymentStatus !== 'paid') return res.redirect(`/inscricao/pagamento/${reg.id}`);
    return res.redirect(`/inscricao/card/${reg.id}`);
  } catch (err) {
    res.status(500).send('Erro interno');
  }
}

const uploadAvatar = [upload.single('avatar'), async (req, res) => {
  try {
    const { id } = req.params;
    const reg = await Registration.findByPk(id);
    if (!reg) return res.status(404).send('Inscrição não encontrada');
    if (reg.paymentStatus !== 'paid') return res.redirect(`/inscricao/pagamento/${reg.id}`);
    if (req.file && req.file.buffer) {
      let processed = req.file.buffer;
      try {
        // 1:1 para casar com o corte e com o círculo do card (sem duplo recorte)
        // e median(3) para remover os "pontinhos" claros da foto.
        processed = await sharp(processed)
          .rotate()
          .resize({ width: 1024, height: 1024, fit: 'cover' })
          .median(3)
          .toFormat('webp', { quality: 82 })
          .toBuffer();
      } catch (_) {}
      reg.avatarData = processed;
      reg.avatarPath = null;
      await reg.save();
      req.session.flash = { type: 'success', message: 'Imagem atualizada com sucesso.' };
    } else {
      req.session.flash = { type: 'error', message: 'Selecione uma imagem válida.' };
    }
    return res.redirect(`/inscricao/card/${reg.id}`);
  } catch (err) {
    req.session.flash = { type: 'error', message: 'Falha ao enviar imagem.' };
    return res.redirect(`/inscricao/card/${req.params.id}`);
  }
}];

async function cardPage(req, res) {
  try {
    const { id } = req.params;
    const reg = await Registration.findByPk(id, { attributes: REG_LIGHT_ATTRS });
    if (!reg) return res.status(404).send('Inscrição não encontrada');
    if (reg.paymentStatus !== 'paid') return res.redirect(`/inscricao/pagamento/${reg.id}`);
  const medalCutoff = Number(process.env.MEDAL_CUTOFF || 300);
  // Apenas ATLETA recebe placa e pode ser elegível à medalha
  const viewReg = reg?.get ? reg.get({ plain: true }) : reg;
  const isAthlete = viewReg.type === 'ATLETA';
  const paidOrder = isAthlete && viewReg.paidOrder ? Number(viewReg.paidOrder) : null;
  const medalEligible = isAthlete && paidOrder != null && paidOrder <= medalCutoff;
  const paidOrderStr = paidOrder != null ? String(paidOrder).padStart(3, '0') : null;
  const cardInfo = {
    paidOrder,
    paidOrderStr,
    medalEligible,
    medalCutoff,
  };
    res.render('inscricao_card', { reg: viewReg, cardInfo, activeNav: 'inscricao' });
  } catch (err) {
    console.error('Erro card:', err);
    res.status(500).send('Erro interno');
  }
}

// Endpoint JSON com dados básicos do card
async function cardData(req, res) {
  try {
    const { id } = req.params;
    const reg = await Registration.findByPk(id, { attributes: REG_LIGHT_ATTRS });
    if (!reg) return res.status(404).json({ error: 'Inscrição não encontrada' });
    if (reg.paymentStatus !== 'paid') return res.status(403).json({ error: 'Pagamento não confirmado' });
    const payload = {
      id: reg.id,
      name: reg.name || '',
      group: reg.group || '',
      city: reg.city || '',
      type: reg.type || '',
    };
    return res.json(payload);
  } catch (err) {
    console.error('Erro ao obter cardData:', err);
    res.status(500).json({ error: 'Erro interno' });
  }
}
async function composeCard(reg) {
  const hollowPath = path.join(__dirname, '..', '..', 'public', 'img', 'moldeCard-hollow.png');
  // Garante o molde vazado (interior do círculo transparente).
  try {
    const { ensureMoldeHollow } = require('../scripts/optimize-images');
    await ensureMoldeHollow();
  } catch (_) {}
  const meta = await sharp(hollowPath).metadata();
  const width = meta.width || 1080;
  const height = meta.height || 1920;

  // Geometria compartilhada com as prévias em canvas (public/js/card-render.js).
  const { circle, photoMargin, font } = CardRender.LAYOUT;
  const cx = width * circle.cx;
  const cy = height * circle.cy;
  const radius = width * circle.r;
  const margin = photoMargin;
  const box = Math.round(radius * 2 + margin * 2);

  let avatarBuf = null;
  try {
    if (reg.avatarData && reg.avatarData.length) {
      avatarBuf = Buffer.isBuffer(reg.avatarData) ? reg.avatarData : Buffer.from(reg.avatarData);
    } else if (reg.avatarPath) {
      const p = path.join(__dirname, '..', '..', 'public', reg.avatarPath);
      avatarBuf = fs.readFileSync(p);
    }
  } catch (_) {}

  // 1) Foto quadrada em "cover" (centralizada) mascarada em CÍRCULO, para não
  //    ultrapassar o anel nem o "EU VOU!" do molde. Sem foto, um tom neutro evita
  //    que o círculo fique vazado.
  let photoLayer;
  if (avatarBuf) {
    const photo = await sharp(avatarBuf)
      .rotate()
      .resize({ width: box, height: box, fit: 'cover', position: 'center' })
      .png()
      .toBuffer();
    const circleMask = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${box}" height="${box}"><circle cx="${box / 2}" cy="${box / 2}" r="${radius + margin}" fill="#fff"/></svg>`);
    photoLayer = await sharp(photo).composite([{ input: circleMask, blend: 'dest-in' }]).png().toBuffer();
  } else {
    photoLayer = await sharp({
      create: { width: box, height: box, channels: 4, background: { r: 233, g: 238, b: 245, alpha: 1 } }
    }).png().toBuffer();
  }

  // 2) Molde vazado POR CIMA: revela a foto no círculo e mantém opacos o brasão
  //    e o "EU VOU!".
  const overlays = [
    { input: photoLayer, left: Math.round(cx - radius - margin), top: Math.round(cy - radius - margin) },
    { input: hollowPath, left: 0, top: 0 },
  ];

  const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  // 3) Nome/grupo/cidade nas caixas brancas do molde: o rótulo (NOME:/GRUPO:/
  //    CIDADE:) fica na linha de cima e o valor na linha de BAIXO, alinhado à
  //    esquerda com o início do rótulo.
  const rows = CardRender.textRows(width, height, reg);
  const size = CardRender.fitFontSize(rows, width, CardRender.approxMeasure);
  const texts = rows.filter((row) => row.text).map((row) =>
    `<text x="${row.left.toFixed(1)}" y="${row.baseline.toFixed(1)}" font-size="${size}" font-family="${font.family}" font-weight="${font.weight}" fill="${font.color}">${esc(row.text)}</text>`
  ).join('');
  const textSvg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${texts}</svg>`);
  overlays.push({ input: textSvg, left: 0, top: 0 });

  return sharp({
    create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } }
  }).composite(overlays).png().toBuffer();
}
async function cardDownload(req, res) {
  try {
    const { id } = req.params;
    const reg = await Registration.findByPk(id);
    if (!reg) return res.status(404).send('Inscrição não encontrada');
    if (reg.paymentStatus !== 'paid') return res.redirect(`/inscricao/pagamento/${reg.id}`);
    const out = await composeCard(reg);
    res.set('Content-Type', 'application/octet-stream');
    res.set('Content-Disposition', `attachment; filename="card_${reg.id}.png"`);
    return res.send(out);
  } catch (err) {
    console.error('Erro ao gerar download do card:', err);
    res.status(500).send('Erro ao gerar card');
  }
}
async function cardDownloadCanvas(req, res) {
  try {
    const { id } = req.params;
    const reg = await Registration.findByPk(id);
    if (!reg) return res.status(404).send('Inscrição não encontrada');
    if (reg.paymentStatus !== 'paid') return res.redirect(`/inscricao/pagamento/${reg.id}`);
    const dataUrl = req.body?.data || req.query?.data;
    if (!dataUrl || !String(dataUrl).startsWith('data:image/png;base64,')) return res.status(400).send('Imagem ausente');
    const base64 = String(dataUrl).split(',')[1] || '';
    const buf = Buffer.from(base64, 'base64');
    res.set('Content-Type', 'application/octet-stream');
    res.set('Content-Disposition', `attachment; filename="card_${reg.id}.png"`);
    return res.send(buf);
  } catch (err) {
    res.status(500).send('Erro ao gerar card');
  }
}
// Endpoint para retornar a imagem do avatar a partir do banco (BLOB)
async function avatarData(req, res) {
  try {
    const { id } = req.params;
    const reg = await Registration.findByPk(id);
    if (!reg) return res.status(404).send('Inscrição não encontrada');
    // Preferir dado binário do banco; fallback para arquivo em disco
    if (reg.avatarData && reg.avatarData.length) {
      const buf = Buffer.isBuffer(reg.avatarData) ? reg.avatarData : Buffer.from(reg.avatarData);
      // Detectar tipo de imagem por assinatura
      let mime = 'application/octet-stream';
      if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) {
        mime = 'image/png';
      } else if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xD8) {
        mime = 'image/jpeg';
      } else if (buf.length >= 4 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
        mime = 'image/gif';
      } else if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
        mime = 'image/webp';
      }
      res.set('Content-Type', mime);
      return res.send(buf);
    }
    if (reg.avatarPath) {
      const filePath = path.join(__dirname, '..', '..', 'public', reg.avatarPath);
      try {
        const buf = fs.readFileSync(filePath);
        res.set('Content-Type', 'image/png');
        return res.send(buf);
      } catch (e) {
        // continua para 404
      }
    }
    return res.status(404).send('Avatar não encontrado');
  } catch (err) {
    console.error('Erro ao obter avatarData:', err);
    res.status(500).send('Erro interno');
  }
}

// Consulta por CPF para decidir o fluxo (inscrição/pagamento/card)
async function lookupByCpf(req, res) {
  try {
    const raw = req.body?.cpf || req.query?.cpf;
    const cpfDigits = onlyDigits(raw);
    if (!cpfDigits) return res.status(400).json({ error: 'CPF ausente' });
    if (!isValidCPF(cpfDigits)) return res.status(400).json({ error: 'CPF inválido' });

    const reg = await Registration.findOne({ where: { cpf: cpfDigits } });
    if (!reg) return res.json({ found: false });
    return res.json({ found: true, id: reg.id, paymentStatus: reg.paymentStatus });
  } catch (err) {
    console.error('Erro na lookupByCpf:', err);
    return res.status(500).json({ error: 'Erro interno' });
  }
}

module.exports = { formPage, submit, submitWithUpload, paymentPage, ensurePix, webhook, paymentStatus, avatarPage, uploadAvatar, cardPage, avatarData, cardData, cardDownload, cardDownloadCanvas, lookupByCpf, composeCard, assignPaidOrderIfNeeded, confirmPaymentAndAssignOrder, reconcilePaidAthletesWithoutOrder, parseBirthDate, calcAmount };
