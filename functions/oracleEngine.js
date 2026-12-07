const crypto = require('node:crypto');

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
// 8 caracteres de 31 símbolos (~39 bits): inviável de adivinhar com o limite de
// tentativas de oracle.js. Códigos antigos de 4 caracteres continuam válidos.
const SLOT_CODE_SUFFIX_LENGTH = 8;
const SCORE_SCALE = 10000;
const MAX_SHEETS = 64;
const MAX_QUESTIONS = 100;
const MAX_OPTIONS_PER_QUESTION = 30;
const MAX_WORDS = 200;
const MAX_INTAKE_FIELDS = 20;
const MAX_TEMPLATE_BYTES = 600 * 1024;

const RESERVED_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
]);

const ALLOWED_ATTACHMENT_MIMES = new Set([
  'application/pdf',
  'text/markdown',
  'text/x-markdown',
  'text/plain',
]);

function round4(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const r = Math.round(n * SCORE_SCALE) / SCORE_SCALE;
  return r === 0 ? 0 : r;
}

function toMicro(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const r = Math.round(n * SCORE_SCALE);
  return r === 0 ? 0 : r;
}

function clampDecimal(value, min, max, fallback) {
  if (value === undefined || value === null || value === '' || typeof value === 'boolean') {
    return round4(fallback);
  }
  const n = Number(value);
  if (!Number.isFinite(n)) return round4(fallback);
  return round4(Math.min(Math.max(n, min), max));
}

function stripUndefined(value) {
  if (value === undefined) return null;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(stripUndefined);
  if (Object.getPrototypeOf(value) !== Object.prototype) return value;
  const out = {};
  for (const k of Object.keys(value)) {
    if (RESERVED_KEYS.has(k)) continue;
    if (!Object.prototype.hasOwnProperty.call(value, k)) continue;
    const v = value[k];
    if (v !== undefined) out[k] = stripUndefined(v);
  }
  return out;
}

function cleanStr(value, fallback = '', maxLen = 4000) {
  if (typeof value !== 'string') return fallback;
  return value.trim().slice(0, maxLen);
}

function cleanBody(value, maxLen = 60000) {
  if (typeof value !== 'string') return '';
  return value.slice(0, maxLen);
}

function cleanSlug(value, fallback = '') {
  const s = typeof value === 'string' ? value.trim() : '';
  if (
    !s ||
    s === '.' ||
    s === '..' ||
    /^__.*__$/.test(s) ||
    RESERVED_KEYS.has(s) ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(s)
  ) {
    return fallback;
  }
  return s;
}

function ensureUniqueItemSlug(rawId, fallbackBase, usedSet) {
  let candidate = cleanSlug(rawId, fallbackBase);
  if (!candidate) candidate = fallbackBase;
  if (!usedSet.has(candidate)) {
    usedSet.add(candidate);
    return candidate;
  }
  let suffix = 2;
  while (usedSet.has(`${candidate}_${suffix}`)) {
    suffix += 1;
  }
  const unique = `${candidate}_${suffix}`.slice(0, 64);
  usedSet.add(unique);
  return unique;
}

function normalizeSlotCode(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return '';
  if (/[^A-Za-z0-9\s-]/.test(trimmed)) return '';
  return trimmed.toUpperCase().replace(/\s+/g, '');
}

function sanitizePrefix(prefix) {
  if (typeof prefix !== 'string' && typeof prefix !== 'number') return 'ORC';
  const cleaned = String(prefix || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 8);
  return cleaned.length >= 2 ? cleaned : 'ORC';
}

function generateSlotCode(prefix, randomBytesFn = crypto.randomBytes) {
  const safePrefix = sanitizePrefix(prefix);
  const alphaLen = CODE_ALPHABET.length; // 31
  const maxUnbiased = Math.floor(256 / alphaLen) * alphaLen; // 248

  if (randomBytesFn === crypto.randomBytes) {
    let suffix = '';
    for (let i = 0; i < SLOT_CODE_SUFFIX_LENGTH; i++) {
      suffix += CODE_ALPHABET[crypto.randomInt(0, alphaLen)];
    }
    return `${safePrefix}-${suffix}`;
  }

  let suffix = '';
  let attempts = 0;
  while (suffix.length < SLOT_CODE_SUFFIX_LENGTH && attempts < 8) {
    attempts += 1;
    const bytes = randomBytesFn(SLOT_CODE_SUFFIX_LENGTH + 4);
    if (!bytes || !bytes.length) break;
    for (let i = 0; i < bytes.length && suffix.length < SLOT_CODE_SUFFIX_LENGTH; i++) {
      const b = bytes[i] & 0xff;
      if (b < maxUnbiased) {
        suffix += CODE_ALPHABET[b % alphaLen];
      }
    }
  }
  if (suffix.length < SLOT_CODE_SUFFIX_LENGTH) {
    const fallbackBytes = randomBytesFn(SLOT_CODE_SUFFIX_LENGTH);
    for (let i = suffix.length; i < SLOT_CODE_SUFFIX_LENGTH; i++) {
      const b = fallbackBytes && fallbackBytes.length ? fallbackBytes[i % fallbackBytes.length] & 0xff : 0;
      suffix += CODE_ALPHABET[b % alphaLen];
    }
  }
  return `${safePrefix}-${suffix}`;
}

