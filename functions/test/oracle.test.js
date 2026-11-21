// Testes unitários e de emulador do sistema modular Oráculo (4 casas decimais + desempate por palavras em ordem).
process.env.GCLOUD_PROJECT = process.env.GCLOUD_PROJECT || 'demo-limboos-fn';
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8085';

const { beforeEach, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fft = require('firebase-functions-test')({ projectId: process.env.GCLOUD_PROJECT });
const fns = require('../index.js');
const { getFirestore } = require('firebase-admin/firestore');
const engine = require('../oracleEngine.js');

const db = getFirestore();
const A = 'ownerA';
const B = 'ownerB';
const COGM = 'cogmX';
const PLAYER = 'playerX';

function call(fn, uid, data, token = {}) {
  return fft.wrap(fn)({ data, auth: uid ? { uid, token } : undefined, rawRequest: {} });
}

async function expectCode(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, code, `esperado ${code}, veio ${err.code}: ${err.message}`);
    return true;
  });
}

async function clearDb() {
  const res = await fetch(
    `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${process.env.GCLOUD_PROJECT}/databases/(default)/documents`,
    { method: 'DELETE' },
  );
  assert.ok(res.ok, 'falha ao limpar o emulador');
}

async function seedBase() {
  await db.doc(`users/${A}`).set({ uid: A, masterName: 'mestreA' });
  await db.doc(`users/${B}`).set({ uid: B, masterName: 'mestreB' });
  await db.doc(`users/${COGM}`).set({ uid: COGM, masterName: 'coMestre' });
  await db.doc(`users/${PLAYER}`).set({ uid: PLAYER, masterName: 'jogador' });
  await db.doc(`workspaces/${A}`).set({ ownerUid: A, name: 'Pasta A' });
  await db.doc(`workspaces/${B}`).set({ ownerUid: B, name: 'Pasta B' });
  await db.doc(`workspaces/${A}/campaigns/X`).set({ name: 'Campanha X' });
  await db.doc(`workspaces/${A}/campaigns/Y`).set({ name: 'Campanha Y' });
  await db.doc(`workspaces/${A}/members/${COGM}`).set({ campaignIds: ['X'] });
}

function makeSampleTemplate(sheetCount = 5) {
  const sheets = Array.from({ length: sheetCount }, (_, i) => ({
    id: `ficha_${i + 1}`,
    name: `Ficha ${i + 1}`,
    contentFormat: 'markdown',
    body: `# Ficha ${i + 1}\n\nConteúdo livre da ficha ${i + 1}.`,
    attachment: {
      url: `https://example.com/ficha_${i + 1}.pdf`,
      storagePath: `workspaces/ownerA/oracle/tpl/ficha_${i + 1}.pdf`,
      fileName: `ficha_${i + 1}.pdf`,
      mimeType: 'application/pdf',
      size: 1024,
      pageRange: `Pág. ${i + 1}`,
    },
    flavorFields: [{ id: 'alcunha', label: 'Alcunha', placeholder: 'Como é conhecido' }],
  }));

  const questions = [
    {
      id: 'q1',
      prompt: 'Pergunta 1',
      weight: 1.25,
      options: sheets.map((s, idx) => ({
        id: `q1_o${idx + 1}`,
        text: `Opção ${idx + 1}`,
        primary: s.id,
        secondary: sheets[(idx + 1) % sheets.length].id,
      })),
    },
    {
      id: 'q2',
      prompt: 'Pergunta 2',
      weight: 0.875,
      options: sheets.map((s, idx) => ({
        id: `q2_o${idx + 1}`,
        text: `Escolha ${idx + 1}`,
        primary: s.id,
        secondary: null,
      })),
    },
  ];

  const syncWords = [];
  sheets.forEach((s, i) => {
    syncWords.push({ id: `w_${i + 1}_a`, label: `Palavra ${i + 1}A`, sheetId: s.id });
    syncWords.push({ id: `w_${i + 1}_b`, label: `Palavra ${i + 1}B`, sheetId: s.id });
    syncWords.push({ id: `w_${i + 1}_c`, label: `Palavra ${i + 1}C`, sheetId: s.id });
  });

  return engine.validateAndNormalizeTemplate({
    id: 'tpl-generico',
    name: 'Oráculo Genérico',
    rpgSystem: 'Sistema Modular',
    codePrefix: 'ORC',
    scoringRules: {
      questionPrimaryPoints: 2,
      questionSecondaryPoints: 0.75,
      wordMatchPoints: 1,
      wordPairSyncBonus: 0.5,
      requiredWordCount: 4,
      specificityBonus: 0.15,
      coherenceBonus: 0.35,
      normalizeScores: true,
      unexpectedThreshold: 10,
    },
    intakeFields: [
      { id: 'nome_participante', label: 'Participante', type: 'text', required: true },
    ],
    sheets,
    questions,
    syncWords,
  });
}

