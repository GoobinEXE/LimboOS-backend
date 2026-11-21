const crypto = require('node:crypto');

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const SCORE_SCALE = 10000;
const MAX_SHEETS = 64;
const MAX_QUESTIONS = 100;
const MAX_OPTIONS_PER_QUESTION = 30;
const MAX_WORDS = 200;
const MAX_INTAKE_FIELDS = 20;

function round4(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * SCORE_SCALE) / SCORE_SCALE;
}

function toMicro(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * SCORE_SCALE);
}

function clampDecimal(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return round4(fallback);
  return round4(Math.min(Math.max(n, min), max));
}

function stripUndefined(value) {
  if (value === undefined) return null;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(stripUndefined);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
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
  if (!s || s.includes('/') || s.length > 64) return fallback;
  return s;
}

function normalizeSlotCode(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
}

function sanitizePrefix(prefix) {
  const cleaned = String(prefix || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 8);
  return cleaned.length >= 2 ? cleaned : 'ORC';
}

function generateSlotCode(prefix, randomBytesFn = crypto.randomBytes) {
  const safePrefix = sanitizePrefix(prefix);
  const bytes = randomBytesFn(6);
  let suffix = '';
  for (let i = 0; i < 4; i++) {
    const b = bytes[i % bytes.length];
    suffix += CODE_ALPHABET[b % CODE_ALPHABET.length];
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
  const url = cleanStr(raw.url, '', 2048);
  const storagePath = cleanStr(raw.storagePath, '', 512);
  const fileName = cleanStr(raw.fileName, '', 200);
  if (!url || !fileName) return null;
  if (!/^https?:\/\//i.test(url)) return null;
  return {
    url,
    storagePath,
    fileName,
    mimeType: cleanStr(raw.mimeType, 'application/pdf', 120),
    size: Number.isFinite(Number(raw.size)) ? Math.max(0, Math.floor(Number(raw.size))) : 0,
    pageRange: cleanStr(raw.pageRange, '', 80),
  };
}

function validateAndNormalizeTemplate(raw) {
  if (!raw || typeof raw !== 'object') {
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

    const attributes = (Array.isArray(s?.attributes) ? s.attributes : []).slice(0, 32).map((attr, i) => ({
      id: cleanSlug(attr?.id, `attr_${i + 1}`),
      label: cleanStr(attr?.label, `Atributo ${i + 1}`, 80),
      value: cleanStr(String(attr?.value ?? ''), '0', 80),
      note: cleanStr(attr?.note, '', 200),
    }));

    const derivedStats = (Array.isArray(s?.derivedStats) ? s.derivedStats : []).slice(0, 24).map((st, i) => ({
      id: cleanSlug(st?.id, `stat_${i + 1}`),
      label: cleanStr(st?.label, `Status ${i + 1}`, 80),
      value: cleanStr(String(st?.value ?? ''), '0', 100),
    }));

    const traits = (Array.isArray(s?.traits) ? s.traits : []).slice(0, 32).map((tr) => ({
      name: cleanStr(tr?.name, 'Traço', 140),
      description: cleanStr(tr?.description, '', 1200),
    }));

    const abilities = (Array.isArray(s?.abilities) ? s.abilities : []).slice(0, 60).map((ab, i) => ({
      id: cleanSlug(ab?.id, `${id}_ab_${i + 1}`),
      name: cleanStr(ab?.name, `Habilidade ${i + 1}`, 140),
      category: cleanStr(ab?.category, 'Geral', 80),
      cost: cleanStr(ab?.cost, '', 80),
      description: cleanStr(ab?.description, '', 1600),
    }));

    const flavorFields = (Array.isArray(s?.flavorFields) ? s.flavorFields : []).slice(0, 16).map((ff, i) => ({
      id: cleanSlug(ff?.id, `campo_${i + 1}`),
      label: cleanStr(ff?.label, `Detalhe ${i + 1}`, 100),
      placeholder: cleanStr(ff?.placeholder, '', 160),
      hint: cleanStr(ff?.hint, '', 240),
    }));

    const contentFormat = s?.contentFormat === 'plain' ? 'plain' : 'markdown';

    return {
      id,
      name,
      origin: cleanStr(s?.origin, '', 120),
      subtitle: cleanStr(s?.subtitle, '', 160),
      summary: cleanStr(s?.summary, '', 2400),
      revealNarrative: cleanStr(s?.revealNarrative, '', 5000),
      unexpectedNarrative: cleanStr(s?.unexpectedNarrative, '', 5000),
      themeColor: cleanStr(s?.themeColor, '#FF8C00', 32) || '#FF8C00',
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
    const weight = clampDecimal(q?.weight ?? 1, 0.0001, 100, 1);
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
        for (const [k, v] of Object.entries(opt.weights)) {
          if (!sheetIds.has(k)) continue;
          const n = round4(v);
          if (n !== 0) {
            cleanedWeights[k] = clampDecimal(n, -100, 100, 0);
          }
        }
        if (Object.keys(cleanedWeights).length > 0) {
          weights = cleanedWeights;
        }
      }

      const rawPrimary = cleanSlug(opt?.primary, '');
      const primary = rawPrimary && sheetIds.has(rawPrimary) ? rawPrimary : null;
      if (rawPrimary && !primary) {
        throw new Error(`Alternativa ${optId} aponta para ficha inexistente: ${rawPrimary}`);
      }
      const rawSec = cleanSlug(opt?.secondary, '');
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
      w?.weight !== undefined && w?.weight !== null && w?.weight !== ''
        ? clampDecimal(w.weight, -100, 100, 1)
        : null;
    return { id, label, sheetId, weight };
  });

  const sr = raw.scoringRules && typeof raw.scoringRules === 'object' ? raw.scoringRules : {};
  const questionPrimaryPoints = clampDecimal(sr.questionPrimaryPoints ?? 2, 0, 100, 2);
  const questionSecondaryPoints = clampDecimal(sr.questionSecondaryPoints ?? 0.75, 0, 100, 0.75);
  const wordMatchPoints = clampDecimal(sr.wordMatchPoints ?? 1, 0, 100, 1);
  const wordPairSyncBonus = clampDecimal(sr.wordPairSyncBonus ?? 0.5, 0, 100, 0.5);
  const specificityBonus = clampDecimal(sr.specificityBonus ?? 0.15, 0, 10, 0.15);
  const coherenceBonus = clampDecimal(sr.coherenceBonus ?? 0.35, 0, 20, 0.35);
  const normalizeScores = sr.normalizeScores !== false;
  const defaultWords = Math.min(5, syncWords.length);
  const rawReqWords =
    sr.requiredWordCount !== undefined && sr.requiredWordCount !== null
      ? Math.floor(Number(sr.requiredWordCount))
      : defaultWords;
  if (Number.isNaN(rawReqWords) || rawReqWords < 0 || rawReqWords > syncWords.length) {
    throw new Error('requiredWordCount inválido para a quantidade de palavras do modelo.');
  }
  if (questions.length === 0 && rawReqWords === 0) {
    throw new Error('O modelo precisa ter ao menos 1 pergunta ou exigir ao menos 1 palavra-chave.');
  }
  const unexpectedThreshold = clampDecimal(sr.unexpectedThreshold ?? 0, 0, 100, 0);

  const codePrefix = sanitizePrefix(raw.codePrefix || 'ORC');
  const rawCopy = raw.copy && typeof raw.copy === 'object' ? raw.copy : {};

  return stripUndefined({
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
  if (option.secondary && sheetIdsSet.has(option.secondary) && rules.questionSecondaryPoints !== 0) {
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
  const rules = {
    questionPrimaryPoints: round4(sr.questionPrimaryPoints ?? 2),
    questionSecondaryPoints: round4(sr.questionSecondaryPoints ?? 0.75),
    wordMatchPoints: round4(sr.wordMatchPoints ?? 1),
    wordPairSyncBonus: round4(sr.wordPairSyncBonus ?? 0.5),
    requiredWordCount: Math.floor(Number(sr.requiredWordCount ?? Math.min(5, syncWords.length))),
    specificityBonus: round4(sr.specificityBonus ?? 0.15),
    coherenceBonus: round4(sr.coherenceBonus ?? 0.35),
    normalizeScores: sr.normalizeScores !== false,
    unexpectedThreshold: round4(sr.unexpectedThreshold ?? 0),
  };

  for (const q of questions) {
    if (!answers || typeof answers[q.id] !== 'string' || !answers[q.id]) {
      throw new Error(`Pergunta obrigatória não respondida: ${q.id}`);
    }
  }

  // Preserva a ordem EXATA de clique do jogador ao remover duplicatas.
  const orderedUniqueWords = [];
  const seenWords = new Set();
  for (const wid of Array.isArray(selectedWordIds) ? selectedWordIds : []) {
    if (typeof wid === 'string' && !seenWords.has(wid)) {
      seenWords.add(wid);
      orderedUniqueWords.push(wid);
    }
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

  for (const q of questions) {
    const qWeight = round4(q.weight ?? 1);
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

    // Máximo possível nesta pergunta para cada ficha
    const bestInQuestion = Object.fromEntries(sheetIds.map((id) => [id, 0]));
    for (const opt of q.options || []) {
      const contrib = getOptionContribution(opt, rules, sheetIdsSet);
      for (const [sid, basePts] of Object.entries(contrib)) {
        let delta = basePts * qWeight;
        if (basePts > 0 && rules.specificityBonus > 0) {
          delta += (rules.specificityBonus / Math.max(1, sheetOptionFreq[sid])) * qWeight;
        }
        if (delta > bestInQuestion[sid]) bestInQuestion[sid] = delta;
      }
    }
    for (const sid of sheetIds) {
      maxQRaw[sid] += bestInQuestion[sid];
    }
  }

  const wRaw = Object.fromEntries(sheetIds.map((id) => [id, 0]));
  const maxWRaw = Object.fromEntries(sheetIds.map((id) => [id, 0]));
  const wordHits = Object.fromEntries(sheetIds.map((id) => [id, 0]));
  const wordPositions = Object.fromEntries(sheetIds.map((id) => [id, []]));

  orderedUniqueWords.forEach((wordId, idx) => {
    const word = wordMap.get(wordId);
    if (!word) {
      throw new Error(`Palavra inválida: ${wordId}`);
    }
    const sid = word.sheetId;
    const basePts = word.weight !== null && word.weight !== undefined ? round4(word.weight) : rules.wordMatchPoints;
    const totalForSheet = Math.max(1, wordsBySheet[sid].length);
    let delta = basePts;
    if (basePts > 0 && rules.specificityBonus > 0) {
      delta += rules.specificityBonus / totalForSheet;
    }
    wRaw[sid] += delta;
    wordHits[sid] += 1;
    wordPositions[sid].push(idx + 1); // 1-based click order
  });

  const matchedPairs = [];
  for (const sid of sheetIds) {
    const totalForSheet = Math.max(1, wordsBySheet[sid].length);
    if (wordHits[sid] >= 2 && rules.wordPairSyncBonus > 0) {
      wRaw[sid] += rules.wordPairSyncBonus * (wordHits[sid] / totalForSheet);
      matchedPairs.push(sid);
    }

    // Máximo possível de palavras para esta ficha
    if (rules.requiredWordCount > 0 && wordsBySheet[sid].length > 0) {
      const possibleWordScores = wordsBySheet[sid]
        .map((w) => {
          const basePts = w.weight !== null && w.weight !== undefined ? round4(w.weight) : rules.wordMatchPoints;
          return basePts + (basePts > 0 && rules.specificityBonus > 0 ? rules.specificityBonus / totalForSheet : 0);
        })
        .filter((v) => v > 0)
        .sort((a, b) => b - a);
      const take = Math.min(rules.requiredWordCount, possibleWordScores.length);
      let sumMax = 0;
      for (let i = 0; i < take; i++) sumMax += possibleWordScores[i];
      if (take >= 2 && rules.wordPairSyncBonus > 0) {
        sumMax += rules.wordPairSyncBonus * (take / totalForSheet);
      }
      maxWRaw[sid] = sumMax;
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

    if (rules.normalizeScores && maxPossible > 0) {
      scores[sid] = round4((rawTotal / maxPossible) * 100);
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
  const n = weights.length;
  const k = weights[0].length;
  let maxW = weights[0][0];
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < k; j++) {
      if (weights[i][j] > maxW) maxW = weights[i][j];
    }
  }

  // Matriz de custo 1-indexada (cost >= 0n)
  const cost = Array.from({ length: n + 1 }, (_, i) => {
    const row = new Array(k + 1).fill(0n);
    if (i > 0) {
      for (let j = 1; j <= k; j++) {
        row[j] = maxW - weights[i - 1][j - 1];
      }
    }
    return row;
  });

  const INF = (maxW + 1n) * BigInt(n + 2) + 1000000n;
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

  const unexpectedThreshold = round4(template.scoringRules?.unexpectedThreshold ?? 0);

  // Embaralhamento criptográfico das linhas/colunas antes do Húngaro garante
  // justiça absoluta caso haja empate idêntico até a ordem das palavras.
  const rowOrder = shuffleArrayCrypto(Array.from({ length: n }, (_, i) => i), rng);
  const colOrder = shuffleArrayCrypto(Array.from({ length: k }, (_, j) => j), rng);

  let maxSelectedWords = 1;
  let globalMinScoreMicro = 0;
  for (const sub of submissions) {
    const selLen = Array.isArray(sub.selectedWordIds) ? sub.selectedWordIds.length : 0;
    if (selLen > maxSelectedWords) maxSelectedWords = selLen;
    for (const sid of sheetIds) {
      const m = toMicro(sub.scores?.[sid] ?? 0);
      if (m < globalMinScoreMicro) globalMinScoreMicro = m;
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
        const hits = BigInt(sub.wordHits?.[sid] ?? 0);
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
  for (let r = 0; r < n; r++) {
    finalMap[rowOrder[r]] = colOrder[chosenColInShuffled[r]];
  }

  // Checa se houve empate real (por ordem de palavras ou empate absoluto criptográfico)
  const revRows = [...rowOrder].reverse();
  const revCols = [...colOrder].reverse();
  const revMats = buildWeightMatrices(revRows, revCols);
  const revCompositeCols = solveHungarianMaxBigInt(revMats.composite);
  const revFinalMap = new Array(n).fill(-1);
  for (let r = 0; r < n; r++) {
    revFinalMap[revRows[r]] = revCols[revCompositeCols[r]];
  }
  const hadAbsoluteCryptoTie = finalMap.some((sidIdx, idx) => sidIdx !== revFinalMap[idx]);

  // Checa se o desempate por palavras em ordem resolveu alguma disputa de pontuação empatada
  let hadWordOrderTieBreak = false;
  for (let i = 0; i < n; i++) {
    const assignedSid = sheetIds[finalMap[i]];
    const winnerMicro = toMicro(submissions[i].scores?.[assignedSid] ?? 0);
    const winnerHits = Number(submissions[i].wordHits?.[assignedSid] ?? 0);
    const winnerPos = submissions[i].wordPositions?.[assignedSid] || [];
    const beatTiedCompetitorByWords = submissions.some((other, j) => {
      if (j === i) return false;
      if (toMicro(other.scores?.[assignedSid] ?? 0) !== winnerMicro) return false;
      const otherHits = Number(other.wordHits?.[assignedSid] ?? 0);
      const otherPos = other.wordPositions?.[assignedSid] || [];
      return compareWordPriority(winnerHits, winnerPos, otherHits, otherPos) > 0;
    });
    if (beatTiedCompetitorByWords) {
      hadWordOrderTieBreak = true;
      break;
    }
  }
  if (!hadWordOrderTieBreak && !hadAbsoluteCryptoTie) {
    const scoreOnlyAlt = solveHungarianMaxBigInt(revMats.scoreOnly);
    const scoreAltMap = new Array(n).fill(-1);
    for (let r = 0; r < n; r++) {
      scoreAltMap[revRows[r]] = revCols[scoreOnlyAlt[r]];
    }
    if (finalMap.some((sidIdx, idx) => sidIdx !== scoreAltMap[idx])) {
      hadWordOrderTieBreak = true;
    }
  }

  const assignments = {};
  let totalScoreMicro = 0;
  let minScoreMicro = Infinity;
  let firstChoicesHit = 0;
  let totalWordHits = 0;
  const contenders = [];

  for (let i = 0; i < n; i++) {
    const sub = submissions[i];
    const assignedSid = sheetIds[finalMap[i]];
    const score = round4(sub.scores?.[assignedSid] ?? 0);
    const scoreMicro = toMicro(score);
    const bestSubMicro = Math.max(...sheetIds.map((id) => toMicro(sub.scores?.[id] ?? 0)));
    const hits = Number(sub.wordHits?.[assignedSid] ?? 0);

    totalScoreMicro += scoreMicro;
    if (scoreMicro < minScoreMicro) minScoreMicro = scoreMicro;
    if (scoreMicro === bestSubMicro) firstChoicesHit += 1;
    totalWordHits += hits;

    assignments[sub.slotCode] = {
      sheetId: assignedSid,
      affinityScore: score,
      isUnexpectedAssignment: unexpectedThreshold > 0 && score <= unexpectedThreshold,
    };

    if (hadAbsoluteCryptoTie || hadWordOrderTieBreak) {
      contenders.push({
        slotCode: sub.slotCode,
        sheetId: assignedSid,
        score,
        wordHits: hits,
        wordPositions: Array.isArray(sub.wordPositions?.[assignedSid]) ? sub.wordPositions[assignedSid] : [],
        won: true,
      });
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
        Number(wordHits[b] ?? 0),
        wordPositions[b],
        Number(wordHits[a] ?? 0),
        wordPositions[a],
      ),
    );
    const best = sortedByWords[0];
    const stillTied = sortedByWords.filter(
      (sid) =>
        compareWordPriority(
          Number(wordHits[sid] ?? 0),
          wordPositions[sid],
          Number(wordHits[best] ?? 0),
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
          wordHits: Number(wordHits[sid] ?? 0),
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

function buildPublicSlotPayload(session, slotCode) {
  const slot = session?.slots?.[slotCode];
  if (!session || !slot) {
    return { found: false };
  }

  const template = session.templateSnapshot || {};
  const allSlots = Object.values(session.slots || {});
  const submittedCount = allSlots.filter(
    (s) => s && (s.status === 'submitted' || s.status === 'revealed'),
  ).length;
  const totalSlots = allSlots.length;

  const base = {
    found: true,
    slotCode: slot.slotCode,
    slotLabel: slot.label || null,
    sessionTitle: session.title || template.name || 'Oráculo',
    rpgSystem: template.rpgSystem || '',
    mode: session.mode,
    status: slot.status,
    locked: Boolean(slot.locked),
    resolved: Boolean(session.resolved),
    submittedCount,
    totalSlots,
    requiredWordCount: Number(template.scoringRules?.requiredWordCount ?? 0),
    copy: template.copy || {},
    intakeFields: template.intakeFields || [],
    intakeData: slot.intakeData || null,
    submittedAt: slot.submittedAt || null,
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
    const sheet = (template.sheets || []).find((s) => s.id === slot.assignedSheetId) || null;
    const sharedDocument =
      sheet?.useSharedDocument && template.sharedDocument ? template.sharedDocument : null;
    return {
      ...base,
      sheet,
      sharedDocument,
      affinityScore: round4(slot.affinityScore ?? 0),
      isUnexpectedAssignment: Boolean(slot.isUnexpectedAssignment),
      customFlavor: slot.customFlavor || {},
      matchedPairs: Array.isArray(slot.matchedPairs) ? slot.matchedPairs : [],
    };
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
  buildPublicSlotPayload,
};