function hashSeed(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seedStr) {
  let a = hashSeed(String(seedStr));
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleWithSeed(items, seedStr) {
  const arr = [...items];
  const rand = mulberry32(seedStr);
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function cryptoRandomInt(max, rng) {
  if (max <= 1) return 0;
  if (typeof rng === 'function') {
    return Math.min(max - 1, Math.max(0, Math.floor(rng() * max)));
  }
  return crypto.randomInt(0, max);
}

function shuffleArrayCrypto(items, rng) {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = cryptoRandomInt(i + 1, rng);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function cleanAttachment(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.url !== 'string') return null;
  const url = raw.url.trim();
  if (!url || url.length > 2048) return null;
  if (/[\s\x00-\x1f"<>]/.test(url)) return null;

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
  if (parsed.protocol !== 'https:' && !isLocalHttp) return null;
  if (!parsed.hostname || parsed.username || parsed.password) return null;

  const fileName = cleanStr(raw.fileName, '', 200);
  if (!fileName) return null;

  const rawStoragePath = cleanStr(raw.storagePath, '', 512);
  const storagePath =
    rawStoragePath && !rawStoragePath.includes('..') && !rawStoragePath.startsWith('/')
      ? rawStoragePath
      : '';

  const rawMime = cleanStr(raw.mimeType, 'application/pdf', 120).toLowerCase();
  const mimeType = ALLOWED_ATTACHMENT_MIMES.has(rawMime) ? rawMime : 'application/pdf';

  return {
    url,
    storagePath,
    fileName,
    mimeType,
    size: Number.isFinite(Number(raw.size)) ? Math.max(0, Math.floor(Number(raw.size))) : 0,
    pageRange: cleanStr(raw.pageRange, '', 80),
  };
}

function validateAndNormalizeTemplate(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Modelo do Oráculo inválido.');
  }

  const rawSheets = Array.isArray(raw.sheets) ? raw.sheets : [];
  if (rawSheets.length < 2 || rawSheets.length > MAX_SHEETS) {
    throw new Error(`O modelo precisa ter entre 2 e ${MAX_SHEETS} fichas.`);
  }

  const sheetIds = new Set();
  const sheets = rawSheets.map((s, idx) => {
    const id = cleanSlug(s?.id, `ficha_${idx + 1}`);
    if (sheetIds.has(id)) {
      throw new Error(`ID de ficha duplicado: ${id}`);
    }
    sheetIds.add(id);

    const name = cleanStr(s?.name, '', 140);
    if (!name) {
      throw new Error(`Nome obrigatório na ficha ${id}.`);
    }

    const attrIds = new Set();
    const attributes = (Array.isArray(s?.attributes) ? s.attributes : []).slice(0, 32).map((attr, i) => ({
      id: ensureUniqueItemSlug(attr?.id, `attr_${i + 1}`, attrIds),
      label: cleanStr(attr?.label, `Atributo ${i + 1}`, 80),
      value: cleanStr(String(attr?.value ?? ''), '0', 80),
      note: cleanStr(attr?.note, '', 200),
    }));

    const statIds = new Set();
    const derivedStats = (Array.isArray(s?.derivedStats) ? s.derivedStats : []).slice(0, 24).map((st, i) => ({
      id: ensureUniqueItemSlug(st?.id, `stat_${i + 1}`, statIds),
      label: cleanStr(st?.label, `Status ${i + 1}`, 80),
      value: cleanStr(String(st?.value ?? ''), '0', 100),
    }));

    const traits = (Array.isArray(s?.traits) ? s.traits : []).slice(0, 32).map((tr) => ({
      name: cleanStr(tr?.name, 'Traço', 140),
      description: cleanStr(tr?.description, '', 1200),
    }));

    const abilityIds = new Set();
    const abilities = (Array.isArray(s?.abilities) ? s.abilities : []).slice(0, 60).map((ab, i) => ({
      id: ensureUniqueItemSlug(ab?.id, `${id}_ab_${i + 1}`, abilityIds),
      name: cleanStr(ab?.name, `Habilidade ${i + 1}`, 140),
      category: cleanStr(ab?.category, 'Geral', 80),
      cost: cleanStr(ab?.cost, '', 80),
      description: cleanStr(ab?.description, '', 1600),
    }));

    const flavorIds = new Set();
    const flavorFields = (Array.isArray(s?.flavorFields) ? s.flavorFields : []).slice(0, 16).map((ff, i) => ({
      id: ensureUniqueItemSlug(ff?.id, `campo_${i + 1}`, flavorIds),
      label: cleanStr(ff?.label, `Detalhe ${i + 1}`, 100),
      placeholder: cleanStr(ff?.placeholder, '', 160),
      hint: cleanStr(ff?.hint, '', 240),
    }));

    const contentFormat = s?.contentFormat === 'plain' ? 'plain' : 'markdown';
    const rawThemeColor = cleanStr(s?.themeColor, '#FF8C00', 32);
    const themeColor = /^#[0-9A-Fa-f]{3,8}$/.test(rawThemeColor) ? rawThemeColor : '#FF8C00';

    return {
      id,
      name,
      origin: cleanStr(s?.origin, '', 120),
      subtitle: cleanStr(s?.subtitle, '', 160),
      summary: cleanStr(s?.summary, '', 2400),
      revealNarrative: cleanStr(s?.revealNarrative, '', 5000),
      unexpectedNarrative: cleanStr(s?.unexpectedNarrative, '', 5000),
      themeColor,
      contentFormat,
      body: cleanBody(s?.body, 60000),
      attachment: cleanAttachment(s?.attachment),
      useSharedDocument: Boolean(s?.useSharedDocument),
      sharedPageRange: cleanStr(s?.sharedPageRange, '', 80),
      attributes,
      derivedStats,
      traits,
      abilities,
      flavorFields,
    };
  });

  const rawIntake = Array.isArray(raw.intakeFields) ? raw.intakeFields : [];
  if (rawIntake.length > MAX_INTAKE_FIELDS) {
    throw new Error(`Máximo de ${MAX_INTAKE_FIELDS} campos de identificação.`);
  }
  const intakeIds = new Set();
  const intakeFields = rawIntake.map((f, idx) => {
    const id = cleanSlug(f?.id, `field_${idx + 1}`);
    if (intakeIds.has(id)) {
      throw new Error(`Campo de identificação duplicado: ${id}`);
    }
    intakeIds.add(id);
    const type = f?.type === 'textarea' || f?.type === 'number' ? f.type : 'text';
    const maxLength = Math.min(Math.max(Math.floor(Number(f?.maxLength) || 400), 1), 2000);
    return {
      id,
      label: cleanStr(f?.label, id, 100),
      type,
      required: Boolean(f?.required),
      placeholder: cleanStr(f?.placeholder, '', 160),
      maxLength,
    };
  });

  const rawQuestions = Array.isArray(raw.questions) ? raw.questions : [];
  if (rawQuestions.length > MAX_QUESTIONS) {
    throw new Error(`Máximo de ${MAX_QUESTIONS} perguntas.`);
  }
  const questionIds = new Set();
  const questions = rawQuestions.map((q, qIdx) => {
    const qId = cleanSlug(q?.id, `q${qIdx + 1}`);
    if (questionIds.has(qId)) {
      throw new Error(`ID de pergunta duplicado: ${qId}`);
    }
    questionIds.add(qId);
    const prompt = cleanStr(q?.prompt, '', 800);
    if (!prompt) {
      throw new Error(`Enunciado obrigatório na pergunta ${qId}.`);
    }
    const weight = clampDecimal(q?.weight, 0.0001, 100, 1);
    const rawOpts = Array.isArray(q?.options) ? q.options : [];
    if (rawOpts.length < 2 || rawOpts.length > MAX_OPTIONS_PER_QUESTION) {
      throw new Error(`Pergunta ${qId} precisa ter entre 2 e ${MAX_OPTIONS_PER_QUESTION} alternativas.`);
    }
    const optIds = new Set();
    const options = rawOpts.map((opt, oIdx) => {
      const optId = cleanSlug(opt?.id, `${qId}_opt_${oIdx + 1}`);
      if (optIds.has(optId)) {
        throw new Error(`ID de alternativa duplicado em ${qId}: ${optId}`);
      }
      optIds.add(optId);
      const text = cleanStr(opt?.text, '', 600);
      if (!text) {
        throw new Error(`Texto obrigatório na alternativa ${optId}.`);
      }

      let weights = null;
      if (opt?.weights && typeof opt.weights === 'object' && !Array.isArray(opt.weights)) {
        const cleanedWeights = {};
        for (const k of Object.keys(opt.weights)) {
          if (RESERVED_KEYS.has(k) || !Object.prototype.hasOwnProperty.call(opt.weights, k)) {
            throw new Error(`Alternativa ${optId} aponta peso para ficha inválida: ${k}`);
          }
          if (!sheetIds.has(k)) {
            throw new Error(`Alternativa ${optId} aponta peso para ficha inexistente: ${k}`);
          }
          const v = opt.weights[k];
          const n = round4(v);
          if (n !== 0) {
            cleanedWeights[k] = clampDecimal(n, -100, 100, 0);
          }
        }
        if (Object.keys(cleanedWeights).length > 0) {
          weights = cleanedWeights;
        }
      }

      const hasRawPrimary = typeof opt?.primary === 'string' && opt.primary.trim().length > 0;
      const rawPrimary = cleanSlug(opt?.primary, '');
      if (hasRawPrimary && !rawPrimary) {
        throw new Error(`Alternativa ${optId} aponta para ficha inválida: ${opt.primary}`);
      }
      const primary = rawPrimary && sheetIds.has(rawPrimary) ? rawPrimary : null;
      if (rawPrimary && !primary) {
        throw new Error(`Alternativa ${optId} aponta para ficha inexistente: ${rawPrimary}`);
      }

      const hasRawSec = typeof opt?.secondary === 'string' && opt.secondary.trim().length > 0;
      const rawSec = cleanSlug(opt?.secondary, '');
      if (hasRawSec && !rawSec) {
        throw new Error(`Alternativa ${optId} aponta secundária inválida: ${opt.secondary}`);
      }
      const secondary = rawSec && rawSec !== primary && sheetIds.has(rawSec) ? rawSec : null;
      if (rawSec && rawSec !== primary && !secondary) {
        throw new Error(`Alternativa ${optId} aponta secundária inexistente: ${rawSec}`);
      }
      if (!weights && !primary) {
        throw new Error(`Alternativa ${optId} precisa apontar ao menos uma ficha ou pesos decimais.`);
      }
      return {
        id: optId,
        text,
        primary,
        secondary,
        weights,
      };
    });
    return { id: qId, prompt, weight, options };
  });

  const rawWords = Array.isArray(raw.syncWords) ? raw.syncWords : [];
  if (rawWords.length > MAX_WORDS) {
    throw new Error(`Máximo de ${MAX_WORDS} palavras-chave.`);
  }
  const wordIds = new Set();
  const syncWords = rawWords.map((w, idx) => {
    const id = cleanSlug(w?.id, `w_${idx + 1}`);
    if (wordIds.has(id)) {
      throw new Error(`ID de palavra duplicado: ${id}`);
    }
    wordIds.add(id);
    const label = cleanStr(w?.label, '', 80);
    if (!label) {
      throw new Error(`Rótulo obrigatório na palavra ${id}.`);
    }
    const sheetId = cleanSlug(w?.sheetId, '');
    if (!sheetIds.has(sheetId)) {
      throw new Error(`Palavra ${id} aponta para ficha inexistente: ${sheetId}`);
    }
    const weight =
      w?.weight !== undefined && w?.weight !== null && w?.weight !== '' && typeof w?.weight !== 'boolean'
        ? clampDecimal(w.weight, -100, 100, 1)
        : null;
    return { id, label, sheetId, weight };
  });

  const sr = raw.scoringRules && typeof raw.scoringRules === 'object' ? raw.scoringRules : {};
  const questionPrimaryPoints = clampDecimal(sr.questionPrimaryPoints, 0, 100, 2);
  const questionSecondaryPoints = clampDecimal(sr.questionSecondaryPoints, 0, 100, 0.75);
  const wordMatchPoints = clampDecimal(sr.wordMatchPoints, 0, 100, 1);
  const wordPairSyncBonus = clampDecimal(sr.wordPairSyncBonus, 0, 100, 0.5);
  const specificityBonus = clampDecimal(sr.specificityBonus, 0, 10, 0.15);
  const coherenceBonus = clampDecimal(sr.coherenceBonus, 0, 20, 0.35);
  const normalizeScores = sr.normalizeScores !== false;
  const defaultWords = Math.min(5, syncWords.length);

  if (typeof sr.requiredWordCount === 'boolean') {
    throw new Error('requiredWordCount inválido para a quantidade de palavras do modelo.');
  }
  const hasExplicitReqWords =
    sr.requiredWordCount !== undefined &&
    sr.requiredWordCount !== null &&
    sr.requiredWordCount !== '';
  const numReqWords = hasExplicitReqWords ? Number(sr.requiredWordCount) : defaultWords;
  if (
    !Number.isFinite(numReqWords) ||
    !Number.isInteger(numReqWords) ||
    numReqWords < 0 ||
    numReqWords > syncWords.length
  ) {
    throw new Error('requiredWordCount inválido para a quantidade de palavras do modelo.');
  }
  const rawReqWords = numReqWords;

  if (questions.length === 0 && rawReqWords === 0) {
    throw new Error('O modelo precisa ter ao menos 1 pergunta ou exigir ao menos 1 palavra-chave.');
  }
  const unexpectedThreshold = clampDecimal(sr.unexpectedThreshold, 0, 100, 0);

  // Pesos posicionais opcionais por ordem de clique (ex.: [1.1600, 1.0800, 1.0400, 1.0200, 1.0100])
  let wordPositionWeights;
  if (Array.isArray(sr.wordPositionWeights) && sr.wordPositionWeights.length > 0) {
    const cleanedPos = sr.wordPositionWeights
      .slice(0, MAX_WORDS)
      .map((v) => clampDecimal(v, -100, 100, wordMatchPoints));
    if (cleanedPos.length > 0) {
      wordPositionWeights = cleanedPos;
    }
  }

  // Bônus cumulativo opcional por quantidade de palavras da mesma ficha (ex.: { "2": 0.2500, "3": 0.7500 })
  let wordCountBonuses;
  if (sr.wordCountBonuses && typeof sr.wordCountBonuses === 'object' && !Array.isArray(sr.wordCountBonuses)) {
    const cleanedBonuses = {};
    for (const [k, v] of Object.entries(sr.wordCountBonuses)) {
      if (RESERVED_KEYS.has(k)) continue;
      const countInt = Number(k);
      if (!Number.isInteger(countInt) || countInt < 1 || countInt > MAX_WORDS) continue;
      const val = clampDecimal(v, -100, 100, 0);
      if (val !== 0) cleanedBonuses[String(countInt)] = val;
    }
    if (Object.keys(cleanedBonuses).length > 0) {
      wordCountBonuses = cleanedBonuses;
    }
  }

  const codePrefix = sanitizePrefix(raw.codePrefix || 'ORC');
  const rawCopy = raw.copy && typeof raw.copy === 'object' ? raw.copy : {};

  const result = stripUndefined({
    id: cleanSlug(raw.id, `tpl_${Date.now()}`),
    name: cleanStr(raw.name, 'Modelo do Oráculo', 140),
    rpgSystem: cleanStr(raw.rpgSystem, 'Sistema Livre', 120),
    description: cleanStr(raw.description, '', 1200),
    codePrefix,
    sharedDocument: cleanAttachment(raw.sharedDocument),
    scoringRules: {
      questionPrimaryPoints,
      questionSecondaryPoints,
      wordMatchPoints,
      wordPairSyncBonus,
      requiredWordCount: rawReqWords,
      specificityBonus,
      coherenceBonus,
      normalizeScores,
      unexpectedThreshold,
      ...(wordPositionWeights ? { wordPositionWeights } : {}),
      ...(wordCountBonuses ? { wordCountBonuses } : {}),
    },
    intakeFields,
    sheets,
    questions,
    syncWords,
    copy: {
      accessPrompt: cleanStr(rawCopy.accessPrompt, 'Informe o código individual da sua vaga para iniciar o questionário.', 240),
      intakePhaseTitle: cleanStr(rawCopy.intakePhaseTitle, 'Identificação', 120),
      quizPhaseTitle: cleanStr(rawCopy.quizPhaseTitle, 'Questionário', 120),
      wordsPhaseTitle: cleanStr(rawCopy.wordsPhaseTitle, 'Palavras-Chave (em ordem de afinidade)', 120),
      waitPhaseTitle: cleanStr(rawCopy.waitPhaseTitle, 'Aguardando Designação', 120),
      dossierPhaseTitle: cleanStr(rawCopy.dossierPhaseTitle, 'Ficha Designada', 120),
      unexpectedBadge: cleanStr(rawCopy.unexpectedBadge, 'Designação Inesperada', 120),
    },
  });

  const totalBytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
  if (totalBytes > MAX_TEMPLATE_BYTES) {
    throw new Error(
      'O tamanho total do modelo excede o limite de 600 KB do Firestore. Reduza textos extensos ou use PDF anexado.',
    );
  }

  return result;
}

function getOptionContribution(option, rules, sheetIdsSet) {
  const contrib = {};
  if (option.weights && typeof option.weights === 'object') {
    for (const [k, v] of Object.entries(option.weights)) {
      if (sheetIdsSet.has(k)) {
        const val = round4(v);
        if (val !== 0) contrib[k] = val;
      }
    }
    return contrib;
  }
  if (option.primary && sheetIdsSet.has(option.primary) && rules.questionPrimaryPoints !== 0) {
    contrib[option.primary] = (contrib[option.primary] || 0) + rules.questionPrimaryPoints;
  }
  if (
    option.secondary &&
    option.secondary !== option.primary &&
    sheetIdsSet.has(option.secondary) &&
    rules.questionSecondaryPoints !== 0
  ) {
    contrib[option.secondary] = (contrib[option.secondary] || 0) + rules.questionSecondaryPoints;
  }
  return contrib;
}

/**
 * Compara prioridade de palavras entre dois candidatos (A vs B) para uma ficha.
 * Retorno > 0 significa A vence B; < 0 significa B vence A; 0 = empate exato.
 * Regra:
 *  1) Mais palavras referentes à ficha vence.
 *  2) Ordem de clique (1ª < 2ª < 3ª < 4ª...): quem acertou antes vence.
 */
function compareWordPriority(hitsA, posA, hitsB, posB) {
  if (hitsA !== hitsB) return hitsA - hitsB;
  const a = Array.isArray(posA) ? posA : [];
  const b = Array.isArray(posB) ? posB : [];
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) {
      return b[i] - a[i]; // posição menor (mais cedo) vence
    }
  }
  return a.length - b.length;
}

function wordOrderBitmask(positions, maxWords) {
  let mask = 0n;
  if (!Array.isArray(positions) || maxWords <= 0) return mask;
  for (const pos of positions) {
    if (Number.isInteger(pos) && pos >= 1 && pos <= maxWords) {
      mask |= 1n << BigInt(maxWords - pos);
    }
  }
  return mask;
}

function calculateAffinity(template, answers, selectedWordIds) {
  if (!template || !Array.isArray(template.sheets) || template.sheets.length === 0) {
    throw new Error('Modelo inválido para cálculo.');
  }

  const sheetIds = template.sheets.map((s) => s.id);
  const sheetIdsSet = new Set(sheetIds);
  const questions = Array.isArray(template.questions) ? template.questions : [];
  const syncWords = Array.isArray(template.syncWords) ? template.syncWords : [];
  const sr = template.scoringRules || {};

  const rawReqCount =
    sr.requiredWordCount !== undefined && sr.requiredWordCount !== null && sr.requiredWordCount !== ''
      ? Number(sr.requiredWordCount)
      : Math.min(5, syncWords.length);
  if (
    typeof sr.requiredWordCount === 'boolean' ||
    !Number.isFinite(rawReqCount) ||
    !Number.isInteger(rawReqCount) ||
    rawReqCount < 0
  ) {
    throw new Error('requiredWordCount inválido.');
  }

  const rules = {
    questionPrimaryPoints: round4(sr.questionPrimaryPoints ?? 2),
    questionSecondaryPoints: round4(sr.questionSecondaryPoints ?? 0.75),
    wordMatchPoints: round4(sr.wordMatchPoints ?? 1),
    wordPairSyncBonus: round4(sr.wordPairSyncBonus ?? 0.5),
    requiredWordCount: rawReqCount,
    specificityBonus: round4(sr.specificityBonus ?? 0.15),
    coherenceBonus: round4(sr.coherenceBonus ?? 0.35),
    normalizeScores: sr.normalizeScores !== false,
    unexpectedThreshold: round4(sr.unexpectedThreshold ?? 0),
    wordPositionWeights:
      Array.isArray(sr.wordPositionWeights) && sr.wordPositionWeights.length > 0
        ? sr.wordPositionWeights.map((v) => round4(v))
        : null,
    wordCountBonuses:
      sr.wordCountBonuses && typeof sr.wordCountBonuses === 'object' && !Array.isArray(sr.wordCountBonuses) && Object.keys(sr.wordCountBonuses).length > 0
        ? sr.wordCountBonuses
        : null,
  };

  for (const q of questions) {
    if (!answers || typeof answers[q.id] !== 'string' || !answers[q.id]) {
      throw new Error(`Pergunta obrigatória não respondida: ${q.id}`);
    }
  }

  if (selectedWordIds !== undefined && selectedWordIds !== null && !Array.isArray(selectedWordIds)) {
    throw new Error('selectedWordIds deve ser uma lista.');
  }
  const rawSelectedList = Array.isArray(selectedWordIds) ? selectedWordIds : [];
  if (rawSelectedList.length > MAX_WORDS * 2) {
    throw new Error(`Máximo de ${MAX_WORDS} palavras selecionadas excedido.`);
  }

  const orderedUniqueWords = [];
  const seenWords = new Set();
  for (const wid of rawSelectedList) {
    if (typeof wid !== 'string' || !wid) {
      throw new Error('ID de palavra selecionada inválido.');
    }
    if (seenWords.has(wid)) {
      throw new Error(`Palavras duplicadas não são permitidas: ${wid}`);
    }
    seenWords.add(wid);
    orderedUniqueWords.push(wid);
  }

  if (rules.requiredWordCount > 0 && orderedUniqueWords.length !== rules.requiredWordCount) {
    throw new Error(`É necessário selecionar exatamente ${rules.requiredWordCount} palavras distintas.`);
  }
  if (rules.requiredWordCount === 0 && orderedUniqueWords.length > 0) {
    throw new Error('Este modelo não utiliza palavras-chave.');
  }

  // Frequência de cada ficha nas alternativas positivas (para o fator de especificidade).
  const sheetOptionFreq = Object.fromEntries(sheetIds.map((id) => [id, 0]));
  for (const q of questions) {
    for (const opt of q.options || []) {
      const contrib = getOptionContribution(opt, rules, sheetIdsSet);
      for (const [sid, pts] of Object.entries(contrib)) {
        if (pts > 0) sheetOptionFreq[sid] += 1;
      }
    }
  }

  // Palavras por ficha (para especificidade e teto máximo).
  const wordsBySheet = Object.fromEntries(sheetIds.map((id) => [id, []]));
  const wordMap = new Map();
  for (const w of syncWords) {
    wordMap.set(w.id, w);
    if (sheetIdsSet.has(w.sheetId)) {
      wordsBySheet[w.sheetId].push(w);
    }
  }

  const qRaw = Object.fromEntries(sheetIds.map((id) => [id, 0]));
  const maxQRaw = Object.fromEntries(sheetIds.map((id) => [id, 0]));
  const minQRaw = Object.fromEntries(sheetIds.map((id) => [id, 0]));

  for (const q of questions) {
    const rawQWeight = Number(q.weight ?? 1);
    const qWeight = Number.isFinite(rawQWeight) ? round4(Math.max(0, rawQWeight)) : 0;
    const chosen = (q.options || []).find((opt) => opt.id === answers[q.id]);
    if (!chosen) {
      throw new Error(`Alternativa inválida para ${q.id}: ${answers[q.id]}`);
    }

    // Contribuição obtida nesta pergunta
    const chosenContrib = getOptionContribution(chosen, rules, sheetIdsSet);
    for (const [sid, basePts] of Object.entries(chosenContrib)) {
      let delta = basePts * qWeight;
      if (basePts > 0 && rules.specificityBonus > 0) {
        delta += (rules.specificityBonus / Math.max(1, sheetOptionFreq[sid])) * qWeight;
      }
      qRaw[sid] += delta;
    }

    // Máximo e mínimo possíveis nesta pergunta para cada ficha
    const bestInQuestion = Object.fromEntries(sheetIds.map((id) => [id, 0]));
    const worstInQuestion = Object.fromEntries(sheetIds.map((id) => [id, 0]));
    for (const opt of q.options || []) {
      const contrib = getOptionContribution(opt, rules, sheetIdsSet);
      for (const [sid, basePts] of Object.entries(contrib)) {
        let delta = basePts * qWeight;
        if (basePts > 0 && rules.specificityBonus > 0) {
          delta += (rules.specificityBonus / Math.max(1, sheetOptionFreq[sid])) * qWeight;
        }
        if (delta > bestInQuestion[sid]) bestInQuestion[sid] = delta;
        if (delta < worstInQuestion[sid]) worstInQuestion[sid] = delta;
      }
    }
    for (const sid of sheetIds) {
      maxQRaw[sid] += bestInQuestion[sid];
      minQRaw[sid] += worstInQuestion[sid];
    }
  }

  const wRaw = Object.fromEntries(sheetIds.map((id) => [id, 0]));
  const maxWRaw = Object.fromEntries(sheetIds.map((id) => [id, 0]));
  const minWRaw = Object.fromEntries(sheetIds.map((id) => [id, 0]));
  const wordHits = Object.fromEntries(sheetIds.map((id) => [id, 0]));
  const wordPositions = Object.fromEntries(sheetIds.map((id) => [id, []]));

  orderedUniqueWords.forEach((wordId, idx) => {
    const word = wordMap.get(wordId);
    if (!word) {
      throw new Error(`Palavra inválida: ${wordId}`);
    }
    const sid = word.sheetId;
    const positionalDefault =
      rules.wordPositionWeights && idx < rules.wordPositionWeights.length
        ? rules.wordPositionWeights[idx]
        : rules.wordMatchPoints;
    const basePts = word.weight !== null && word.weight !== undefined ? round4(word.weight) : positionalDefault;
    const totalForSheet = Math.max(1, wordsBySheet[sid].length);
    let delta = basePts;
    if (basePts > 0 && rules.specificityBonus > 0) {
      delta += rules.specificityBonus / totalForSheet;
    }
    wRaw[sid] += delta;
    // Palavras com peso >= 0 contam como afinidade/escolha da ficha para desempate de ordem.
    // Palavras com peso < 0 são penalidades contra a ficha e NÃO contam como acerto a favor dela.
    if (basePts >= 0) {
      wordHits[sid] += 1;
      wordPositions[sid].push(idx + 1); // 1-based click order
    }
  });

  const matchedPairs = [];
  for (const sid of sheetIds) {
    const totalForSheet = Math.max(1, wordsBySheet[sid].length);
    // Bônus por múltiplas palavras sincronizadas (mapa explícito wordCountBonuses ou wordPairSyncBonus)
    if (rules.wordCountBonuses) {
      const explicitBonus = round4(rules.wordCountBonuses[String(wordHits[sid])] ?? 0);
      if (explicitBonus !== 0 && wRaw[sid] > 0) {
        wRaw[sid] += explicitBonus;
      }
      if (wordHits[sid] >= 2) {
        matchedPairs.push(sid);
      }
    } else if (wordHits[sid] >= 2 && wRaw[sid] > 0 && rules.wordPairSyncBonus > 0) {
      wRaw[sid] += rules.wordPairSyncBonus * (wordHits[sid] / totalForSheet);
      matchedPairs.push(sid);
    } else if (wordHits[sid] >= 2) {
      matchedPairs.push(sid);
    }

    // Máximo e mínimo possíveis de palavras para esta ficha
    if (rules.requiredWordCount > 0 && wordsBySheet[sid].length > 0) {
      const sheetWords = wordsBySheet[sid];
      const take = Math.min(rules.requiredWordCount, sheetWords.length);
      const explicitWeights = sheetWords.map((w, i) => {
        const fallbackPos =
          rules.wordPositionWeights && i < rules.wordPositionWeights.length
            ? rules.wordPositionWeights[i]
            : rules.wordMatchPoints;
        const basePts = w.weight !== null && w.weight !== undefined ? round4(w.weight) : fallbackPos;
        return basePts + (basePts > 0 && rules.specificityBonus > 0 ? rules.specificityBonus / totalForSheet : 0);
      });
      const possibleWordScores = explicitWeights.filter((v) => v > 0).sort((a, b) => b - a);
      const takePos = Math.min(take, possibleWordScores.length);
      let sumMax = 0;
      for (let i = 0; i < takePos; i++) sumMax += possibleWordScores[i];
      if (rules.wordCountBonuses) {
        const maxBonus = round4(rules.wordCountBonuses[String(takePos)] ?? 0);
        if (maxBonus > 0) sumMax += maxBonus;
      } else if (takePos >= 2 && rules.wordPairSyncBonus > 0) {
        sumMax += rules.wordPairSyncBonus * (takePos / totalForSheet);
      }
      maxWRaw[sid] = sumMax;

      const negativeWordScores = explicitWeights.filter((v) => v < 0).sort((a, b) => a - b);
      const takeNeg = Math.min(take, negativeWordScores.length);
      let sumMin = 0;
      for (let i = 0; i < takeNeg; i++) sumMin += negativeWordScores[i];
      minWRaw[sid] = sumMin;
    }
  }

  const hasBothStages = questions.length > 0 && rules.requiredWordCount > 0;
  const scores = {};

  for (const sid of sheetIds) {
    let coherence = 0;
    let maxCoherence = 0;
    if (hasBothStages && rules.coherenceBonus > 0 && maxQRaw[sid] > 0 && maxWRaw[sid] > 0) {
      maxCoherence = rules.coherenceBonus;
      if (qRaw[sid] > 0 && wRaw[sid] > 0) {
        const qRatio = Math.min(1, qRaw[sid] / maxQRaw[sid]);
        const wRatio = Math.min(1, wRaw[sid] / maxWRaw[sid]);
        coherence = rules.coherenceBonus * qRatio * wRatio;
      }
    }

    const rawTotal = qRaw[sid] + wRaw[sid] + coherence;
    const maxPossible = maxQRaw[sid] + maxWRaw[sid] + maxCoherence;
    const minPossible = minQRaw[sid] + minWRaw[sid];

    if (rules.normalizeScores) {
      if (maxPossible > 0) {
        const pct = (rawTotal / maxPossible) * 100;
        scores[sid] = round4(Math.min(100, Math.max(-100, pct)));
      } else if (rawTotal < 0) {
        const negPct = minPossible < 0 ? (rawTotal / Math.abs(minPossible)) * 100 : -100;
        scores[sid] = round4(Math.min(0, Math.max(-100, negPct)));
      } else {
        scores[sid] = 0;
      }
    } else {
      scores[sid] = round4(rawTotal);
    }
  }

  const ranking = [...sheetIds].sort((a, b) => {
    const diff = toMicro(scores[b]) - toMicro(scores[a]);
    if (diff !== 0) return diff;
    return compareWordPriority(wordHits[b], wordPositions[b], wordHits[a], wordPositions[a]);
  });

  return {
    scores,
    ranking,
    wordHits,
    wordPositions,
    matchedPairs,
    selectedWordIds: orderedUniqueWords,
  };
}

/**
 * Algoritmo Húngaro (Kuhn-Munkres) exato em BigInt para maximização 1-para-1.
 * Aceita matriz retangular N x K com 1 <= N <= K.
 * Retorna array `assignment` de tamanho N onde assignment[i] = índice da coluna escolhida (0..K-1).
 */
function solveHungarianMaxBigInt(weights) {
  if (
    !Array.isArray(weights) ||
    weights.length === 0 ||
    !Array.isArray(weights[0]) ||
    weights[0].length === 0 ||
    weights.length > weights[0].length
  ) {
    throw new Error('Dimensões inválidas para matriz Húngara.');
  }
  const n = weights.length;
  const k = weights[0].length;
  let maxW = BigInt(weights[0][0]);
  let minW = maxW;
  for (let i = 0; i < n; i++) {
    if (!Array.isArray(weights[i]) || weights[i].length !== k) {
      throw new Error('Dimensões inválidas para matriz Húngara.');
    }
    for (let j = 0; j < k; j++) {
      const cell = BigInt(weights[i][j]);
      if (cell > maxW) maxW = cell;
      if (cell < minW) minW = cell;
    }
  }

  // Matriz de custo 1-indexada (0n <= cost <= span)
  const cost = Array.from({ length: n + 1 }, (_, i) => {
    const row = new Array(k + 1).fill(0n);
    if (i > 0) {
      for (let j = 1; j <= k; j++) {
        row[j] = maxW - BigInt(weights[i - 1][j - 1]);
      }
    }
    return row;
  });

  const span = maxW - minW;
  const INF = (span + 1n) * BigInt(n + 2) + 1000000n;
  const u = new Array(n + 1).fill(0n);
  const v = new Array(k + 1).fill(0n);
  const p = new Array(k + 1).fill(0);
  const way = new Array(k + 1).fill(0);

  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array(k + 1).fill(INF);
    const used = new Array(k + 1).fill(false);

    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = INF;
      let j1 = 0;
      for (let j = 1; j <= k; j++) {
        if (used[j]) continue;
        const cur = cost[i0][j] - u[i0] - v[j];
        if (cur < minv[j]) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j] < delta) {
          delta = minv[j];
          j1 = j;
        }
      }
      for (let j = 0; j <= k; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);

    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }

  const assignment = new Array(n).fill(-1);
  for (let j = 1; j <= k; j++) {
    if (p[j] > 0) {
      assignment[p[j] - 1] = j - 1;
    }
  }
  return assignment;
}