describe('oracleEngine (unitários)', () => {
  test('pontuação com 4 casas decimais diferencia fichas sem erro de ponto flutuante', () => {
    const tpl = makeSampleTemplate(4);
    const res = engine.calculateAffinity(
      tpl,
      { q1: 'q1_o1', q2: 'q2_o1' },
      ['w_1_a', 'w_1_b', 'w_2_a', 'w_3_a'],
    );

    assert.equal(res.ranking[0], 'ficha_1');
    // Verifica precisão exata até 4 casas
    for (const val of Object.values(res.scores)) {
      assert.equal(val, engine.round4(val));
    }
    assert.deepEqual(res.wordPositions.ficha_1, [1, 2]);
    assert.deepEqual(res.wordPositions.ficha_2, [3]);
    assert.deepEqual(res.wordPositions.ficha_3, [4]);
  });

  test('desempate por quantidade e ordem das palavras (cenário A, B, C exato)', () => {
    // 3 fichas, 3 jogadores com EXATAMENTE a mesma nota na ficha_1:
    // - Jogador B: 3 palavras da ficha_1 nas posições [1, 2, 3]  -> 1º lugar (ganha ficha_1!)
    // - Jogador A: 1 palavra da ficha_1 na posição [1]          -> 2º lugar (vence C se competir com C)
    // - Jogador C: 1 palavra da ficha_1 na posição [4]          -> 3º lugar
    const tpl = makeSampleTemplate(3);

    const subB = {
      slotCode: 'JOG-B',
      scores: { ficha_1: 80.1234, ficha_2: 20.0, ficha_3: 20.0 },
      wordHits: { ficha_1: 3, ficha_2: 0, ficha_3: 0 },
      wordPositions: { ficha_1: [1, 2, 3], ficha_2: [], ficha_3: [] },
      selectedWordIds: ['w_1_a', 'w_1_b', 'w_1_c', 'w_2_a'],
    };
    const subA = {
      slotCode: 'JOG-A',
      scores: { ficha_1: 80.1234, ficha_2: 20.0, ficha_3: 20.0 },
      wordHits: { ficha_1: 1, ficha_2: 0, ficha_3: 0 },
      wordPositions: { ficha_1: [1], ficha_2: [], ficha_3: [] },
      selectedWordIds: ['w_1_a', 'w_2_a', 'w_3_a', 'w_2_b'],
    };
    const subC = {
      slotCode: 'JOG-C',
      scores: { ficha_1: 80.1234, ficha_2: 20.0, ficha_3: 20.0 },
      wordHits: { ficha_1: 1, ficha_2: 0, ficha_3: 0 },
      wordPositions: { ficha_1: [4], ficha_2: [], ficha_3: [] },
      selectedWordIds: ['w_2_a', 'w_3_a', 'w_2_b', 'w_1_a'],
    };

    // Disputa completa A, B, C -> B vence ficha_1 (3 palavras)
    const full = engine.resolveBatchAssignments([subA, subB, subC], tpl, () => 0.5);
    assert.equal(full.assignments['JOG-B'].sheetId, 'ficha_1');
    assert.equal(new Set(Object.values(full.assignments).map((a) => a.sheetId)).size, 3);
    assert.equal(full.tieBreakAudit?.resolution, 'word_order');

    // Disputa direta A vs C (mesma nota e 1 palavra cada, mas A acertou na 1ª e C só na 4ª) -> A vence!
    const avsc = engine.resolveBatchAssignments([subC, subA], tpl, () => 0.5);
    assert.equal(avsc.assignments['JOG-A'].sheetId, 'ficha_1');
    assert.equal(avsc.tieBreakAudit?.resolution, 'word_order');

    // Verificação direta da função de comparação B > A > C
    assert.ok(
      engine.compareWordPriority(3, [1, 2, 3], 1, [1]) > 0,
      'B (3 acertos) deve vencer A (1 acerto)',
    );
    assert.ok(
      engine.compareWordPriority(1, [1], 1, [4]) > 0,
      'A (posição 1) deve vencer C (posição 4)',
    );

    // Empate absoluto (respostas e ordem de palavras 100% idênticas) -> crypto_random
    const twin1 = {
      slotCode: 'TWIN-1',
      scores: { ficha_1: 75.5, ficha_2: 20.0, ficha_3: 20.0 },
      wordHits: { ficha_1: 2, ficha_2: 0, ficha_3: 0 },
      wordPositions: { ficha_1: [1, 2], ficha_2: [], ficha_3: [] },
      selectedWordIds: ['w_1_a', 'w_1_b'],
    };
    const twin2 = { ...twin1, slotCode: 'TWIN-2' };
    const twinRes = engine.resolveBatchAssignments([twin1, twin2], tpl);
    assert.equal(new Set(Object.values(twinRes.assignments).map((a) => a.sheetId)).size, 2);
    assert.equal(twinRes.tieBreakAudit?.resolution, 'crypto_random');
  });

  test('escala modular: 15 jogadores e 20 fichas resolvidos 1-para-1 pelo Húngaro BigInt', () => {
    const tpl = makeSampleTemplate(20);
    const submissions = Array.from({ length: 15 }, (_, i) => {
      const target = `ficha_${i + 1}`;
      const aff = engine.calculateAffinity(
        tpl,
        { q1: `q1_o${i + 1}`, q2: `q2_o${i + 1}` },
        [`w_${i + 1}_a`, `w_${i + 1}_b`, `w_${i + 1}_c`, `w_${((i + 1) % 20) + 1}_a`],
      );
      return { slotCode: `S-${i + 1}`, target, ...aff };
    });

    const t0 = Date.now();
    const res = engine.resolveBatchAssignments(submissions, tpl);
    const elapsedMs = Date.now() - t0;

    assert.ok(elapsedMs < 1000, `Húngaro 15x20 demorou ${elapsedMs}ms`);
    const assignedIds = Object.values(res.assignments).map((a) => a.sheetId);
    assert.equal(new Set(assignedIds).size, 15, 'todas as 15 fichas devem ser únicas');
    submissions.forEach((s) => {
      assert.equal(res.assignments[s.slotCode].sheetId, s.target);
    });
  });

  test('modelo modular só com palavras (0 perguntas) e só com perguntas (0 palavras) funcionam', () => {
    const wordsOnly = engine.validateAndNormalizeTemplate({
      name: 'Só Palavras',
      scoringRules: { requiredWordCount: 2, normalizeScores: false },
      sheets: [
        { id: 's1', name: 'Guerreiro', body: 'Texto simples', contentFormat: 'plain' },
        { id: 's2', name: 'Mago', body: '# Mago', contentFormat: 'markdown' },
      ],
      questions: [],
      syncWords: [
        { id: 'w1', label: 'Aço', sheetId: 's1', weight: 1.3333 },
        { id: 'w2', label: 'Escudo', sheetId: 's1', weight: 0.6667 },
        { id: 'w3', label: 'Arcano', sheetId: 's2', weight: 1.5 },
      ],
    });
    const affW = engine.calculateAffinity(wordsOnly, {}, ['w1', 'w2']);
    assert.equal(affW.ranking[0], 's1');
    assert.ok(affW.scores.s1 > affW.scores.s2);

    const quizOnly = engine.validateAndNormalizeTemplate({
      name: 'Só Perguntas com pesos decimais customizados',
      scoringRules: { requiredWordCount: 0, normalizeScores: false },
      sheets: [
        { id: 's1', name: 'Explorador', body: 'MD' },
        { id: 's2', name: 'Diplomata', body: 'MD' },
      ],
      questions: [
        {
          id: 'q1',
          prompt: 'Como prefere negociar?',
          weight: 1.5,
          options: [
            { id: 'o1', text: 'Mapa na mesa', weights: { s1: 2.125, s2: 0.375 } },
            { id: 'o2', text: 'Acordo político', weights: { s1: -0.25, s2: 2.3333 } },
          ],
        },
      ],
      syncWords: [],
    });
    const affQ = engine.calculateAffinity(quizOnly, { q1: 'o2' }, []);
    assert.equal(affQ.ranking[0], 's2');
    assert.ok(affQ.scores.s2 > 3);
  });

  test('cegueira total enquanto pending: não vaza PDF, corpo, gabarito nem pesos', () => {
    const tpl = makeSampleTemplate(3);
    const session = {
      title: 'Sessão Cega',
      mode: 'batch',
      resolved: false,
      templateSnapshot: tpl,
      slots: {
        'ORC-1111': { slotCode: 'ORC-1111', status: 'pending', locked: false },
        'ORC-2222': { slotCode: 'ORC-2222', status: 'pending', locked: false },
      },
    };
    const p1 = engine.buildPublicSlotPayload(session, 'ORC-1111');
    assert.equal(p1.sheet, undefined);
    assert.equal(p1.sharedDocument, undefined);
    assert.equal('primary' in p1.questions[0].options[0], false);
    assert.equal('weights' in p1.questions[0].options[0], false);
    assert.equal('sheetId' in p1.syncWords[0], false);

    // Estável ao recarregar o mesmo código
    const p1Again = engine.buildPublicSlotPayload(session, 'ORC-1111');
    assert.deepEqual(p1.syncWords, p1Again.syncWords);
  });
});

