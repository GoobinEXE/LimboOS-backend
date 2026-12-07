const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { getFirestore, FieldValue, Timestamp } = require('firebase-admin/firestore');
const {
  SCORE_SCALE,
  round4,
  toMicro,
  stripUndefined,
  normalizeSlotCode,
  sanitizePrefix,
  generateSlotCode,
  validateAndNormalizeTemplate,
  calculateAffinity,
  resolveBatchAssignments,
  resolveInstantAssignment,
  resolveCharacterNameFromIntake,
  buildPublicSlotPayload,
} = require('./oracleEngine');
const { createCodeAttemptLimiter } = require('./codeAttempts');
const { sendToUser, logPush } = require('./push');

function cleanStringMap(raw, allowedKeys, maxLen = 1000) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const key of allowedKeys) {
    const val = raw[key];
    if (typeof val === 'string') {
      out[key] = val.trim().slice(0, maxLen);
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      out[key] = String(val).slice(0, maxLen);
    }
  }
  return out;
}

function computeRevealedMetrics(slotsMap, template) {
  const sheetIds = Array.isArray(template?.sheets) ? template.sheets.map((s) => s.id) : [];
  const revealedSlots = Object.values(slotsMap || {}).filter(
    (s) => s && s.status === 'revealed' && s.assignedSheetId,
  );
  if (revealedSlots.length === 0) return null;

  let totalScoreMicro = 0;
  let minScoreMicro = Infinity;
  let firstChoicesHit = 0;
  let totalWordHits = 0;

  for (const s of revealedSlots) {
    const sid = s.assignedSheetId;
    const score = round4(s.affinityScore ?? s.scores?.[sid] ?? 0);
    const scoreMicro = toMicro(score);
    const bestSubMicro =
      sheetIds.length > 0
        ? Math.max(...sheetIds.map((id) => toMicro(s.scores?.[id] ?? 0)))
        : scoreMicro;
    const hits = Math.max(0, Math.floor(Number(s.wordHits?.[sid]) || 0));

    totalScoreMicro += scoreMicro;
    if (scoreMicro < minScoreMicro) minScoreMicro = scoreMicro;
    if (scoreMicro === bestSubMicro) firstChoicesHit += 1;
    totalWordHits += hits;
  }

  return {
    totalScore: round4(totalScoreMicro / SCORE_SCALE),
    minScore: round4((minScoreMicro === Infinity ? 0 : minScoreMicro) / SCORE_SCALE),
    firstChoicesHit,
    totalWordHits,
  };
}

function createEmptySlot(slotCode, label) {
  return {
    slotCode,
    label: typeof label === 'string' && label.trim() ? label.trim().slice(0, 80) : null,
    status: 'pending',
    locked: false,
    linkedUid: null,
    createdCharacterId: null,
    createdCharacterName: null,
    intakeData: null,
    answers: null,
    selectedWordIds: [],
    scores: null,
    ranking: null,
    wordHits: null,
    wordPositions: null,
    matchedPairs: [],
    assignedSheetId: null,
    affinityScore: null,
    isUnexpectedAssignment: false,
    customFlavor: {},
    submittedAt: null,
    flavorUpdatedAt: null,
  };
}

function makeAudit(kind, message, extra = {}) {
  return stripUndefined({
    at: new Date().toISOString(),
    kind,
    message,
    ...extra,
  });
}


// Campos de resposta de uma vaga. Desqualificar e resetar guardam todos eles.
const ATTEMPT_KEYS = [
  'linkedUid',
  'createdCharacterId',
  'createdCharacterName',
  'intakeData',
  'answers',
  'selectedWordIds',
  'scores',
  'ranking',
  'wordHits',
  'wordPositions',
  'matchedPairs',
  'assignedSheetId',
  'affinityScore',
  'isUnexpectedAssignment',
  'customFlavor',
  'submittedAt',
  'flavorUpdatedAt',
  'disqualification',
];
const MAX_PREVIOUS_ATTEMPTS = 10;

/** Cópia das respostas de uma vaga, para o histórico em previousAttempts. */
function snapshotAttempt(slot, extra = {}) {
  const out = { status: slot.status || 'pending' };
  for (const key of ATTEMPT_KEYS) {
    if (slot[key] !== undefined) out[key] = slot[key];
  }
  return stripUndefined({ ...out, ...extra });
}

function hasAnswers(slot) {
  return Boolean(slot && (slot.submittedAt || slot.linkedUid || slot.intakeData || slot.answers));
}

/** Vagas que contam para a mesa (as desqualificadas ficam de fora). */
function activeSlots(slotsMap) {
  return Object.values(slotsMap || {}).filter((s) => s && s.status !== 'disqualified');
}


// Validade das sessões novas. Sessões antigas, sem expiresAt, não expiram.
const SESSION_DEFAULT_DAYS = 60;
const SESSION_MAX_DAYS = 365;

/** Sessão com expiresAt no passado. Só bloqueia o preenchimento de vagas pendentes. */
function isSessionExpired(session) {
  const exp = session?.expiresAt;
  const ms = exp?.toMillis ? exp.toMillis() : null;
  return typeof ms === 'number' && ms < Date.now();
}