function safeWordHitsInt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

/**
 * Modo batch: bijeção 1-para-1 ótima entre N submissões e K fichas (1 <= N <= K <= 64).
 * Hierarquia estrita de otimização em BigInt:
 *   1) Maior soma de pontuação (precisão de 0.0001).
 *   2) Desempate por maior número de palavras referentes às fichas atribuídas.
 *   3) Desempate pela ordem em que as palavras foram selecionadas (1ª > 2ª > 3ª > ...).
 *   4) Empate absoluto residual: sorteio criptográfico (sem dado).
 */
function resolveBatchAssignments(submissions, template, rng) {
  const sheetIds = template.sheets.map((s) => s.id);
  const k = sheetIds.length;
  const n = Array.isArray(submissions) ? submissions.length : 0;

  if (n === 0 || n > k) {
    throw new Error(`Número inválido de submissões (${n}) para ${k} fichas.`);
  }

  const seenSlots = new Set();
  for (let i = 0; i < n; i++) {
    const sub = submissions[i];
    const code = typeof sub?.slotCode === 'string' ? sub.slotCode.trim() : '';
    if (!code) {
      throw new Error(`Submissão sem slotCode válido na posição ${i}.`);
    }
    if (seenSlots.has(code)) {
      throw new Error(`slotCode duplicado em resolveBatchAssignments: ${code}`);
    }
    seenSlots.add(code);
  }

  const unexpectedThreshold = round4(template.scoringRules?.unexpectedThreshold ?? 0);

  // Embaralhamento criptográfico das linhas/colunas antes do Húngaro garante
  // justiça absoluta caso haja empate idêntico até a ordem das palavras.
  const rowOrder = shuffleArrayCrypto(Array.from({ length: n }, (_, i) => i), rng);
  const colOrder = shuffleArrayCrypto(Array.from({ length: k }, (_, j) => j), rng);

  let maxSelectedWords = Math.max(
    1,
    Number.isFinite(Number(template.scoringRules?.requiredWordCount))
      ? Math.max(0, Math.floor(Number(template.scoringRules.requiredWordCount)))
      : 0,
  );
  let globalMinScoreMicro = 0;
  for (const sub of submissions) {
    const selLen = Array.isArray(sub.selectedWordIds) ? sub.selectedWordIds.length : 0;
    if (selLen > maxSelectedWords) maxSelectedWords = selLen;
    for (const sid of sheetIds) {
      const m = toMicro(sub.scores?.[sid] ?? 0);
      if (m < globalMinScoreMicro) globalMinScoreMicro = m;
      const hits = safeWordHitsInt(sub.wordHits?.[sid]);
      if (hits > maxSelectedWords) maxSelectedWords = hits;
      const positions = sub.wordPositions?.[sid];
      if (Array.isArray(positions)) {
        for (const pos of positions) {
          if (Number.isInteger(pos) && pos > maxSelectedWords) {
            maxSelectedWords = pos;
          }
        }
      }
    }
  }

  const posBucket = BigInt(n + 1) * (1n << BigInt(maxSelectedWords));
  const wordBucket = BigInt(n * maxSelectedWords + 2) * posBucket;

  function buildWeightMatrices(rows, cols) {
    const composite = [];
    const scoreOnly = [];
    for (let r = 0; r < rows.length; r++) {
      const sub = submissions[rows[r]];
      const cRow = [];
      const sRow = [];
      for (let c = 0; c < cols.length; c++) {
        const sid = sheetIds[cols[c]];
        const shiftedScore = BigInt(toMicro(sub.scores?.[sid] ?? 0) - globalMinScoreMicro);
        const hits = BigInt(safeWordHitsInt(sub.wordHits?.[sid]));
        const mask = wordOrderBitmask(sub.wordPositions?.[sid], maxSelectedWords);
        cRow.push(shiftedScore * wordBucket + hits * posBucket + mask);
        sRow.push(shiftedScore);
      }
      composite.push(cRow);
      scoreOnly.push(sRow);
    }
    return { composite, scoreOnly };
  }

  const { composite, scoreOnly } = buildWeightMatrices(rowOrder, colOrder);
  const chosenColInShuffled = solveHungarianMaxBigInt(composite);

  // Mapeia índice original da submissão -> índice original da ficha
  const finalMap = new Array(n).fill(-1);
  let bestCompositeSum = 0n;
  let bestScoreOnlySum = 0n;
  for (let r = 0; r < n; r++) {
    const c = chosenColInShuffled[r];
    finalMap[rowOrder[r]] = colOrder[c];
    bestCompositeSum += composite[r][c];
    bestScoreOnlySum += scoreOnly[r][c];
  }

  // Teste exato 1: Existe outra bijeção ótima com EXATAMENTE o mesmo peso composto (nota + palavras + ordem)?
  // Multiplicamos os pesos compostos por 2n e penalizamos em -1n as arestas da solução escolhida.
  // Se houver qualquer outra bijeção empatada em composite, ela terá soma original == bestCompositeSum.
  const penalizedComposite = composite.map((row, r) =>
    row.map((val, c) => val * 2n - (c === chosenColInShuffled[r] ? 1n : 0n)),
  );
  const altCompCols = solveHungarianMaxBigInt(penalizedComposite);
  let altCompositeOrigSum = 0n;
  const altCompositeMap = new Array(n).fill(-1);
  for (let r = 0; r < n; r++) {
    const c = altCompCols[r];
    altCompositeOrigSum += composite[r][c];
    altCompositeMap[rowOrder[r]] = colOrder[c];
  }
  const hadAbsoluteCryptoTie =
    altCompositeOrigSum === bestCompositeSum &&
    finalMap.some((sidIdx, idx) => sidIdx !== altCompositeMap[idx]);

  // Teste exato 2: Existe outra bijeção ótima com a MESMA soma de pontuação pura (scoreOnly),
  // mas peso composto menor (ou seja, decidida por quantidade/ordem de palavras)?
  const penalizedScoreOnly = scoreOnly.map((row, r) =>
    row.map((val, c) => val * 2n - (c === chosenColInShuffled[r] ? 1n : 0n)),
  );
  const altScoreCols = solveHungarianMaxBigInt(penalizedScoreOnly);
  let altScoreOrigSum = 0n;
  let altScoreCompositeSum = 0n;
  const altScoreMap = new Array(n).fill(-1);
  for (let r = 0; r < n; r++) {
    const c = altScoreCols[r];
    altScoreOrigSum += scoreOnly[r][c];
    altScoreCompositeSum += composite[r][c];
    altScoreMap[rowOrder[r]] = colOrder[c];
  }
  const scoreTieExists =
    altScoreOrigSum === bestScoreOnlySum &&
    finalMap.some((sidIdx, idx) => sidIdx !== altScoreMap[idx]);

  let hadWordOrderTieBreak = false;
  if (scoreTieExists && altScoreCompositeSum < bestCompositeSum) {
    hadWordOrderTieBreak = true;
  } else if (scoreTieExists) {
    // Caso exista tanto empate por palavra quanto empate criptográfico residual na mesma matriz,
    // verifica se uma bijeção ótima de scoreOnly com composite MINIMIZADO tem composite < bestCompositeSum.
    const minCompGivenMaxScore = scoreOnly.map((row, r) =>
      row.map((sVal, c) => sVal * wordBucket * BigInt(n + 2) - (composite[r][c] - sVal * wordBucket)),
    );
    const worstWordCols = solveHungarianMaxBigInt(minCompGivenMaxScore);
    let worstWordScoreSum = 0n;
    let worstWordCompSum = 0n;
    for (let r = 0; r < n; r++) {
      const c = worstWordCols[r];
      worstWordScoreSum += scoreOnly[r][c];
      worstWordCompSum += composite[r][c];
    }
    if (worstWordScoreSum === bestScoreOnlySum && worstWordCompSum < bestCompositeSum) {
      hadWordOrderTieBreak = true;
    }
  }

  const assignments = {};
  let totalScoreMicro = 0;
  let minScoreMicro = Infinity;
  let firstChoicesHit = 0;
  let totalWordHits = 0;

  for (let i = 0; i < n; i++) {
    const sub = submissions[i];
    const assignedSid = sheetIds[finalMap[i]];
    const score = round4(sub.scores?.[assignedSid] ?? 0);
    const scoreMicro = toMicro(score);
    const bestSubMicro = Math.max(...sheetIds.map((id) => toMicro(sub.scores?.[id] ?? 0)));
    const hits = safeWordHitsInt(sub.wordHits?.[assignedSid]);

    totalScoreMicro += scoreMicro;
    if (scoreMicro < minScoreMicro) minScoreMicro = scoreMicro;
    if (scoreMicro === bestSubMicro) firstChoicesHit += 1;
    totalWordHits += hits;

    assignments[sub.slotCode] = {
      sheetId: assignedSid,
      affinityScore: score,
      isUnexpectedAssignment: unexpectedThreshold > 0 && score <= unexpectedThreshold,
    };
  }

  const contenders = [];
  if (hadWordOrderTieBreak || hadAbsoluteCryptoTie) {
    const refAltMap = hadWordOrderTieBreak ? altScoreMap : altCompositeMap;
    const seenContenderKeys = new Set();
    const pushContender = (subIdx, sheetIdx, won) => {
      const sub = submissions[subIdx];
      const sid = sheetIds[sheetIdx];
      const key = `${sub.slotCode}::${sid}::${won ? '1' : '0'}`;
      if (seenContenderKeys.has(key)) return;
      seenContenderKeys.add(key);
      contenders.push({
        slotCode: sub.slotCode,
        sheetId: sid,
        score: round4(sub.scores?.[sid] ?? 0),
        wordHits: safeWordHitsInt(sub.wordHits?.[sid]),
        wordPositions: Array.isArray(sub.wordPositions?.[sid]) ? sub.wordPositions[sid] : [],
        won,
      });
    };

    for (let i = 0; i < n; i++) {
      if (finalMap[i] !== refAltMap[i]) {
        const assignedSheetIdx = finalMap[i];
        const assignedSid = sheetIds[assignedSheetIdx];
        const winnerScoreMicro = toMicro(submissions[i].scores?.[assignedSid] ?? 0);
        pushContender(i, assignedSheetIdx, true);

        // Inclui quem ficaria com esta mesma ficha na alocação alternativa empatada
        for (let j = 0; j < n; j++) {
          if (j !== i && refAltMap[j] === assignedSheetIdx) {
            pushContender(j, assignedSheetIdx, false);
          }
        }
        // Inclui também outros candidatos que empataram na mesma nota exata para esta ficha disputada
        for (let j = 0; j < n; j++) {
          if (j !== i && toMicro(submissions[j].scores?.[assignedSid] ?? 0) === winnerScoreMicro) {
            pushContender(j, assignedSheetIdx, false);
          }
        }
      }
    }
  }

  let tieBreakAudit = null;
  if (hadWordOrderTieBreak) {
    tieBreakAudit = {
      resolution: 'word_order',
      reason: hadAbsoluteCryptoTie
        ? 'Desempate resolvido por quantidade e ordem de seleção das palavras-chave (vagas restantes com empate absoluto definidas por sorteio criptográfico)'
        : 'Desempate resolvido por quantidade e ordem de seleção das palavras-chave',
      contenders,
    };
  } else if (hadAbsoluteCryptoTie) {
    tieBreakAudit = {
      resolution: 'crypto_random',
      reason: 'Empate absoluto até 0.0001 e na ordem das palavras — resolvido por sorteio criptográfico',
      contenders,
    };
  }

  return {
    assignments,
    metrics: {
      totalScore: round4(totalScoreMicro / SCORE_SCALE),
      minScore: round4((minScoreMicro === Infinity ? 0 : minScoreMicro) / SCORE_SCALE),
      firstChoicesHit,
      totalWordHits,
    },
    tieBreakAudit,
  };
}