describe('oracle Cloud Functions (emulador)', () => {
  beforeEach(async () => {
    await clearDb();
    await seedBase();
  });

  test('fluxo batch completo, desempate por ordem de palavras e personalização sem codename fixo', async () => {
    const tpl = makeSampleTemplate(3);
    const created = await call(fns.oracleCreateSession, A, {
      wsId: A,
      campaignId: 'X',
      templateData: tpl,
      title: 'Mesa Piloto',
      mode: 'batch',
      slotCount: 3,
      autoResolve: false,
    });
    assert.equal(created.slotCodes.length, 3);
    const [codeA, codeB, codeC] = created.slotCodes;

    // Co-mestre de X cria sessão em X, mas é bloqueado em Y
    await expectCode(
      call(fns.oracleCreateSession, COGM, {
        wsId: A,
        campaignId: 'Y',
        templateData: tpl,
        title: 'Bloqueada',
        mode: 'batch',
        slotCount: 2,
      }),
      'permission-denied',
    );

    // Todos submetem em batch (sem autoResolve -> ficam em 'submitted')
    const resA = await call(fns.oracleSubmitSlot, null, {
      slotCode: codeA,
      intakeData: { nome_participante: 'Alice' },
      answers: { q1: 'q1_o1', q2: 'q2_o1' },
      selectedWordIds: ['w_1_a', 'w_2_a', 'w_3_a', 'w_2_b'],
    });
    assert.equal(resA.status, 'submitted');
    assert.equal(resA.sheet, undefined);

    // Reenvio bloqueado (idempotência)
    await expectCode(
      call(fns.oracleSubmitSlot, null, {
        slotCode: codeA,
        intakeData: { nome_participante: 'Alice' },
        answers: { q1: 'q1_o2', q2: 'q2_o2' },
        selectedWordIds: ['w_2_a', 'w_2_b', 'w_2_c', 'w_1_a'],
      }),
      'already-exists',
    );

    await call(fns.oracleSubmitSlot, null, {
      slotCode: codeB,
      intakeData: { nome_participante: 'Bruno' },
      answers: { q1: 'q1_o1', q2: 'q2_o1' },
      selectedWordIds: ['w_1_a', 'w_1_b', 'w_1_c', 'w_2_a'],
    });

    await call(fns.oracleSubmitSlot, null, {
      slotCode: codeC,
      intakeData: { nome_participante: 'Clara' },
      answers: { q1: 'q1_o3', q2: 'q2_o3' },
      selectedWordIds: ['w_3_a', 'w_3_b', 'w_3_c', 'w_2_a'],
    });

    // Mestre dispara designação
    const resolved = await call(fns.oracleResolveSession, A, {
      wsId: A,
      sessionId: created.sessionId,
    });
    assert.equal(resolved.success, true);

    const viewB = await call(fns.oracleGetSlot, null, { slotCode: codeB });
    const viewA = await call(fns.oracleGetSlot, null, { slotCode: codeA });
    const viewC = await call(fns.oracleGetSlot, null, { slotCode: codeC });

    // Bruno (3 palavras da ficha_1) ganha ficha_1, Clara ganha ficha_3, Alice fica com ficha_2
    assert.equal(viewB.status, 'revealed');
    assert.equal(viewB.sheet.id, 'ficha_1');
    assert.equal(viewB.sheet.attachment.fileName, 'ficha_1.pdf');
    assert.equal(viewC.sheet.id, 'ficha_3');
    assert.equal(viewA.sheet.id, 'ficha_2');

    // customFlavor aceita 'alcunha' (definido em flavorFields) e ignora 'codename' (não hardcoded!)
    const savedFlavor = await call(fns.oracleSaveFlavor, null, {
      slotCode: codeB,
      customFlavor: { alcunha: 'Sombra', codename: 'Ignorado' },
    });
    assert.equal(savedFlavor.customFlavor.alcunha, 'Sombra');
    assert.equal(savedFlavor.customFlavor.codename, undefined);
  });

  test('concorrência modo instant: Promise.all de 5 envios simultâneos atribui 5 fichas únicas', async () => {
    const tpl = makeSampleTemplate(5);
    const created = await call(fns.oracleCreateSession, A, {
      wsId: A,
      campaignId: null,
      templateData: tpl,
      title: 'Instantâneo',
      mode: 'instant',
      slotCount: 5,
    });

    const results = await Promise.all(
      created.slotCodes.map((code, i) =>
        call(fns.oracleSubmitSlot, null, {
          slotCode: code,
          intakeData: { nome_participante: `P${i + 1}` },
          answers: { q1: 'q1_o1', q2: 'q2_o1' },
          selectedWordIds: ['w_1_a', 'w_1_b', 'w_2_a', 'w_3_a'],
        }),
      ),
    );

    const assigned = results.map((r) => r.sheet.id);
    assert.equal(new Set(assigned).size, 5, 'todas as 5 atribuições concorrentes devem ser únicas');

    // Reset + addSlot (bloqueado porque já atingiu 5/5) + deleteSession
    await call(fns.oracleResetSlot, A, {
      wsId: A,
      sessionId: created.sessionId,
      slotCode: created.slotCodes[0],
    });
    await expectCode(
      call(fns.oracleAddSlot, A, { wsId: A, sessionId: created.sessionId }),
      'failed-precondition',
    );
    await call(fns.oracleDeleteSession, A, { wsId: A, sessionId: created.sessionId });
    const afterDel = await call(fns.oracleGetSlot, null, { slotCode: created.slotCodes[0] });
    assert.equal(afterDel.found, false);
  });
});