function createOracleFunctions(deps) {
  const {
    REGION,
    assertActiveAuth,
    assertGm,
    accessCoversCampaign,
    requireId,
    isId,
    hashToken,
    workspaceLog,
    displayNameOf,
  } = deps;

  const codeAttempts = createCodeAttemptLimiter({ hashToken, prefix: 'oracle' });
  const assertCodeAttemptsAllowed = (db, request) => codeAttempts.assertAllowed(db, request);
  const recordCodeFailure = (db, request) => codeAttempts.recordFailure(db, request);
  const rethrowAfterCodeMiss = (db, request, err) => codeAttempts.rethrowAfterMiss(db, request, err, 'code-not-found');

  async function allocateUniqueSlotCodes(db, prefix, count, existingCodes = new Set()) {
    const codes = [];
    const seen = new Set(existingCodes);
    let attempts = 0;
    const maxAttempts = count * 20 + 20;

    while (codes.length < count && attempts < maxAttempts) {
      attempts += 1;
      const candidate = generateSlotCode(prefix);
      if (seen.has(candidate)) continue;
      const codeHash = hashToken(candidate);
      const snap = await db.doc(`oracleCodes/${codeHash}`).get();
      if (snap.exists) continue;
      seen.add(candidate);
      codes.push({ code: candidate, codeHash });
    }

    if (codes.length < count) {
      throw new HttpsError('internal', 'Não foi possível gerar códigos únicos de vaga.');
    }
    return codes;
  }

  async function lookupSessionByCode(db, rawCode) {
    const normalized = normalizeSlotCode(rawCode);
    if (!normalized || normalized.length < 4 || normalized.length > 32) {
      return null;
    }
    const codeHash = hashToken(normalized);
    const codeSnap = await db.doc(`oracleCodes/${codeHash}`).get();
    if (!codeSnap.exists) return null;
    const { wsId, sessionId, slotCode } = codeSnap.data() || {};
    if (!wsId || !sessionId || !slotCode) return null;
    return { wsId, sessionId, slotCode, codeHash };
  }

  /**
   * Avisa cada jogador cuja ficha acabou de ser designada. O toque abre /oraculo/{código}
   * com a ficha, as respostas e o resultado. Falha de envio nunca derruba a designação.
   */
  async function notifyRevealed(wsId, session, slotCodes) {
    const slots = session?.slots || {};
    const title = session?.title || session?.templateSnapshot?.name || 'Oráculo';
    await Promise.all(
      (slotCodes || []).map(async (slotCode) => {
        const slot = slots[slotCode];
        if (!slot || slot.status !== 'revealed' || !isId(slot.linkedUid)) return;
        try {
          const name = slot.createdCharacterName || 'Agente';
          const result = await sendToUser(slot.linkedUid, {
            title: 'ORÁCULO',
            body: `${name}: sua ficha em "${title}" foi designada. Toque para ver o resultado.`,
            category: 'oracle',
            data: { screen: 'oracle', slotCode, wsId },
            collapseId: `oracle-${slotCode}`,
          });
          await logPush(wsId, {
            kind: 'auto',
            category: 'oracle',
            title: 'ORÁCULO',
            campaignId: session.campaignId || null,
            recipients: 1,
            sent: result.sent,
            failed: result.failed,
            skipped: result.skipped,
            targetUid: slot.linkedUid,
          });
        } catch (err) {
          console.error('[oracle] push da designação falhou:', wsId, slotCode, err);
        }
      }),
    );
  }

  /**
   * Mestre cria sessão do Oráculo com snapshot imutável do modelo e códigos únicos por vaga.
   */
  const oracleCreateSession = onCall({ region: REGION }, async (request) => {
    const {
      wsId,
      campaignId = null,
      newCampaignName = null,
      templateId = null,
      templateData = null,
      title,
      mode = 'batch',
      slotCount,
      codePrefix,
      autoResolve = true,
      slotLabels = [],
      expiresInDays,
    } = request.data || {};

    requireId(wsId, 'wsId');
    const access = await assertGm(request, wsId);
    const db = getFirestore();

    if (access.role === 'owner' && request.auth?.token?.admin !== true) {
      const wsSnap = await db.doc(`workspaces/${wsId}`).get();
      if (!wsSnap.exists) {
        throw new HttpsError('permission-denied', 'Pasta do mestre não encontrada ou não inicializada.');
      }
    }

    const cleanNewCampName =
      typeof newCampaignName === 'string' && newCampaignName.trim()
        ? newCampaignName.trim().slice(0, 120)
        : null;
    let normalizedCampaign =
      typeof campaignId === 'string' && campaignId.trim() ? campaignId.trim() : null;
    let createNewCampaignDoc = null;

    if (!normalizedCampaign && cleanNewCampName) {
      if (access.role !== 'owner') {
        throw new HttpsError('permission-denied', 'Apenas o dono da pasta pode criar uma nova missão.');
      }
      const slugBase = cleanNewCampName
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40) || 'missao';
      normalizedCampaign = `${slugBase}-${Date.now().toString(36)}`;
      createNewCampaignDoc = {
        id: normalizedCampaign,
        name: cleanNewCampName,
      };
    }

    if (!normalizedCampaign) {
      throw new HttpsError(
        'invalid-argument',
        'Não é possível criar um Oráculo sem vinculá-lo a uma missão. Selecione uma missão existente ou crie uma nova missão.',
      );
    }

    if (!isId(normalizedCampaign) || normalizedCampaign === 'new') {
      throw new HttpsError('invalid-argument', 'campaignId inválido.');
    }

    if (!createNewCampaignDoc) {
      if (!accessCoversCampaign(access, normalizedCampaign)) {
        throw new HttpsError('permission-denied', 'Sem permissão para esta missão.');
      }
      const campSnap = await db.doc(`workspaces/${wsId}/campaigns/${normalizedCampaign}`).get();
      if (!campSnap.exists) {
        throw new HttpsError('not-found', 'A missão selecionada não existe nesta pasta.');
      }
    }

    let rawTemplate = templateData;
    const resolvedTemplateId =
      !rawTemplate && typeof templateId === 'string' && templateId.trim()
        ? templateId.trim()
        : null;

    if (!rawTemplate && resolvedTemplateId) {
      if (!isId(resolvedTemplateId)) {
        throw new HttpsError('invalid-argument', 'templateId inválido.');
      }
      const tplSnap = await db.doc(`workspaces/${wsId}/oracleTemplates/${resolvedTemplateId}`).get();
      if (!tplSnap.exists) {
        throw new HttpsError('not-found', 'Modelo do Oráculo não encontrado.');
      }
      const tplData = tplSnap.data() || {};
      if (access.role !== 'owner') {
        const list = Array.isArray(tplData.campaignIds) ? tplData.campaignIds : [];
        const allowed = Boolean(tplData.global) || list.some((c) => accessCoversCampaign(access, c));
        if (!allowed) {
          throw new HttpsError('permission-denied', 'Sem permissão para usar este modelo.');
        }
      }
      rawTemplate = { id: tplSnap.id, ...tplData };
    }

    if (!rawTemplate) {
      throw new HttpsError('invalid-argument', 'Informe um modelo para criar a sessão.');
    }

    let normalizedTemplate;
    try {
      normalizedTemplate = validateAndNormalizeTemplate(rawTemplate);
    } catch (err) {
      throw new HttpsError('invalid-argument', err.message || 'Modelo inválido.');
    }

    const safeMode = mode === 'instant' ? 'instant' : 'batch';
    const maxSlots = normalizedTemplate.sheets.length;
    const requestedSlots = Math.floor(Number(slotCount || maxSlots));
    if (Number.isNaN(requestedSlots) || requestedSlots < 1 || requestedSlots > maxSlots) {
      throw new HttpsError(
        'invalid-argument',
        `Quantidade de vagas deve ficar entre 1 e ${maxSlots} (1 ficha única por jogador).`,
      );
    }

    const finalPrefix = sanitizePrefix(codePrefix || normalizedTemplate.codePrefix);
    const finalTitle =
      typeof title === 'string' && title.trim()
        ? title.trim().slice(0, 140)
        : normalizedTemplate.name;

    const generated = await allocateUniqueSlotCodes(db, finalPrefix, requestedSlots);
    const labelsArr = Array.isArray(slotLabels) ? slotLabels : [];

    const slots = {};
    generated.forEach(({ code }, idx) => {
      slots[code] = createEmptySlot(code, labelsArr[idx]);
    });

    const sessionRef = db.collection(`workspaces/${wsId}/oracleSessions`).doc();
    const sessionId = sessionRef.id;
    const availablePool = normalizedTemplate.sheets.map((s) => s.id);

    const sessionDoc = stripUndefined({
      wsId,
      title: finalTitle,
      campaignId: normalizedCampaign,
      templateId: resolvedTemplateId || normalizedTemplate.id,
      templateSnapshot: normalizedTemplate,
      mode: safeMode,
      autoResolve: safeMode === 'batch' ? Boolean(autoResolve) : false,
      maxPlayers: requestedSlots,
      codePrefix: finalPrefix,
      expiresAt: Timestamp.fromMillis(
        Date.now()
          + Math.min(Math.max(Math.floor(Number(expiresInDays) || SESSION_DEFAULT_DAYS), 1), SESSION_MAX_DAYS)
            * 24 * 60 * 60 * 1000,
      ),
      version: 1,
      resolved: false,
      resolvedAt: null,
      resolutionMetrics: null,
      availablePool,
      slots,
      auditLog: [
        makeAudit(
          'session_created',
          `Sessão criada (${safeMode === 'batch' ? 'em lote' : 'instantâneo'}, ${requestedSlots} vagas, ${maxSlots} fichas).`,
          { actorUid: request.auth.uid },
        ),
      ],
      createdBy: request.auth.uid,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    const batch = db.batch();
    if (createNewCampaignDoc) {
      batch.set(db.doc(`workspaces/${wsId}/campaigns/${createNewCampaignDoc.id}`), {
        id: createNewCampaignDoc.id,
        name: createNewCampaignDoc.name,
        description: normalizedTemplate.description || '',
        location: '',
        year: '1999',
        rpgSystem: normalizedTemplate.rpgSystem || 'Sistema Livre',
        status: 'Ativa',
        imageUrl: '',
        playerType: 'walkman',
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
    if (resolvedTemplateId) {
      batch.set(
        db.doc(`workspaces/${wsId}/oracleTemplates/${resolvedTemplateId}`),
        {
          campaignIds: FieldValue.arrayUnion(normalizedCampaign),
          global: false,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    }
    batch.set(sessionRef, sessionDoc);
    for (const { code, codeHash } of generated) {
      batch.set(db.doc(`oracleCodes/${codeHash}`), {
        wsId,
        sessionId,
        slotCode: code,
        createdAt: FieldValue.serverTimestamp(),
      });
    }
    await batch.commit();

    await workspaceLog(wsId, {
      category: 'admin',
      action: 'oracle_session_created',
      campaignId: normalizedCampaign,
      actorUid: request.auth.uid,
      details: { sessionId, title: finalTitle, mode: safeMode, slotCount: requestedSlots },
    });

    return {
      success: true,
      sessionId,
      campaignId: normalizedCampaign,
      slotCodes: generated.map((g) => g.code),
    };
  });

  /**
   * Consulta autenticada por slotCode. Mantém cegueira total enquanto pending.
   */
  const oracleGetSlot = onCall({ region: REGION }, async (request) => {
    await assertActiveAuth(request);
    const rawCode = request.data?.slotCode;
    if (typeof rawCode !== 'string' || !rawCode.trim()) {
      return { found: false };
    }

    const db = getFirestore();
    await assertCodeAttemptsAllowed(db, request);
    const entry = await lookupSessionByCode(db, rawCode);
    if (!entry) {
      await recordCodeFailure(db, request);
      return { found: false };
    }

    const sessionSnap = await db.doc(`workspaces/${entry.wsId}/oracleSessions/${entry.sessionId}`).get();
    if (!sessionSnap.exists) {
      await recordCodeFailure(db, request);
      return { found: false };
    }

    const session = sessionSnap.data() || {};
    const slot = session.slots?.[entry.slotCode];
    if (!slot) {
      await recordCodeFailure(db, request);
      return { found: false };
    }
    // Vaga ainda vazia numa sessão vencida: não abre o questionário. Fichas já
    // enviadas ou reveladas continuam acessíveis.
    if (slot.status === 'pending' && isSessionExpired(session)) {
      return { found: false, reason: 'expired' };
    }
    if (slot.status === 'disqualified') {
      return { found: false, reason: 'disqualified' };
    }

    const uid = request.auth.uid;
    if (slot.status !== 'pending' && slot.linkedUid && slot.linkedUid !== uid && entry.wsId !== uid) {
      const memberSnap = await db.doc(`workspaces/${entry.wsId}/members/${uid}`).get();
      if (!memberSnap.exists) {
        throw new HttpsError('permission-denied', 'Esta vaga já está vinculada à conta de outro jogador.');
      }
    }

    return buildPublicSlotPayload(session, entry.slotCode);
  });

  /**
   * Submissão transacional de respostas do jogador + criação automática do novo personagem na conta.
   */
  const oracleSubmitSlot = onCall({ region: REGION }, async (request) => {
    await assertActiveAuth(request);
    const uid = request.auth.uid;
    const {
      slotCode: rawCode,
      intakeData: rawIntake,
      answers: rawAnswers,
      selectedWordIds: rawWords,
    } = request.data || {};

    const normalizedCode = normalizeSlotCode(rawCode);
    if (!normalizedCode || normalizedCode.length < 4 || normalizedCode.length > 32) {
      throw new HttpsError('invalid-argument', 'Código de vaga inválido.');
    }

    const db = getFirestore();
    await assertCodeAttemptsAllowed(db, request);
    const codeHash = hashToken(normalizedCode);
    const userNames =
      typeof displayNameOf === 'function'
        ? await displayNameOf(uid)
        : { displayName: null, masterName: null };

    const updatedSession = await db.runTransaction(async (tx) => {
      const codeSnap = await tx.get(db.doc(`oracleCodes/${codeHash}`));
      if (!codeSnap.exists) {
        throw new HttpsError('not-found', 'Código de vaga não encontrado.', { reason: 'code-not-found' });
      }
      const { wsId, sessionId, slotCode } = codeSnap.data() || {};
      const sessionRef = db.doc(`workspaces/${wsId}/oracleSessions/${sessionId}`);
      const wsRef = db.doc(`workspaces/${wsId}`);
      const rosterRef = db.doc(`workspaces/${wsId}/players/${uid}`);
      const membershipRef = db.doc(`users/${uid}/memberships/${wsId}`);

      const [sessionSnap, wsSnap, rosterSnap] = await Promise.all([
        tx.get(sessionRef),
        tx.get(wsRef),
        tx.get(rosterRef),
      ]);
      if (!sessionSnap.exists) {
        throw new HttpsError('not-found', 'Sessão do Oráculo não encontrada.');
      }

      const session = sessionSnap.data() || {};
      const slots = { ...(session.slots || {}) };
      const currentSlot = slots[slotCode];
      if (!currentSlot) {
        throw new HttpsError('not-found', 'Vaga não encontrada nesta sessão.');
      }
      if (currentSlot.status === 'disqualified') {
        throw new HttpsError('permission-denied', 'Esta vaga foi encerrada pelo mestre.', {
          reason: 'slot-disqualified',
        });
      }
      if (currentSlot.locked || currentSlot.status !== 'pending') {
        throw new HttpsError('already-exists', 'Esta vaga já foi preenchida e bloqueada.');
      }
      if (isSessionExpired(session)) {
        throw new HttpsError('failed-precondition', 'Esta sessão do Oráculo foi encerrada pelo prazo.', {
          reason: 'session-expired',
        });
      }

      const template = session.templateSnapshot;
      const intakeFields = Array.isArray(template.intakeFields) ? template.intakeFields : [];
      const intakeData = cleanStringMap(
        rawIntake,
        intakeFields.map((f) => f.id),
        2000,
      );
      for (const field of intakeFields) {
        const fieldMaxLen = Math.min(Math.max(Math.floor(Number(field.maxLength) || 400), 1), 2000);
        if (typeof intakeData[field.id] === 'string') {
          intakeData[field.id] = intakeData[field.id].slice(0, fieldMaxLen);
        }
        if (field.required && !intakeData[field.id]) {
          throw new HttpsError('invalid-argument', `Preencha o campo obrigatório: ${field.label}.`);
        }
      }

      const cleanAnswers = {};
      if (rawAnswers && typeof rawAnswers === 'object') {
        for (const q of template.questions || []) {
          if (typeof rawAnswers[q.id] === 'string') {
            cleanAnswers[q.id] = rawAnswers[q.id];
          }
        }
      }
      const cleanWords = Array.isArray(rawWords) ? rawWords : [];

      let affinity;
      try {
        affinity = calculateAffinity(template, cleanAnswers, cleanWords);
      } catch (err) {
        throw new HttpsError('invalid-argument', err.message || 'Respostas inválidas.');
      }

      // Cria SEMPRE um novo personagem na conta do jogador com o Nome Civil / nome informado no formulário
      const characterName = resolveCharacterNameFromIntake(
        intakeData,
        intakeFields,
        userNames.masterName || userNames.displayName || currentSlot.label || 'Agente',
      );
      const charRef = db.collection(`users/${uid}/characters`).doc();
      const createdCharacterId = charRef.id;
      const campaignId = session.campaignId || null;

      tx.set(charRef, {
        codinome: characterName,
        agentStatus: 'vivo',
        dangerLevel: 1,
        archived: false,
        workspaceId: wsId,
        ...(campaignId ? { campaignId, unlockedCampaigns: [campaignId] } : { unlockedCampaigns: [] }),
        oracleSessionId: sessionId,
        oracleSlotCode: slotCode,
        createdAt: FieldValue.serverTimestamp(),
      });

      tx.set(
        rosterRef,
        {
          uid,
          displayName: userNames.displayName,
          masterName: userNames.masterName,
          characterIds: FieldValue.arrayUnion(createdCharacterId),
          ...(campaignId ? { campaignIds: FieldValue.arrayUnion(campaignId) } : {}),
          status: 'active',
          ...(rosterSnap.exists ? {} : { joinedAt: FieldValue.serverTimestamp() }),
        },
        { merge: true },
      );

      tx.set(
        membershipRef,
        {
          wsId,
          workspaceName: wsSnap.exists ? wsSnap.data()?.name || '' : '',
          isPlayer: true,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );

      const nowIso = new Date().toISOString();
      const auditLog = Array.isArray(session.auditLog) ? [...session.auditLog] : [];
      let availablePool = Array.isArray(session.availablePool)
        ? [...session.availablePool]
        : template.sheets.map((s) => s.id);
      let resolved = Boolean(session.resolved);
      let resolutionMetrics = session.resolutionMetrics || null;
      let resolvedAt = session.resolvedAt || null;
      let autoRevealed = [];

      if (session.mode === 'instant' || resolved) {
        let pick;
        try {
          pick = resolveInstantAssignment(
            {
              slotCode,
              scores: affinity.scores,
              wordHits: affinity.wordHits,
              wordPositions: affinity.wordPositions,
              selectedWordIds: affinity.selectedWordIds,
            },
            availablePool,
            template,
          );
        } catch (err) {
          throw new HttpsError('failed-precondition', err.message || 'Sem fichas disponíveis.');
        }

        availablePool = pick.remainingPool;
        slots[slotCode] = stripUndefined({
          ...currentSlot,
          status: 'revealed',
          locked: true,
          linkedUid: uid,
          createdCharacterId,
          createdCharacterName: characterName,
          intakeData,
          answers: cleanAnswers,
          selectedWordIds: affinity.selectedWordIds,
          scores: affinity.scores,
          ranking: affinity.ranking,
          wordHits: affinity.wordHits,
          wordPositions: affinity.wordPositions,
          matchedPairs: affinity.matchedPairs,
          assignedSheetId: pick.sheetId,
          affinityScore: pick.affinityScore,
          isUnexpectedAssignment: pick.isUnexpectedAssignment,
          submittedAt: nowIso,
        });

        if (session.mode === 'batch' && resolved) {
          resolutionMetrics = computeRevealedMetrics(slots, template);
        }

        const sheetName =
          template.sheets.find((s) => s.id === pick.sheetId)?.name || pick.sheetId;
        auditLog.push(
          makeAudit(
            'instant_assigned',
            `Vaga ${slotCode} recebeu "${sheetName}" (afinidade ${pick.affinityScore.toFixed(4)}).`,
            { slotCode },
          ),
        );
        if (pick.tieBreakAudit) {
          auditLog.push(
            makeAudit('tie_break', `Desempate em ${slotCode}: ${pick.tieBreakAudit.reason}`, {
              slotCode,
              details: pick.tieBreakAudit,
            }),
          );
        }
      } else {
        slots[slotCode] = stripUndefined({
          ...currentSlot,
          status: 'submitted',
          locked: true,
          linkedUid: uid,
          createdCharacterId,
          createdCharacterName: characterName,
          intakeData,
          answers: cleanAnswers,
          selectedWordIds: affinity.selectedWordIds,
          scores: affinity.scores,
          ranking: affinity.ranking,
          wordHits: affinity.wordHits,
          wordPositions: affinity.wordPositions,
          matchedPairs: affinity.matchedPairs,
          submittedAt: nowIso,
        });

        auditLog.push(
          makeAudit('slot_submitted', `Vaga ${slotCode} respondeu e aguarda designação.`, {
            slotCode,
          }),
        );

        const allSlotsList = activeSlots(slots);
        const allSubmitted =
          allSlotsList.length > 0 && allSlotsList.every((s) => s.status === 'submitted');

        if (session.autoResolve && allSubmitted) {
          const batchInput = allSlotsList.map((s) => ({
            slotCode: s.slotCode,
            scores: s.scores,
            wordHits: s.wordHits,
            wordPositions: s.wordPositions,
            selectedWordIds: s.selectedWordIds,
          }));
          const batchResult = resolveBatchAssignments(batchInput, template);
          const usedSheets = new Set();

          for (const [sc, assigned] of Object.entries(batchResult.assignments)) {
            usedSheets.add(assigned.sheetId);
            slots[sc] = stripUndefined({
              ...slots[sc],
              status: 'revealed',
              assignedSheetId: assigned.sheetId,
              affinityScore: assigned.affinityScore,
              isUnexpectedAssignment: assigned.isUnexpectedAssignment,
            });
          }
          // Quem acabou de enviar já está na tela do resultado; os outros recebem aviso.
          autoRevealed = Object.keys(batchResult.assignments).filter((sc) => sc !== slotCode);

          availablePool = template.sheets
            .map((s) => s.id)
            .filter((id) => !usedSheets.has(id));
          resolved = true;
          resolutionMetrics = batchResult.metrics;
          resolvedAt = FieldValue.serverTimestamp();

          auditLog.push(
            makeAudit(
              'batch_resolved',
              `Designação automática concluída (${batchInput.length} vagas, soma ${batchResult.metrics.totalScore.toFixed(4)}).`,
            ),
          );
          if (batchResult.tieBreakAudit) {
            auditLog.push(
              makeAudit('tie_break', batchResult.tieBreakAudit.reason, {
                details: batchResult.tieBreakAudit,
              }),
            );
          }
        }
      }

      const nextVersion = Number(session.version || 0) + 1;
      const updatePayload = stripUndefined({
        slots,
        availablePool,
        resolved,
        resolutionMetrics,
        resolvedAt,
        auditLog: auditLog.slice(-150),
        version: nextVersion,
        updatedAt: FieldValue.serverTimestamp(),
      });
      tx.update(sessionRef, updatePayload);

      return {
        ...session,
        ...updatePayload,
        slotCode,
        notifyWsId: wsId,
        autoRevealed,
      };
    }).catch((err) => rethrowAfterCodeMiss(db, request, err));

    if (updatedSession.autoRevealed.length > 0) {
      await notifyRevealed(updatedSession.notifyWsId, updatedSession, updatedSession.autoRevealed);
    }

    return buildPublicSlotPayload(updatedSession, updatedSession.slotCode);
  });

  /**
   * Salva campos de personalização pós-revelação definidos no modelo (flavorFields).
   */
  const oracleSaveFlavor = onCall({ region: REGION }, async (request) => {
    await assertActiveAuth(request);
    const { slotCode: rawCode, customFlavor } = request.data || {};
    const normalizedCode = normalizeSlotCode(rawCode);
    if (!normalizedCode || normalizedCode.length < 4 || normalizedCode.length > 32) {
      throw new HttpsError('invalid-argument', 'Código de vaga inválido.');
    }

    const db = getFirestore();
    await assertCodeAttemptsAllowed(db, request);
    const codeHash = hashToken(normalizedCode);

    const saved = await db.runTransaction(async (tx) => {
      const codeSnap = await tx.get(db.doc(`oracleCodes/${codeHash}`));
      if (!codeSnap.exists) {
        throw new HttpsError('not-found', 'Código de vaga não encontrado.', { reason: 'code-not-found' });
      }
      const { wsId, sessionId, slotCode } = codeSnap.data() || {};
      const sessionRef = db.doc(`workspaces/${wsId}/oracleSessions/${sessionId}`);
      const sessionSnap = await tx.get(sessionRef);
      if (!sessionSnap.exists) {
        throw new HttpsError('not-found', 'Sessão não encontrada.');
      }

      const session = sessionSnap.data() || {};
      const slots = { ...(session.slots || {}) };
      const slot = slots[slotCode];
      if (!slot || slot.status !== 'revealed') {
        throw new HttpsError('failed-precondition', 'A ficha desta vaga ainda não foi revelada.');
      }
      if (slot.linkedUid && request.auth?.uid && request.auth.uid !== slot.linkedUid) {
        throw new HttpsError('permission-denied', 'Esta vaga está vinculada a outro participante.');
      }

      const template = session.templateSnapshot || {};
      const sheet = (template.sheets || []).find((s) => s.id === slot.assignedSheetId);
      const allowedKeys = (sheet?.flavorFields || []).map((f) => f.id);
      const sanitized = cleanStringMap(customFlavor, allowedKeys, 1000);
      const merged = { ...(slot.customFlavor || {}), ...sanitized };

      slots[slotCode] = {
        ...slot,
        customFlavor: merged,
        flavorUpdatedAt: new Date().toISOString(),
      };

      tx.update(sessionRef, {
        slots,
        version: Number(session.version || 0) + 1,
        updatedAt: FieldValue.serverTimestamp(),
      });

      return merged;
    }).catch((err) => rethrowAfterCodeMiss(db, request, err));

    return { success: true, customFlavor: saved };
  });

  /**
   * Mestre dispara a designação em lote manualmente (completa ou parcial).
   */
  const oracleResolveSession = onCall({ region: REGION }, async (request) => {
    const { wsId, sessionId } = request.data || {};
    requireId(wsId, 'wsId');
    requireId(sessionId, 'sessionId');
    const access = await assertGm(request, wsId);

    const db = getFirestore();
    const sessionRef = db.doc(`workspaces/${wsId}/oracleSessions/${sessionId}`);

    const outcome = await db.runTransaction(async (tx) => {
      const snap = await tx.get(sessionRef);
      if (!snap.exists) {
        throw new HttpsError('not-found', 'Sessão não encontrada.');
      }
      const session = snap.data() || {};
      if (session.campaignId && !accessCoversCampaign(access, session.campaignId)) {
        throw new HttpsError('permission-denied', 'Sem permissão para esta sessão.');
      }
      if (!session.campaignId && access.role !== 'owner') {
        throw new HttpsError('permission-denied', 'Apenas o dono da pasta pode gerenciar sessões globais.');
      }
      if (session.mode !== 'batch') {
        throw new HttpsError('failed-precondition', 'Apenas sessões em lote utilizam designação manual.');
      }
      if (session.resolved) {
        throw new HttpsError('failed-precondition', 'Esta sessão já foi designada.');
      }

      const slots = { ...(session.slots || {}) };
      const submittedSlots = Object.values(slots).filter((s) => s.status === 'submitted');
      if (submittedSlots.length === 0) {
        throw new HttpsError('failed-precondition', 'Nenhuma vaga foi preenchida ainda.');
      }

      const template = session.templateSnapshot;
      const batchInput = submittedSlots.map((s) => ({
        slotCode: s.slotCode,
        scores: s.scores,
        wordHits: s.wordHits,
        wordPositions: s.wordPositions,
        selectedWordIds: s.selectedWordIds,
      }));
      const batchResult = resolveBatchAssignments(batchInput, template);
      const usedSheets = new Set();

      for (const [sc, assigned] of Object.entries(batchResult.assignments)) {
        usedSheets.add(assigned.sheetId);
        slots[sc] = stripUndefined({
          ...slots[sc],
          status: 'revealed',
          assignedSheetId: assigned.sheetId,
          affinityScore: assigned.affinityScore,
          isUnexpectedAssignment: assigned.isUnexpectedAssignment,
        });
      }

      const availablePool = template.sheets
        .map((s) => s.id)
        .filter((id) => !usedSheets.has(id));

      const auditLog = Array.isArray(session.auditLog) ? [...session.auditLog] : [];
      auditLog.push(
        makeAudit(
          'batch_resolved',
          `Designação disparada pelo mestre (${batchInput.length} vagas, soma ${batchResult.metrics.totalScore.toFixed(4)}).`,
          { actorUid: request.auth.uid },
        ),
      );
      if (batchResult.tieBreakAudit) {
        auditLog.push(
          makeAudit('tie_break', batchResult.tieBreakAudit.reason, {
            actorUid: request.auth.uid,
            details: batchResult.tieBreakAudit,
          }),
        );
      }

      tx.update(
        sessionRef,
        stripUndefined({
          slots,
          availablePool,
          resolved: true,
          resolvedAt: FieldValue.serverTimestamp(),
          resolutionMetrics: batchResult.metrics,
          auditLog: auditLog.slice(-150),
          version: Number(session.version || 0) + 1,
          updatedAt: FieldValue.serverTimestamp(),
        }),
      );

      return {
        metrics: batchResult.metrics,
        tieBreakAudit: batchResult.tieBreakAudit,
        campaignId: session.campaignId || null,
        notifySession: { ...session, slots },
        revealedCodes: Object.keys(batchResult.assignments),
      };
    });

    await notifyRevealed(wsId, outcome.notifySession, outcome.revealedCodes);

    await workspaceLog(wsId, {
      category: 'admin',
      action: 'oracle_session_resolved',
      campaignId: outcome.campaignId,
      actorUid: request.auth.uid,
      details: { sessionId, metrics: outcome.metrics },
    });

    return {
      success: true,
      metrics: outcome.metrics,
      tieBreakAudit: outcome.tieBreakAudit,
    };
  });

  /**
   * Mestre reseta uma vaga específica para pending.
   */
  const oracleResetSlot = onCall({ region: REGION }, async (request) => {
    const { wsId, sessionId, slotCode: rawCode } = request.data || {};
    requireId(wsId, 'wsId');
    requireId(sessionId, 'sessionId');
    const slotCode = normalizeSlotCode(rawCode);
    if (!slotCode) {
      throw new HttpsError('invalid-argument', 'slotCode inválido.');
    }

    const access = await assertGm(request, wsId);
    const db = getFirestore();
    const sessionRef = db.doc(`workspaces/${wsId}/oracleSessions/${sessionId}`);

    await db.runTransaction(async (tx) => {
      const snap = await tx.get(sessionRef);
      if (!snap.exists) throw new HttpsError('not-found', 'Sessão não encontrada.');
      const session = snap.data() || {};
      if (session.campaignId && !accessCoversCampaign(access, session.campaignId)) {
        throw new HttpsError('permission-denied', 'Sem permissão para esta sessão.');
      }
      if (!session.campaignId && access.role !== 'owner') {
        throw new HttpsError('permission-denied', 'Apenas o dono da pasta pode gerenciar sessões globais.');
      }

      const slots = { ...(session.slots || {}) };
      const target = slots[slotCode];
      if (!target) throw new HttpsError('not-found', 'Vaga não encontrada.');

      if (session.mode === 'batch' && session.resolved) {
        throw new HttpsError(
          'failed-precondition',
          'Sessão em lote já designada não permite reset individual.',
        );
      }

      let availablePool = Array.isArray(session.availablePool) ? [...session.availablePool] : [];
      if (target.assignedSheetId && !availablePool.includes(target.assignedSheetId)) {
        availablePool.push(target.assignedSheetId);
      }

      // O reset nunca apaga respostas: a tentativa anterior vai para previousAttempts.
      const previousAttempts = Array.isArray(target.previousAttempts) ? [...target.previousAttempts] : [];
      if (hasAnswers(target)) {
        previousAttempts.push(
          snapshotAttempt(target, { archivedAt: new Date().toISOString(), archivedBy: request.auth.uid, archivedReason: 'reset' }),
        );
      }
      slots[slotCode] = {
        ...createEmptySlot(slotCode, target.label),
        ...(previousAttempts.length ? { previousAttempts: previousAttempts.slice(-MAX_PREVIOUS_ATTEMPTS) } : {}),
        ...(Array.isArray(target.disqualificationHistory)
          ? { disqualificationHistory: target.disqualificationHistory }
          : {}),
      };

      const auditLog = Array.isArray(session.auditLog) ? [...session.auditLog] : [];
      auditLog.push(
        makeAudit('slot_reset', `Vaga ${slotCode} resetada pelo mestre.`, {
          slotCode,
          actorUid: request.auth.uid,
        }),
      );

      tx.update(
        sessionRef,
        stripUndefined({
          slots,
          availablePool,
          auditLog: auditLog.slice(-150),
          version: Number(session.version || 0) + 1,
          updatedAt: FieldValue.serverTimestamp(),
        }),
      );
    });

    return { success: true };
  });

  /**
   * Mestre adiciona uma nova vaga (enquanto não exceder o total de fichas).
   */
  const oracleAddSlot = onCall({ region: REGION }, async (request) => {
    const { wsId, sessionId, label = '' } = request.data || {};
    requireId(wsId, 'wsId');
    requireId(sessionId, 'sessionId');
    const access = await assertGm(request, wsId);

    const db = getFirestore();
    const sessionRef = db.doc(`workspaces/${wsId}/oracleSessions/${sessionId}`);
    const preSnap = await sessionRef.get();
    if (!preSnap.exists) throw new HttpsError('not-found', 'Sessão não encontrada.');
    const preSession = preSnap.data() || {};
    if (preSession.campaignId && !accessCoversCampaign(access, preSession.campaignId)) {
      throw new HttpsError('permission-denied', 'Sem permissão para esta sessão.');
    }
    if (!preSession.campaignId && access.role !== 'owner') {
      throw new HttpsError('permission-denied', 'Apenas o dono da pasta pode gerenciar sessões globais.');
    }
    if (preSession.mode === 'batch' && preSession.resolved) {
      throw new HttpsError(
        'failed-precondition',
        'Não é possível adicionar vagas a uma sessão em lote já designada.',
      );
    }

    const prefix = sanitizePrefix(preSession.codePrefix || preSession.templateSnapshot?.codePrefix);
    const existingCodes = new Set(Object.keys(preSession.slots || {}));
    const [{ code: newCode, codeHash }] = await allocateUniqueSlotCodes(db, prefix, 1, existingCodes);

    await db.runTransaction(async (tx) => {
      const snap = await tx.get(sessionRef);
      if (!snap.exists) throw new HttpsError('not-found', 'Sessão não encontrada.');
      const session = snap.data() || {};
      if (session.mode === 'batch' && session.resolved) {
        throw new HttpsError(
          'failed-precondition',
          'Não é possível adicionar vagas a uma sessão em lote já designada.',
        );
      }
      const slots = { ...(session.slots || {}) };
      const maxSlots = session.templateSnapshot?.sheets?.length || 0;

      if (activeSlots(slots).length >= maxSlots) {
        throw new HttpsError(
          'failed-precondition',
          `Limite máximo de ${maxSlots} vagas atingido (1 ficha única por jogador).`,
        );
      }

      slots[newCode] = createEmptySlot(newCode, label);
      const auditLog = Array.isArray(session.auditLog) ? [...session.auditLog] : [];
      auditLog.push(
        makeAudit('slot_added', `Vaga ${newCode} adicionada à sessão.`, {
          slotCode: newCode,
          actorUid: request.auth.uid,
        }),
      );

      tx.update(
        sessionRef,
        stripUndefined({
          slots,
          maxPlayers: activeSlots(slots).length,
          auditLog: auditLog.slice(-150),
          version: Number(session.version || 0) + 1,
          updatedAt: FieldValue.serverTimestamp(),
        }),
      );
      tx.set(db.doc(`oracleCodes/${codeHash}`), {
        wsId,
        sessionId,
        slotCode: newCode,
        createdAt: FieldValue.serverTimestamp(),
      });
    });

    return { success: true, slotCode: newCode };
  });

  function assertSessionAccess(access, session) {
    if (session.campaignId && !accessCoversCampaign(access, session.campaignId)) {
      throw new HttpsError('permission-denied', 'Sem permissão para esta sessão.');
    }
    if (!session.campaignId && access.role !== 'owner') {
      throw new HttpsError('permission-denied', 'Apenas o dono da pasta pode gerenciar sessões globais.');
    }
  }

  function readSlotRequest(request) {
    const { wsId, sessionId, slotCode: rawCode } = request.data || {};
    requireId(wsId, 'wsId');
    requireId(sessionId, 'sessionId');
    const slotCode = normalizeSlotCode(rawCode);
    if (!slotCode) {
      throw new HttpsError('invalid-argument', 'slotCode inválido.');
    }
    return { wsId, sessionId, slotCode };
  }

  /**
   * Mestre desqualifica uma vaga. Todas as respostas ficam guardadas na vaga; a ficha
   * designada volta ao pool, o código para de abrir o questionário e o agente criado
   * pela vaga é arquivado (sem apagar progresso). Reversível com oracleReinstateSlot.
   */
  const oracleDisqualifySlot = onCall({ region: REGION }, async (request) => {
    const { wsId, sessionId, slotCode } = readSlotRequest(request);
    const rawReason = request.data?.reason;
    const reason = typeof rawReason === 'string' ? rawReason.trim().slice(0, 500) : '';
    const access = await assertGm(request, wsId);
    const db = getFirestore();
    const sessionRef = db.doc(`workspaces/${wsId}/oracleSessions/${sessionId}`);

    const outcome = await db.runTransaction(async (tx) => {
      const snap = await tx.get(sessionRef);
      if (!snap.exists) throw new HttpsError('not-found', 'Sessão não encontrada.');
      const session = snap.data() || {};
      assertSessionAccess(access, session);

      const slots = { ...(session.slots || {}) };
      const target = slots[slotCode];
      if (!target) throw new HttpsError('not-found', 'Vaga não encontrada.');
      if (target.status === 'disqualified') {
        throw new HttpsError('failed-precondition', 'Esta vaga já está desqualificada.');
      }

      let charRef = null;
      if (isId(target.linkedUid) && isId(target.createdCharacterId)) {
        const ref = db.doc(`users/${target.linkedUid}/characters/${target.createdCharacterId}`);
        const charSnap = await tx.get(ref);
        if (charSnap.exists && charSnap.data()?.workspaceId === wsId && !charSnap.data()?.archived) {
          charRef = ref;
        }
      }

      const template = session.templateSnapshot || {};
      const previousSheetId = target.assignedSheetId || null;
      const availablePool = Array.isArray(session.availablePool) ? [...session.availablePool] : [];
      if (previousSheetId && !availablePool.includes(previousSheetId)) {
        availablePool.push(previousSheetId);
      }

      const nowIso = new Date().toISOString();
      slots[slotCode] = stripUndefined({
        ...target,
        status: 'disqualified',
        locked: true,
        assignedSheetId: null,
        disqualification: {
          at: nowIso,
          byUid: request.auth.uid,
          reason: reason || null,
          previousStatus: target.status || 'pending',
          previousSheetId,
          previousAffinityScore: target.affinityScore ?? null,
          previousIsUnexpected: Boolean(target.isUnexpectedAssignment),
          characterArchived: Boolean(charRef),
        },
      });

      const auditLog = Array.isArray(session.auditLog) ? [...session.auditLog] : [];
      auditLog.push(
        makeAudit(
          'slot_disqualified',
          `Vaga ${slotCode} desqualificada pelo mestre${reason ? `: ${reason}` : '.'}`,
          { slotCode, actorUid: request.auth.uid },
        ),
      );

      const update = {
        slots,
        availablePool,
        auditLog: auditLog.slice(-150),
        version: Number(session.version || 0) + 1,
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (session.mode === 'batch' && session.resolved) {
        update.resolutionMetrics = computeRevealedMetrics(slots, template);
      }
      tx.update(sessionRef, stripUndefined(update));
      if (charRef) {
        tx.set(charRef, { archived: true, oracleDisqualified: true }, { merge: true });
      }

      return { campaignId: session.campaignId || null, characterArchived: Boolean(charRef) };
    });

    await workspaceLog(wsId, {
      category: 'admin',
      action: 'oracle_slot_disqualified',
      campaignId: outcome.campaignId,
      actorUid: request.auth.uid,
      details: { sessionId, slotCode },
    });

    return { success: true, characterArchived: outcome.characterArchived };
  });

  /**
   * Mestre desfaz a desqualificação. Vaga sem respostas volta a ficar aberta; vaga
   * respondida volta à fila do lote ou recebe de novo a ficha anterior (ou outra livre).
   */
  const oracleReinstateSlot = onCall({ region: REGION }, async (request) => {
    const { wsId, sessionId, slotCode } = readSlotRequest(request);
    const access = await assertGm(request, wsId);
    const db = getFirestore();
    const sessionRef = db.doc(`workspaces/${wsId}/oracleSessions/${sessionId}`);

    const outcome = await db.runTransaction(async (tx) => {
      const snap = await tx.get(sessionRef);
      if (!snap.exists) throw new HttpsError('not-found', 'Sessão não encontrada.');
      const session = snap.data() || {};
      assertSessionAccess(access, session);

      const slots = { ...(session.slots || {}) };
      const target = slots[slotCode];
      if (!target) throw new HttpsError('not-found', 'Vaga não encontrada.');
      if (target.status !== 'disqualified') {
        throw new HttpsError('failed-precondition', 'Esta vaga não está desqualificada.');
      }
      const disq = target.disqualification || {};
      const template = session.templateSnapshot || {};
      const maxSlots = Array.isArray(template.sheets) ? template.sheets.length : 0;
      if (activeSlots(slots).length >= maxSlots) {
        throw new HttpsError(
          'failed-precondition',
          `A sessão já tem ${maxSlots} vagas ativas (1 ficha por jogador). Desqualifique ou reset outra antes.`,
        );
      }

      let charRef = null;
      if (disq.characterArchived && isId(target.linkedUid) && isId(target.createdCharacterId)) {
        const ref = db.doc(`users/${target.linkedUid}/characters/${target.createdCharacterId}`);
        const charSnap = await tx.get(ref);
        if (charSnap.exists && charSnap.data()?.oracleDisqualified) charRef = ref;
      }

      let availablePool = Array.isArray(session.availablePool) ? [...session.availablePool] : [];
      const restored = { ...target };
      const auditLog = Array.isArray(session.auditLog) ? [...session.auditLog] : [];
      const wasAnswered = Boolean(target.submittedAt) && disq.previousStatus !== 'pending';

      if (!wasAnswered) {
        restored.status = 'pending';
        restored.locked = false;
      } else if (session.mode === 'batch' && !session.resolved) {
        restored.status = 'submitted';
        restored.locked = true;
      } else if (disq.previousSheetId && availablePool.includes(disq.previousSheetId)) {
        availablePool = availablePool.filter((id) => id !== disq.previousSheetId);
        restored.status = 'revealed';
        restored.locked = true;
        restored.assignedSheetId = disq.previousSheetId;
        restored.affinityScore = disq.previousAffinityScore ?? target.affinityScore ?? null;
        restored.isUnexpectedAssignment = Boolean(disq.previousIsUnexpected);
      } else {
        let pick;
        try {
          pick = resolveInstantAssignment(
            {
              slotCode,
              scores: target.scores,
              wordHits: target.wordHits,
              wordPositions: target.wordPositions,
              selectedWordIds: target.selectedWordIds,
            },
            availablePool,
            template,
          );
        } catch (err) {
          throw new HttpsError('failed-precondition', err.message || 'Não há ficha livre para esta vaga.');
        }
        availablePool = pick.remainingPool;
        restored.status = 'revealed';
        restored.locked = true;
        restored.assignedSheetId = pick.sheetId;
        restored.affinityScore = pick.affinityScore;
        restored.isUnexpectedAssignment = pick.isUnexpectedAssignment;
        if (pick.tieBreakAudit) {
          auditLog.push(
            makeAudit('tie_break', `Desempate em ${slotCode}: ${pick.tieBreakAudit.reason}`, {
              slotCode,
              details: pick.tieBreakAudit,
            }),
          );
        }
      }

      const history = Array.isArray(target.disqualificationHistory) ? [...target.disqualificationHistory] : [];
      history.push({ ...disq, reinstatedAt: new Date().toISOString(), reinstatedBy: request.auth.uid });
      restored.disqualification = null;
      restored.disqualificationHistory = history.slice(-MAX_PREVIOUS_ATTEMPTS);
      slots[slotCode] = stripUndefined(restored);

      const sheetName = restored.assignedSheetId
        ? (template.sheets || []).find((s) => s.id === restored.assignedSheetId)?.name || restored.assignedSheetId
        : null;
      auditLog.push(
        makeAudit(
          'slot_reinstated',
          `Vaga ${slotCode} readmitida pelo mestre${sheetName ? ` com "${sheetName}"` : ''}.`,
          { slotCode, actorUid: request.auth.uid },
        ),
      );

      const update = {
        slots,
        availablePool,
        auditLog: auditLog.slice(-150),
        version: Number(session.version || 0) + 1,
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (session.mode === 'batch' && session.resolved) {
        update.resolutionMetrics = computeRevealedMetrics(slots, template);
      }
      tx.update(sessionRef, stripUndefined(update));
      if (charRef) {
        tx.set(charRef, { archived: false, oracleDisqualified: FieldValue.delete() }, { merge: true });
      }

      return {
        campaignId: session.campaignId || null,
        status: restored.status,
        notifySession: { ...session, slots },
      };
    });

    if (outcome.status === 'revealed') {
      await notifyRevealed(wsId, outcome.notifySession, [slotCode]);
    }

    await workspaceLog(wsId, {
      category: 'admin',
      action: 'oracle_slot_reinstated',
      campaignId: outcome.campaignId,
      actorUid: request.auth.uid,
      details: { sessionId, slotCode },
    });

    return { success: true, status: outcome.status };
  });

  /**
   * Mestre exclui sessão e limpa todos os hashes de código em oracleCodes/ de forma transacional.
   */
  const oracleDeleteSession = onCall({ region: REGION }, async (request) => {
    const { wsId, sessionId } = request.data || {};
    requireId(wsId, 'wsId');
    requireId(sessionId, 'sessionId');
    const access = await assertGm(request, wsId);

    const db = getFirestore();
    const sessionRef = db.doc(`workspaces/${wsId}/oracleSessions/${sessionId}`);

    await db.runTransaction(async (tx) => {
      const snap = await tx.get(sessionRef);
      if (!snap.exists) {
        return;
      }
      const session = snap.data() || {};
      if (session.campaignId && !accessCoversCampaign(access, session.campaignId)) {
        throw new HttpsError('permission-denied', 'Sem permissão para excluir esta sessão.');
      }
      if (!session.campaignId && access.role !== 'owner') {
        throw new HttpsError('permission-denied', 'Apenas o dono da pasta pode excluir sessões globais.');
      }

      for (const slotCode of Object.keys(session.slots || {})) {
        tx.delete(db.doc(`oracleCodes/${hashToken(normalizeSlotCode(slotCode))}`));
      }
      tx.delete(sessionRef);
    });

    return { success: true };
  });

  return {
    oracleCreateSession,
    oracleGetSlot,
    oracleSubmitSlot,
    oracleSaveFlavor,
    oracleResolveSession,
    oracleResetSlot,
    oracleAddSlot,
    oracleDisqualifySlot,
    oracleReinstateSlot,
    oracleDeleteSession,
  };
}

module.exports = { createOracleFunctions };