/**
 * Modo instant: escolhe a melhor ficha livre do pool para um único jogador.
 * Critérios em ordem:
 *   1) Maior pontuação (4 casas decimais).
 *   2) Mais palavras referentes à ficha.
 *   3) Ordem de clique das palavras (1ª > 2ª > 3ª...).
 *   4) Sorteio criptográfico apenas se empate absoluto.
 */
function resolveInstantAssignment(submission, availablePool, template, rng) {
  if (!Array.isArray(availablePool) || availablePool.length === 0) {
    throw new Error('Todas as fichas desta sessão já foram atribuídas.');
  }

  const unexpectedThreshold = round4(template.scoringRules?.unexpectedThreshold ?? 0);
  const scores = submission.scores || {};
  const wordHits = submission.wordHits || {};
  const wordPositions = submission.wordPositions || {};

  const maxMicro = Math.max(...availablePool.map((sid) => toMicro(scores[sid] ?? 0)));
  const scoreTied = availablePool.filter((sid) => toMicro(scores[sid] ?? 0) === maxMicro);

  let chosenSheetId = scoreTied[0];
  let tieBreakAudit = null;

  if (scoreTied.length > 1) {
    const sortedByWords = [...scoreTied].sort((a, b) =>
      compareWordPriority(
        safeWordHitsInt(wordHits[b]),
        wordPositions[b],
        safeWordHitsInt(wordHits[a]),
        wordPositions[a],
      ),
    );
    const best = sortedByWords[0];
    const stillTied = sortedByWords.filter(
      (sid) =>
        compareWordPriority(
          safeWordHitsInt(wordHits[sid]),
          wordPositions[sid],
          safeWordHitsInt(wordHits[best]),
          wordPositions[best],
        ) === 0,
    );

    if (stillTied.length === 1) {
      chosenSheetId = stillTied[0];
      tieBreakAudit = {
        resolution: 'word_order',
        reason: 'Empate de pontuação resolvido por quantidade e ordem de seleção das palavras-chave',
        candidates: scoreTied,
        winnerId: chosenSheetId,
        contenders: scoreTied.map((sid) => ({
          slotCode: submission.slotCode,
          sheetId: sid,
          score: round4(scores[sid] ?? 0),
          wordHits: safeWordHitsInt(wordHits[sid]),
          wordPositions: Array.isArray(wordPositions[sid]) ? wordPositions[sid] : [],
          won: sid === chosenSheetId,
        })),
      };
    } else {
      chosenSheetId = stillTied[cryptoRandomInt(stillTied.length, rng)];
      tieBreakAudit = {
        resolution: 'crypto_random',
        reason: 'Empate absoluto até 0.0001 e ordem de palavras — resolvido por sorteio criptográfico',
        candidates: stillTied,
        winnerId: chosenSheetId,
        contenders: stillTied.map((sid) => ({
          slotCode: submission.slotCode,
          sheetId: sid,
          score: round4(scores[sid] ?? 0),
          wordHits: safeWordHitsInt(wordHits[sid]),
          wordPositions: Array.isArray(wordPositions[sid]) ? wordPositions[sid] : [],
          won: sid === chosenSheetId,
        })),
      };
    }
  }

  const finalScore = round4(maxMicro / SCORE_SCALE);
  return {
    sheetId: chosenSheetId,
    affinityScore: finalScore,
    isUnexpectedAssignment: unexpectedThreshold > 0 && finalScore <= unexpectedThreshold,
    remainingPool: availablePool.filter((id) => id !== chosenSheetId),
    tieBreakAudit,
  };
}

