// Testes unitários e de emulador do sistema modular Oráculo (4 casas decimais + desempate por palavras em ordem).
process.env.GCLOUD_PROJECT = process.env.GCLOUD_PROJECT || 'demo-limboos-fn';
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8085';

const { beforeEach, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fft = require('firebase-functions-test')({ projectId: process.env.GCLOUD_PROJECT });
const fns = require('../index.js');
const { getFirestore } = require('firebase-admin/firestore');
const engine = require('../oracleEngine.js');
const push = require('../push.js');

let sentPushes = [];
push.setMessagingForTests(() => ({
  sendEach: async (messages) => {
    sentPushes.push(...messages);
    const responses = messages.map(() => ({ success: true }));
    return { responses, successCount: responses.length, failureCount: 0 };
  },
}));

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

  test('hardening Etapa 1: round4(-0), clamp [-100,100], Húngaro com pesos negativos e detecção exata de desempate', () => {
    assert.equal(Object.is(engine.round4(-0.00001), -0), false);
    assert.equal(Object.is(engine.toMicro(-0.00001), -0), false);

    // Húngaro direto com BigInt negativos e dimensões inválidas
    assert.deepEqual(
      engine.solveHungarianMaxBigInt([
        [-10000000n, -5000000n],
        [-8000000n, -9000000n],
      ]),
      [1, 0],
    );
    assert.throws(() =>
      engine.solveHungarianMaxBigInt([
        [1n, 2n],
        [3n, 4n],
        [5n, 6n],
      ]),
    );

    // Palavras com peso negativo são penalidades (não contam como wordHits nem ativam wordPairSyncBonus)
    const negWordTpl = engine.validateAndNormalizeTemplate({
      name: 'Penalidades',
      scoringRules: {
        wordMatchPoints: 1,
        wordPairSyncBonus: 5,
        requiredWordCount: 2,
        normalizeScores: true,
      },
      sheets: [
        { id: 'A', name: 'Ficha A' },
        { id: 'B', name: 'Ficha B' },
      ],
      questions: [],
      syncWords: [
        { id: 'wA1', label: 'A1', sheetId: 'A', weight: 0.1 },
        { id: 'wA2', label: 'A2', sheetId: 'A', weight: -0.01 },
        { id: 'wB1', label: 'B1', sheetId: 'B', weight: -1 },
        { id: 'wB2', label: 'B2', sheetId: 'B', weight: -1 },
      ],
    });
    const negAff = engine.calculateAffinity(negWordTpl, {}, ['wA1', 'wA2']);
    assert.ok(negAff.scores.A <= 100 && negAff.scores.A >= -100);
    assert.equal(negAff.wordHits.A, 1);

    // Empate absoluto 2x2 constante deve acusar crypto_random em 100% das rodadas
    const constRes = engine.resolveBatchAssignments(
      [
        { slotCode: 'S1', scores: { A: 50, B: 50 }, wordHits: {}, wordPositions: {}, selectedWordIds: [] },
        { slotCode: 'S2', scores: { A: 50, B: 50 }, wordHits: {}, wordPositions: {}, selectedWordIds: [] },
      ],
      negWordTpl,
    );
    assert.equal(constRes.tieBreakAudit?.resolution, 'crypto_random');
    assert.ok(constRes.tieBreakAudit?.contenders?.some((c) => c.won === false));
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

    // Chamadas sem login (uid = null) são bloqueadas com unauthenticated
    await expectCode(call(fns.oracleGetSlot, null, { slotCode: codeA }), 'unauthenticated');
    await expectCode(
      call(fns.oracleSubmitSlot, null, {
        slotCode: codeA,
        intakeData: { nome_participante: 'Alice' },
        answers: { q1: 'q1_o1', q2: 'q2_o1' },
        selectedWordIds: ['w_1_a', 'w_2_a', 'w_3_a', 'w_2_b'],
      }),
      'unauthenticated',
    );

    // Todos submetem em batch autenticados (sem autoResolve -> ficam em 'submitted')
    const resA = await call(fns.oracleSubmitSlot, 'player_alice', {
      slotCode: codeA,
      intakeData: { nome_participante: 'Alice' },
      answers: { q1: 'q1_o1', q2: 'q2_o1' },
      selectedWordIds: ['w_1_a', 'w_2_a', 'w_3_a', 'w_2_b'],
    });
    assert.equal(resA.status, 'submitted');
    assert.equal(resA.sheet, undefined);
    assert.equal(resA.createdCharacterName, 'Alice');
    assert.ok(resA.createdCharacterId);

    // Reenvio bloqueado (idempotência)
    await expectCode(
      call(fns.oracleSubmitSlot, 'player_alice', {
        slotCode: codeA,
        intakeData: { nome_participante: 'Alice' },
        answers: { q1: 'q1_o2', q2: 'q2_o2' },
        selectedWordIds: ['w_2_a', 'w_2_b', 'w_2_c', 'w_1_a'],
      }),
      'already-exists',
    );

    await call(fns.oracleSubmitSlot, 'player_bruno', {
      slotCode: codeB,
      intakeData: { nome_participante: 'Bruno' },
      answers: { q1: 'q1_o1', q2: 'q2_o1' },
      selectedWordIds: ['w_1_a', 'w_1_b', 'w_1_c', 'w_2_a'],
    });

    await call(fns.oracleSubmitSlot, 'player_clara', {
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

    const viewB = await call(fns.oracleGetSlot, 'player_bruno', { slotCode: codeB });
    const viewA = await call(fns.oracleGetSlot, 'player_alice', { slotCode: codeA });
    const viewC = await call(fns.oracleGetSlot, 'player_clara', { slotCode: codeC });

    // Bruno (3 palavras da ficha_1) ganha ficha_1, Clara ganha ficha_3, Alice fica com ficha_2
    assert.equal(viewB.status, 'revealed');
    assert.equal(viewB.sheet.id, 'ficha_1');
    assert.equal(viewB.sheet.attachment.fileName, 'ficha_1.pdf');
    assert.equal(viewC.sheet.id, 'ficha_3');
    assert.equal(viewA.sheet.id, 'ficha_2');

    // customFlavor aceita 'alcunha' (definido em flavorFields) e ignora 'codename' (não hardcoded!)
    const savedFlavor = await call(fns.oracleSaveFlavor, 'player_bruno', {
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
      campaignId: 'X',
      templateData: tpl,
      title: 'Instantâneo',
      mode: 'instant',
      slotCount: 5,
    });

    const results = await Promise.all(
      created.slotCodes.map((code, i) =>
        call(fns.oracleSubmitSlot, `player_${i + 1}`, {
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
    const afterDel = await call(fns.oracleGetSlot, 'player_1', { slotCode: created.slotCodes[0] });
    assert.equal(afterDel.found, false);
  });

  test('desqualificar e readmitir vaga sem perder respostas', async () => {
    const tpl = makeSampleTemplate(3);
    const created = await call(fns.oracleCreateSession, A, {
      wsId: A,
      campaignId: 'X',
      templateData: tpl,
      title: 'Mesa com corte',
      mode: 'batch',
      slotCount: 3,
      autoResolve: true,
    });
    const { sessionId } = created;
    const [codeA, codeB, codeC] = created.slotCodes;
    const sessionRef = db.doc(`workspaces/${A}/oracleSessions/${sessionId}`);

    const resA = await call(fns.oracleSubmitSlot, 'player_alice', {
      slotCode: codeA,
      intakeData: { nome_participante: 'Alice' },
      answers: { q1: 'q1_o1', q2: 'q2_o2' },
      selectedWordIds: ['w_1_a', 'w_2_a', 'w_3_a', 'w_2_b'],
    });
    await call(fns.oracleSubmitSlot, 'player_bruno', {
      slotCode: codeB,
      intakeData: { nome_participante: 'Bruno' },
      answers: { q1: 'q1_o1', q2: 'q2_o1' },
      selectedWordIds: ['w_1_a', 'w_1_b', 'w_1_c', 'w_2_a'],
    });

    // Jogador e co-mestre de outra campanha não desqualificam
    await expectCode(
      call(fns.oracleDisqualifySlot, PLAYER, { wsId: A, sessionId, slotCode: codeA }),
      'permission-denied',
    );

    const disq = await call(fns.oracleDisqualifySlot, A, {
      wsId: A,
      sessionId,
      slotCode: codeA,
      reason: 'Respostas de brincadeira',
    });
    assert.equal(disq.characterArchived, true);

    let session = (await sessionRef.get()).data();
    const slotA = session.slots[codeA];
    assert.equal(slotA.status, 'disqualified');
    assert.deepEqual(slotA.answers, { q1: 'q1_o1', q2: 'q2_o2' });
    assert.equal(slotA.intakeData.nome_participante, 'Alice');
    assert.equal(slotA.selectedWordIds.length, 4);
    assert.equal(slotA.disqualification.reason, 'Respostas de brincadeira');
    assert.equal(slotA.disqualification.previousStatus, 'submitted');
    const charA = (await db.doc(`users/player_alice/characters/${resA.createdCharacterId}`).get()).data();
    assert.equal(charA.archived, true);

    // Código desqualificado não abre nem aceita envio
    const viewA = await call(fns.oracleGetSlot, 'player_alice', { slotCode: codeA });
    assert.equal(viewA.found, false);
    assert.equal(viewA.reason, 'disqualified');
    await expectCode(
      call(fns.oracleSubmitSlot, 'player_alice', {
        slotCode: codeA,
        intakeData: { nome_participante: 'Alice' },
        answers: { q1: 'q1_o1', q2: 'q2_o1' },
        selectedWordIds: ['w_1_a', 'w_2_a', 'w_3_a', 'w_2_b'],
      }),
      'permission-denied',
    );

    // Com A fora, o envio de C fecha a mesa e dispara a designação automática
    const resC = await call(fns.oracleSubmitSlot, 'player_clara', {
      slotCode: codeC,
      intakeData: { nome_participante: 'Clara' },
      answers: { q1: 'q1_o3', q2: 'q2_o3' },
      selectedWordIds: ['w_3_a', 'w_3_b', 'w_3_c', 'w_2_a'],
    });
    assert.equal(resC.status, 'revealed');
    assert.equal(resC.totalSlots, 2);
    assert.equal(resC.tableProgress.length, 2);
    session = (await sessionRef.get()).data();
    assert.equal(session.resolved, true);
    assert.equal(session.availablePool.length, 1);

    // Readmitir depois do lote: recebe a ficha que sobrou, respostas intactas, agente volta
    const back = await call(fns.oracleReinstateSlot, A, { wsId: A, sessionId, slotCode: codeA });
    assert.equal(back.status, 'revealed');
    session = (await sessionRef.get()).data();
    assert.equal(session.availablePool.length, 0);
    assert.equal(session.slots[codeA].disqualification, null);
    assert.equal(session.slots[codeA].disqualificationHistory.length, 1);
    assert.deepEqual(session.slots[codeA].answers, { q1: 'q1_o1', q2: 'q2_o2' });
    const charBack = (await db.doc(`users/player_alice/characters/${resA.createdCharacterId}`).get()).data();
    assert.equal(charBack.archived, false);
    assert.equal(charBack.oracleDisqualified, undefined);

    // Desqualificar vaga revelada devolve a ficha ao pool
    const sheetB = session.slots[codeB].assignedSheetId;
    await call(fns.oracleDisqualifySlot, A, { wsId: A, sessionId, slotCode: codeB });
    session = (await sessionRef.get()).data();
    assert.deepEqual(session.availablePool, [sheetB]);
    assert.equal(session.slots[codeB].disqualification.previousSheetId, sheetB);
    assert.equal(session.slots[codeB].assignedSheetId, null);
    await expectCode(
      call(fns.oracleDisqualifySlot, A, { wsId: A, sessionId, slotCode: codeB }),
      'failed-precondition',
    );
    // Readmitida, recupera a mesma ficha
    await call(fns.oracleReinstateSlot, A, { wsId: A, sessionId, slotCode: codeB });
    session = (await sessionRef.get()).data();
    assert.equal(session.slots[codeB].assignedSheetId, sheetB);
  });

  test('designação avisa por push quem não estava na tela e a vaga mostra as próprias respostas', async () => {
    sentPushes = [];
    await db.doc('users/player_ana/devices/d1').set({ token: 'tok-ana', enabled: true, badge: 0 });
    await db.doc('users/player_beto/devices/d1').set({ token: 'tok-beto', enabled: true, badge: 0 });
    const tpl = makeSampleTemplate(2);
    const created = await call(fns.oracleCreateSession, A, {
      wsId: A, campaignId: 'X', templateData: tpl, title: 'Mesa Aviso', mode: 'batch', slotCount: 2, autoResolve: true,
    });
    const [codeA, codeB] = created.slotCodes;
    const sub = await call(fns.oracleSubmitSlot, 'player_ana', {
      slotCode: codeA,
      intakeData: { nome_participante: 'Ana' },
      answers: { q1: 'q1_o1', q2: 'q2_o2' },
      selectedWordIds: ['w_1_a', 'w_2_a', 'w_1_b', 'w_2_b'],
    });
    // Enviada, ainda esperando: vê o que respondeu, sem gabarito
    assert.equal(sub.status, 'submitted');
    assert.deepEqual(sub.myAnswers.map((a) => a.answer), ['Opção 1', 'Escolha 2']);
    assert.deepEqual(sub.mySelectedWords, ['Palavra 1A', 'Palavra 2A', 'Palavra 1B', 'Palavra 2B']);
    assert.equal(JSON.stringify(sub).includes('primary'), false);
    assert.equal(sentPushes.length, 0);

    // Beto fecha a mesa: só Ana (fora da tela) recebe o aviso
    const resB = await call(fns.oracleSubmitSlot, 'player_beto', {
      slotCode: codeB,
      intakeData: { nome_participante: 'Beto' },
      answers: { q1: 'q1_o2', q2: 'q2_o2' },
      selectedWordIds: ['w_2_a', 'w_2_b', 'w_2_c', 'w_1_a'],
    });
    assert.equal(resB.status, 'revealed');
    assert.equal(resB.myAnswers.length, 2);
    assert.equal(sentPushes.length, 1);
    assert.equal(sentPushes[0].token, 'tok-ana');
    assert.equal(sentPushes[0].data.screen, 'oracle');
    assert.equal(sentPushes[0].data.slotCode, codeA);
    assert.equal(sentPushes[0].data.category, 'oracle');
    assert.match(sentPushes[0].notification.body, /^Ana: sua ficha em "Mesa Aviso" foi designada/);

    // Preferência do Oráculo desligada bloqueia o aviso na readmissão
    await db.doc('users/player_ana').set({ notificationPrefs: { oracle: false } }, { merge: true });
    await call(fns.oracleDisqualifySlot, A, { wsId: A, sessionId: created.sessionId, slotCode: codeA });
    sentPushes = [];
    await call(fns.oracleReinstateSlot, A, { wsId: A, sessionId: created.sessionId, slotCode: codeA });
    assert.equal(sentPushes.length, 0);
    await db.doc('users/player_ana').set({ notificationPrefs: { oracle: true } }, { merge: true });
    await call(fns.oracleDisqualifySlot, A, { wsId: A, sessionId: created.sessionId, slotCode: codeA });
    await call(fns.oracleReinstateSlot, A, { wsId: A, sessionId: created.sessionId, slotCode: codeA });
    assert.equal(sentPushes.length, 1);
    assert.equal(sentPushes[0].data.slotCode, codeA);
  });

  test('designação disparada pelo mestre avisa todos os jogadores', async () => {
    sentPushes = [];
    await db.doc('users/player_caio/devices/d1').set({ token: 'tok-caio', enabled: true, badge: 0 });
    await db.doc('users/player_duda/devices/d1').set({ token: 'tok-duda', enabled: true, badge: 0 });
    const tpl = makeSampleTemplate(3);
    const created = await call(fns.oracleCreateSession, A, {
      wsId: A, campaignId: 'X', templateData: tpl, title: 'Mesa Manual', mode: 'batch', slotCount: 3, autoResolve: false,
    });
    for (const [i, who] of [['0', 'player_caio'], ['1', 'player_duda']]) {
      await call(fns.oracleSubmitSlot, who, {
        slotCode: created.slotCodes[Number(i)],
        intakeData: { nome_participante: who },
        answers: { q1: 'q1_o1', q2: 'q2_o1' },
        selectedWordIds: ['w_1_a', 'w_2_a', 'w_3_a', 'w_1_b'],
      });
    }
    assert.equal(sentPushes.length, 0);
    await call(fns.oracleResolveSession, A, { wsId: A, sessionId: created.sessionId });
    assert.deepEqual(sentPushes.map((m) => m.token).sort(), ['tok-caio', 'tok-duda']);
    const log = await db.collection(`workspaces/${A}/pushLog`).where('category', '==', 'oracle').get();
    assert.equal(log.size, 2);
  });

  test('reset guarda as respostas anteriores em previousAttempts', async () => {
    const tpl = makeSampleTemplate(2);
    const created = await call(fns.oracleCreateSession, A, {
      wsId: A,
      campaignId: 'X',
      templateData: tpl,
      title: 'Reset seguro',
      mode: 'instant',
      slotCount: 2,
    });
    const [code] = created.slotCodes;
    await call(fns.oracleSubmitSlot, 'player_dani', {
      slotCode: code,
      intakeData: { nome_participante: 'Dani' },
      answers: { q1: 'q1_o2', q2: 'q2_o2' },
      selectedWordIds: ['w_2_a', 'w_2_b', 'w_1_a', 'w_2_c'],
    });
    await call(fns.oracleDisqualifySlot, A, { wsId: A, sessionId: created.sessionId, slotCode: code });
    await call(fns.oracleResetSlot, A, { wsId: A, sessionId: created.sessionId, slotCode: code });
    const slot = (await db.doc(`workspaces/${A}/oracleSessions/${created.sessionId}`).get()).data().slots[code];
    assert.equal(slot.status, 'pending');
    assert.equal(slot.answers, null);
    assert.equal(slot.previousAttempts.length, 1);
    assert.deepEqual(slot.previousAttempts[0].answers, { q1: 'q1_o2', q2: 'q2_o2' });
    assert.equal(slot.previousAttempts[0].intakeData.nome_participante, 'Dani');
    assert.equal(slot.previousAttempts[0].status, 'disqualified');
    assert.equal(slot.previousAttempts[0].archivedReason, 'reset');
  });

  test('segurança: código de 8 caracteres, limite de erros e prazo sem perder fichas enviadas', async () => {
    const tpl = makeSampleTemplate(3);
    const created = await call(fns.oracleCreateSession, A, {
      wsId: A, campaignId: 'X', templateData: tpl, title: 'Prazo', mode: 'instant', slotCount: 2,
    });
    const [codeA, codeB] = created.slotCodes;
    assert.match(codeA, /^[A-Z0-9]+-[A-Z0-9]{8}$/);

    const sessionRef = db.doc(`workspaces/${A}/oracleSessions/${created.sessionId}`);
    const session = (await sessionRef.get()).data();
    assert.ok(session.expiresAt.toMillis() > Date.now());

    // Ficha enviada antes do prazo continua acessível depois dele.
    await call(fns.oracleSubmitSlot, PLAYER, {
      slotCode: codeA,
      intakeData: { nome_participante: 'Alice' },
      answers: { q1: 'q1_o1', q2: 'q2_o1' },
      selectedWordIds: ['w_1_a', 'w_2_a', 'w_3_a', 'w_2_b'],
    });
    await sessionRef.update({ expiresAt: new Date(Date.now() - 1000) });
    const after = await call(fns.oracleGetSlot, PLAYER, { slotCode: codeA });
    assert.equal(after.found, true);
    assert.notEqual(after.status, 'pending');

    // Vaga pendente numa sessão vencida não abre nem aceita respostas.
    const pending = await call(fns.oracleGetSlot, 'outroJogador', { slotCode: codeB });
    assert.deepEqual(pending, { found: false, reason: 'expired' });
    await expectCode(
      call(fns.oracleSubmitSlot, 'outroJogador', {
        slotCode: codeB,
        intakeData: { nome_participante: 'Bob' },
        answers: { q1: 'q1_o1', q2: 'q2_o1' },
        selectedWordIds: ['w_1_a', 'w_2_a', 'w_3_a', 'w_2_b'],
      }),
      'failed-precondition',
    );

    // Sessão antiga, sem expiresAt, segue aberta.
    await sessionRef.update({ expiresAt: null });
    assert.equal((await call(fns.oracleGetSlot, 'outroJogador', { slotCode: codeB })).found, true);

    // 15 códigos errados bloqueiam a conta, inclusive para códigos certos.
    for (let i = 0; i < 15; i += 1) {
      assert.equal((await call(fns.oracleGetSlot, 'chutador', { slotCode: `ORC-ZZZZ${i}` })).found, false);
    }
    await expectCode(call(fns.oracleGetSlot, 'chutador', { slotCode: codeB }), 'resource-exhausted');
    assert.equal((await call(fns.oracleGetSlot, 'outroJogador', { slotCode: codeB })).found, true);
  });

  test('hardening Etapa 2: bloqueia jogador sem workspace, addSlot após batch resolvido, maxLength em intake e linkedUid em flavor', async () => {
    const tpl = makeSampleTemplate(4);
    tpl.intakeFields = [
      { id: 'nome_participante', label: 'Participante', type: 'text', required: true, maxLength: 10 },
    ];

    // Jogador comum sem documento workspaces/{PLAYER} não pode criar sessão no próprio UID
    await expectCode(
      call(fns.oracleCreateSession, PLAYER, {
        wsId: PLAYER,
        templateData: tpl,
        title: 'Tentativa sem workspace',
        mode: 'batch',
        slotCount: 2,
      }),
      'permission-denied',
    );

    // Sessão batch parcial (3 vagas em 4 fichas, 2 submetem -> mestre resolve)
    const created = await call(fns.oracleCreateSession, A, {
      wsId: A,
      campaignId: 'X',
      templateData: tpl,
      title: 'Hardening Batch',
      mode: 'batch',
      slotCount: 3,
      autoResolve: false,
    });
    const [c1, c2, c3] = created.slotCodes;

    // Submete c1 autenticado como PLAYER com nome > 10 chars (deve truncar em 10)
    await call(fns.oracleSubmitSlot, PLAYER, {
      slotCode: c1,
      intakeData: { nome_participante: 'ABCDEFGHIJKLMNOP' },
      answers: { q1: 'q1_o1', q2: 'q2_o1' },
      selectedWordIds: ['w_1_a', 'w_1_b', 'w_2_a', 'w_3_a'],
    });
    await call(fns.oracleSubmitSlot, 'player_bruno', {
      slotCode: c2,
      intakeData: { nome_participante: 'Bruno' },
      answers: { q1: 'q1_o2', q2: 'q2_o2' },
      selectedWordIds: ['w_2_a', 'w_2_b', 'w_1_a', 'w_3_a'],
    });

    await call(fns.oracleResolveSession, A, { wsId: A, sessionId: created.sessionId });

    // addSlot após batch resolvido deve falhar com failed-precondition
    await expectCode(
      call(fns.oracleAddSlot, A, { wsId: A, sessionId: created.sessionId }),
      'failed-precondition',
    );

    // Vaga c1 vinculada a PLAYER recusa saveFlavor vindo de outro uid autenticado (B)
    await expectCode(
      call(fns.oracleSaveFlavor, B, { slotCode: c1, customFlavor: { alcunha: 'Invasor' } }),
      'permission-denied',
    );
    const okFlavor = await call(fns.oracleSaveFlavor, PLAYER, {
      slotCode: c1,
      customFlavor: { alcunha: 'Titular' },
    });
    assert.equal(okFlavor.customFlavor.alcunha, 'Titular');

    // Envio tardio de c3 recalcula resolutionMetrics com as 3 vagas reveladas
    const beforeLateSnap = await db.doc(`workspaces/${A}/oracleSessions/${created.sessionId}`).get();
    const scoreBeforeLate = beforeLateSnap.data().resolutionMetrics.totalScore;

    const lateView = await call(fns.oracleSubmitSlot, 'player_clara', {
      slotCode: c3,
      intakeData: { nome_participante: 'Clara' },
      answers: { q1: 'q1_o3', q2: 'q2_o3' },
      selectedWordIds: ['w_3_a', 'w_3_b', 'w_3_c', 'w_4_a'],
    });
    assert.equal(lateView.status, 'revealed');

    const afterLateSnap = await db.doc(`workspaces/${A}/oracleSessions/${created.sessionId}`).get();
    const afterData = afterLateSnap.data();
    assert.equal(afterData.slots[c1].intakeData.nome_participante, 'ABCDEFGHIJ');
    assert.ok(afterData.resolutionMetrics.totalScore > scoreBeforeLate);
  });

  test('wordPositionWeights + wordCountBonuses (Convergência 4 casas) e tableProgress sem vazamento', async () => {
    const template = {
      id: 'convergencia_test',
      name: 'Convergência Test',
      rpgSystem: 'd616',
      codePrefix: 'CVG',
      scoringRules: {
        questionPrimaryPoints: 2.35,
        questionSecondaryPoints: 0.85,
        wordMatchPoints: 1,
        wordPairSyncBonus: 0,
        requiredWordCount: 5,
        specificityBonus: 0,
        coherenceBonus: 0,
        normalizeScores: false,
        unexpectedThreshold: 2.0,
        wordPositionWeights: [1.16, 1.08, 1.04, 1.02, 1.01],
        wordCountBonuses: { '2': 0.25, '3': 0.75 },
      },
      intakeFields: [
        { id: 'playerName', label: 'Jogador', type: 'text', required: true },
        { id: 'civilName', label: 'Civil', type: 'text', required: true },
      ],
      sheets: [
        { id: 'melee', name: 'Lutador Peso-Pesado' },
        { id: 'agility', name: 'Atirador Acrobata' },
      ],
      questions: [
        {
          id: 'q1',
          prompt: 'Falta energia',
          options: [
            { id: 'q1_m', text: 'Portão', weights: { melee: 2.35, agility: 0.3125 } },
            { id: 'q1_a', text: 'Velas', weights: { agility: 2.35, melee: 0.3125 } },
          ],
        },
      ],
      syncWords: [
        { id: 'w1', label: 'Impacto', sheetId: 'melee' },
        { id: 'w2', label: 'Resistência', sheetId: 'melee' },
        { id: 'w3', label: 'Firmeza', sheetId: 'melee' },
        { id: 'w4', label: 'Precisão', sheetId: 'agility' },
        { id: 'w5', label: 'Fuga', sheetId: 'agility' },
        { id: 'w6', label: 'Reflexo', sheetId: 'agility' },
      ],
    };

    const norm = engine.validateAndNormalizeTemplate(template);
    const aff = engine.calculateAffinity(norm, { q1: 'q1_m' }, ['w1', 'w2', 'w3', 'w4', 'w5']);
    // melee = 2.3500 + 1.1600 + 1.0800 + 1.0400 + 0.7500 (3 words bonus) = 6.3800
    // agility = 0.3125 + 1.0200 + 1.0100 + 0.2500 (2 words bonus) = 2.5925
    assert.equal(aff.scores.melee, 6.38);
    assert.equal(aff.scores.agility, 2.5925);
    assert.deepEqual(aff.wordPositions.melee, [1, 2, 3]);
    assert.deepEqual(aff.wordPositions.agility, [4, 5]);

    // Tentar criar Oráculo sem missão existente e sem newCampaignName deve falhar com invalid-argument
    await expectCode(
      call(fns.oracleCreateSession, A, {
        wsId: A,
        campaignId: null,
        title: 'Sem Missão',
        templateData: template,
        mode: 'batch',
      }),
      'invalid-argument',
    );

    // Criar Oráculo informando newCampaignName cria a missão nova e já vincula a sessão
    const created = await call(fns.oracleCreateSession, A, {
      wsId: A,
      newCampaignName: 'Convergência Macabra',
      title: 'Mesa Convergência',
      templateData: template,
      mode: 'batch',
      autoResolve: false,
      maxPlayers: 2,
    });
    assert.ok(created.campaignId, 'deve retornar o ID da nova missão criada');
    const newCampSnap = await db.doc(`workspaces/${A}/campaigns/${created.campaignId}`).get();
    assert.equal(newCampSnap.exists, true);
    assert.equal(newCampSnap.data().name, 'Convergência Macabra');

    const [c1, c2] = created.slotCodes;

    const sub1 = await call(fns.oracleSubmitSlot, PLAYER, {
      slotCode: c1,
      intakeData: { playerName: 'Marcelo', civilName: 'Dodói' },
      answers: { q1: 'q1_m' },
      selectedWordIds: ['w1', 'w2', 'w3', 'w4', 'w5'],
    });
    assert.equal(sub1.status, 'submitted');
    assert.equal(sub1.createdCharacterName, 'Dodói');
    assert.equal(sub1.campaignId, created.campaignId);
    assert.ok(sub1.createdCharacterId);

    // Verifica que o personagem "Dodói" foi criado na conta de PLAYER já com acesso à nova missão
    const charSnap = await db.doc(`users/${PLAYER}/characters/${sub1.createdCharacterId}`).get();
    assert.equal(charSnap.exists, true);
    assert.equal(charSnap.data().codinome, 'Dodói');
    assert.equal(charSnap.data().workspaceId, A);
    assert.equal(charSnap.data().campaignId, created.campaignId);
    assert.deepEqual(charSnap.data().unlockedCampaigns, [created.campaignId]);

    const rosterSnap = await db.doc(`workspaces/${A}/players/${PLAYER}`).get();
    assert.equal(rosterSnap.exists, true);
    assert.ok(rosterSnap.data().characterIds.includes(sub1.createdCharacterId));
    assert.ok(rosterSnap.data().campaignIds.includes(created.campaignId));

    const memSnap = await db.doc(`users/${PLAYER}/memberships/${A}`).get();
    assert.equal(memSnap.exists, true);
    assert.equal(memSnap.data().isPlayer, true);

    assert.equal(sub1.tableProgress.length, 2);
    // tableProgress nunca vaza códigos secretos nem fichas antes de revelar
    const serialized = JSON.stringify(sub1.tableProgress);
    assert.ok(!serialized.includes(c2), 'tableProgress não pode vazar o código da outra vaga');
    assert.equal(sub1.tableProgress.find((r) => r.isCurrent).displayName, 'Marcelo');
    assert.equal(sub1.tableProgress.find((r) => r.isCurrent).resultSheetName, null);

    await call(fns.oracleSubmitSlot, 'player_ana', {
      slotCode: c2,
      intakeData: { playerName: 'Ana', civilName: 'Clara' },
      answers: { q1: 'q1_a' },
      selectedWordIds: ['w4', 'w5', 'w6', 'w1', 'w2'],
    });
    await call(fns.oracleResolveSession, A, { wsId: A, sessionId: created.sessionId });

    const rev1 = await call(fns.oracleGetSlot, PLAYER, { slotCode: c1 });
    assert.equal(rev1.status, 'revealed');
    assert.equal(rev1.affinityScore, 6.38);
    assert.equal(rev1.wordHitsCount, 3);
    assert.deepEqual(rev1.wordPositions, [1, 2, 3]);
    assert.equal(rev1.tableProgress.find((r) => r.isCurrent).resultSheetName, 'Lutador Peso-Pesado');
  });
});