function sanitizePublicAttachment(att) {
  if (!att || typeof att !== 'object') return null;
  return {
    url: att.url,
    fileName: att.fileName,
    mimeType: att.mimeType,
    size: att.size,
    pageRange: att.pageRange || '',
  };
}

/**
 * Resolve o nome do novo personagem a partir dos dados preenchidos no formulário (intakeData).
 * Prioriza o campo de Nome Civil / Nome do Personagem (`civilName`, `characterName`, etc.);
 * se houver apenas 1 campo ou campo genérico, utiliza esse valor para que o personagem
 * sempre nasça com o nome informado pelo jogador (ex.: "Dodói").
 */
function resolveCharacterNameFromIntake(intakeData, intakeFields, fallbackName = 'Agente') {
  const data = intakeData && typeof intakeData === 'object' ? intakeData : {};
  const fields = Array.isArray(intakeFields) ? intakeFields : [];

  const getVal = (id) => (typeof data[id] === 'string' && data[id].trim() ? data[id].trim() : '');

  // 1) ID explícito de nome civil / personagem
  const charIdRe =
    /^(civilName|civil_name|nomeCivil|nome_civil|characterName|character_name|nomePersonagem|nome_personagem|personagem|codinome|agente)$/i;
  for (const f of fields) {
    if (f && typeof f.id === 'string' && charIdRe.test(f.id)) {
      const v = getVal(f.id);
      if (v) return v.slice(0, 60);
    }
  }
  for (const k of Object.keys(data)) {
    if (charIdRe.test(k)) {
      const v = getVal(k);
      if (v) return v.slice(0, 60);
    }
  }

  // 2) Rótulo do campo mencionando nome civil / personagem / codinome / agente
  const charLabelRe = /\b(nome\s+civil|personagem|codinome|agente|heroi)\b/i;
  for (const f of fields) {
    const labelNorm = String(f?.label || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
    if (charLabelRe.test(labelNorm)) {
      const v = getVal(f.id);
      if (v) return v.slice(0, 60);
    }
  }

  // 3) Se houver >= 2 campos e o 1º for o nome do jogador, usa o 2º; senão usa o 1º preenchido
  const nonEmptyByOrder = fields
    .map((f) => ({ field: f, val: getVal(f?.id) }))
    .filter((item) => Boolean(item.val));

  if (nonEmptyByOrder.length >= 2) {
    const first = nonEmptyByOrder[0].field;
    const firstLabelNorm = String(first?.label || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
    const isFirstPlayer =
      /^(playerName|player_name|nomeJogador|nome_jogador)$/i.test(String(first?.id || '')) ||
      /\bjogador\b/i.test(firstLabelNorm);
    if (isFirstPlayer) {
      return nonEmptyByOrder[1].val.slice(0, 60);
    }
  }
  if (nonEmptyByOrder.length >= 1) {
    return nonEmptyByOrder[0].val.slice(0, 60);
  }

  // 4) Qualquer valor não vazio no mapa ou fallback
  for (const v of Object.values(data)) {
    if (typeof v === 'string' && v.trim()) {
      return v.trim().slice(0, 60);
    }
  }
  const cleanFallback = typeof fallbackName === 'string' && fallbackName.trim() ? fallbackName.trim() : 'Agente';
  return cleanFallback.slice(0, 60);
}

/**
 * O que o próprio jogador respondeu, para a tela do resultado. Só texto de pergunta,
 * opção escolhida e palavras: nunca pesos, fichas ligadas às opções ou gabarito.
 */
function buildOwnAnswers(slot, template) {
  const answers = slot.answers && typeof slot.answers === 'object' ? slot.answers : {};
  const myAnswers = (template.questions || [])
    .filter((q) => typeof answers[q.id] === 'string')
    .map((q) => {
      const opt = (q.options || []).find((o) => o.id === answers[q.id]);
      return { questionId: q.id, prompt: q.prompt || '', answer: opt ? opt.text || '' : '' };
    });
  const wordLabel = new Map((template.syncWords || []).map((w) => [w.id, w.label || w.id]));
  const mySelectedWords = (Array.isArray(slot.selectedWordIds) ? slot.selectedWordIds : [])
    .map((id) => wordLabel.get(id))
    .filter(Boolean);
  return { myAnswers, mySelectedWords };
}

function buildPublicSlotPayload(session, slotCode) {
  if (
    !session ||
    !session.slots ||
    typeof slotCode !== 'string' ||
    RESERVED_KEYS.has(slotCode) ||
    !Object.prototype.hasOwnProperty.call(session.slots, slotCode)
  ) {
    return { found: false };
  }
  const slot = session.slots[slotCode];
  if (!slot || typeof slot !== 'object') {
    return { found: false };
  }
  if (slot.status === 'disqualified') {
    return { found: false, reason: 'disqualified' };
  }

  const template = session.templateSnapshot || {};
  const intakeFields = Array.isArray(template.intakeFields) ? template.intakeFields : [];
  const sheetsList = Array.isArray(template.sheets) ? template.sheets : [];
  const sheetNameById = new Map(sheetsList.map((s) => [s.id, s.name || s.id]));

  // Vagas desqualificadas somem do painel público e da contagem.
  const allSlots = Object.values(session.slots || {}).filter(
    (s) => s && typeof s === 'object' && s.status !== 'disqualified',
  );
  const submittedCount = allSlots.filter(
    (s) => s.status === 'submitted' || s.status === 'revealed',
  ).length;
  const totalSlots = allSlots.length;

  // Painel público da mesa: nunca expõe slotCode de outras vagas nem fichas antes da revelação.
  const tableProgress = allSlots
    .slice()
    .sort((a, b) => String(a.label || a.slotCode || '').localeCompare(String(b.label || b.slotCode || ''), 'pt-BR', { numeric: true }))
    .map((s, idx) => {
      const vals = [];
      if (s.intakeData && typeof s.intakeData === 'object') {
        for (const f of intakeFields) {
          const v = typeof s.intakeData[f.id] === 'string' ? s.intakeData[f.id].trim() : '';
          if (v) vals.push(v);
          if (vals.length >= 2) break;
        }
        if (vals.length === 0) {
          for (const v of Object.values(s.intakeData)) {
            if (typeof v === 'string' && v.trim()) {
              vals.push(v.trim());
              if (vals.length >= 2) break;
            }
          }
        }
      }
      const isRevealed = s.status === 'revealed' && Boolean(s.assignedSheetId);
      return {
        slotLabel: s.label || `Vaga ${String(idx + 1).padStart(2, '0')}`,
        status: s.status || 'pending',
        displayName: vals[0] || '',
        secondaryName: vals[1] || '',
        isCurrent: s.slotCode === slot.slotCode,
        resultSheetName: isRevealed ? sheetNameById.get(s.assignedSheetId) || s.assignedSheetId : null,
      };
    });

  const base = {
    found: true,
    slotCode: slot.slotCode,
    slotLabel: slot.label || null,
    sessionTitle: session.title || template.name || 'Oráculo',
    campaignId: session.campaignId || null,
    rpgSystem: template.rpgSystem || '',
    mode: session.mode,
    status: slot.status,
    locked: Boolean(slot.locked),
    resolved: Boolean(session.resolved),
    submittedCount,
    totalSlots,
    requiredWordCount: Number(template.scoringRules?.requiredWordCount ?? 0),
    copy: template.copy || {},
    intakeFields,
    intakeData: slot.intakeData || null,
    submittedAt: slot.submittedAt || null,
    createdCharacterId: slot.createdCharacterId || null,
    createdCharacterName: slot.createdCharacterName || null,
    tableProgress,
  };

  if (slot.status === 'pending') {
    const blindQuestions = (template.questions || []).map((q) => ({
      id: q.id,
      prompt: q.prompt,
      options: shuffleWithSeed(q.options || [], `${slot.slotCode}:q:${q.id}`).map((opt) => ({
        id: opt.id,
        text: opt.text,
      })),
    }));

    const blindWords = shuffleWithSeed(template.syncWords || [], `${slot.slotCode}:words`).map((w) => ({
      id: w.id,
      label: w.label,
    }));

    return {
      ...base,
      questions: blindQuestions,
      syncWords: blindWords,
    };
  }

  if (slot.status === 'revealed') {
    const rawSheet = (template.sheets || []).find((s) => s.id === slot.assignedSheetId) || null;
    const isUnexpected = Boolean(slot.isUnexpectedAssignment);
    const sheet = rawSheet
      ? {
          ...rawSheet,
          attachment: sanitizePublicAttachment(rawSheet.attachment),
          unexpectedNarrative: isUnexpected ? rawSheet.unexpectedNarrative || '' : '',
        }
      : null;
    const sharedDocument =
      rawSheet?.useSharedDocument && template.sharedDocument
        ? sanitizePublicAttachment(template.sharedDocument)
        : null;
    const assignedMatchedPairs = Array.isArray(slot.matchedPairs)
      ? slot.matchedPairs.filter((sid) => sid === slot.assignedSheetId)
      : [];
    const assignedHits =
      slot.assignedSheetId && slot.wordHits && typeof slot.wordHits === 'object'
        ? safeWordHitsInt(slot.wordHits[slot.assignedSheetId])
        : 0;
    const assignedPositions =
      slot.assignedSheetId && slot.wordPositions && Array.isArray(slot.wordPositions[slot.assignedSheetId])
        ? slot.wordPositions[slot.assignedSheetId]
        : [];
    return {
      ...base,
      ...buildOwnAnswers(slot, template),
      sheet,
      sharedDocument,
      affinityScore: round4(slot.affinityScore ?? 0),
      wordHitsCount: assignedHits,
      wordPositions: assignedPositions,
      isUnexpectedAssignment: isUnexpected,
      customFlavor: slot.customFlavor || {},
      matchedPairs: assignedMatchedPairs,
    };
  }

  if (slot.status === 'submitted') {
    return { ...base, ...buildOwnAnswers(slot, template) };
  }

  return base;
}

module.exports = {
  CODE_ALPHABET,
  SCORE_SCALE,
  MAX_SHEETS,
  round4,
  toMicro,
  stripUndefined,
  normalizeSlotCode,
  sanitizePrefix,
  generateSlotCode,
  hashSeed,
  mulberry32,
  shuffleWithSeed,
  compareWordPriority,
  wordOrderBitmask,
  validateAndNormalizeTemplate,
  calculateAffinity,
  solveHungarianMaxBigInt,
  resolveBatchAssignments,
  resolveInstantAssignment,
  resolveCharacterNameFromIntake,
  buildPublicSlotPayload,
};
