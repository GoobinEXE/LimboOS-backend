/**
 * Junção de duas contas da mesma pessoa (por exemplo, a conta antiga do "ID de agente"
 * e uma conta criada depois com o Google). A conta em que a pessoa está logada (destino)
 * fica; a outra (origem) entrega agentes, progresso, vagas nas mesas e o login do
 * Google/Apple, e depois é apagada.
 *
 * Prova de posse: o cliente entra na conta de origem numa instância separada do Auth e
 * manda o ID token dela. As duas sessões precisam ser recentes, porque a junção pode
 * trocar o e-mail de login do destino pelo da origem.
 *
 * O e-mail de login nunca muda aqui. As duas contas precisam ter o e-mail confirmado
 * (ou ser contas antigas, de e-mail interno). Quando a conta que fica ainda é antiga, a
 * resposta sugere o e-mail da outra, e o cliente manda o link de confirmação para ele
 * (verifyBeforeUpdateEmail): o login só troca quando a pessoa clica no e-mail.
 *
 * Ordem pensada para não perder nada: tudo é copiado para o destino antes de qualquer
 * exclusão; a conta de origem do Auth é a última coisa apagada, e só então o login
 * social dela é ligado ao destino (o mesmo Google não pode estar em duas contas).
 */
const { HttpsError } = require('firebase-functions/v2/https');
const { getAuth } = require('firebase-admin/auth');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { assertVerifiedEmail } = require('./emailVerification');

const RECENT_LOGIN_SECONDS = 10 * 60;
const LEGACY_DOMAIN = '@limboos.local';
const SOCIAL_PROVIDERS = new Set(['google.com', 'apple.com']);
const CHARACTER_SUBCOLLECTIONS = ['intel', 'achievements', 'stats'];
/** Coleções que indicam uma pasta de mestre em uso (não dá para juntar a pasta em outra). */
const WORKSPACE_CONTENT = ['campaigns', 'players', 'members', 'mediaAssets', 'groups', 'oracleSessions'];

let authFactory = getAuth;

/** Os testes do emulador só sobem o Firestore: o Auth é injetado. */
function setMergeAuthForTests(auth) {
  authFactory = auth ? () => auth : getAuth;
}

function isLegacyEmail(email) {
  return typeof email === 'string' && email.toLowerCase().endsWith(LEGACY_DOMAIN);
}

function isRecent(authTime) {
  const t = Number(authTime);
  return Number.isFinite(t) && Math.floor(Date.now() / 1000) - t <= RECENT_LOGIN_SECONDS;
}

async function verifySource(token) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 8192) {
    throw new HttpsError('invalid-argument', 'Login da outra conta ausente.');
  }
  try {
    return await authFactory().verifyIdToken(token, true);
  } catch {
    throw new HttpsError('permission-denied', 'Não foi possível confirmar o login da outra conta. Entre nela de novo.', {
      reason: 'source-login-invalid',
    });
  }
}

async function workspaceInUse(db, uid) {
  const ws = db.doc(`workspaces/${uid}`);
  const snaps = await Promise.all(WORKSPACE_CONTENT.map((name) => ws.collection(name).limit(1).get()));
  return snaps.some((s) => !s.empty);
}

/** Escreve em lotes de até 400 operações. */
async function commitAll(db, ops) {
  for (let i = 0; i < ops.length; i += 400) {
    const batch = db.batch();
    ops.slice(i, i + 400).forEach((op) => op(batch));
    await batch.commit();
  }
}

async function summarize(db, sourceUid, sourceRecord) {
  const [chars, memberships, ownsWorkspace] = await Promise.all([
    db.collection(`users/${sourceUid}/characters`).get(),
    db.collection(`users/${sourceUid}/memberships`).get(),
    workspaceInUse(db, sourceUid),
  ]);
  return {
    email: sourceRecord.email || null,
    providers: sourceRecord.providerData.map((p) => p.providerId),
    characters: chars.docs.filter((d) => d.data()?.archived !== true).map((d) => d.data()?.codinome || d.id),
    tables: memberships.docs.filter((m) => m.id !== sourceUid).length,
    ownsWorkspace,
  };
}

/**
 * Move os agentes da origem para o destino. Um id que já existe no destino ganha um id
 * novo. As cópias levam movedFromUid, que impede os avisos push de "item novo".
 * Devolve, por pasta, o mapa id antigo → id novo (para as vagas dos esquadrões).
 */
async function moveCharacters(db, sourceUid, targetUid) {
  const chars = await db.collection(`users/${sourceUid}/characters`).get();
  const idMapByWs = new Map();
  for (const charDoc of chars.docs) {
    const data = charDoc.data() || {};
    const exists = (await db.doc(`users/${targetUid}/characters/${charDoc.id}`).get()).exists;
    const toRef = exists
      ? db.collection(`users/${targetUid}/characters`).doc()
      : db.doc(`users/${targetUid}/characters/${charDoc.id}`);
    const wsId = typeof data.workspaceId === 'string' ? data.workspaceId : null;
    if (wsId) {
      if (!idMapByWs.has(wsId)) idMapByWs.set(wsId, new Map());
      idMapByWs.get(wsId).set(charDoc.id, toRef.id);
    }
    const subs = await Promise.all(CHARACTER_SUBCOLLECTIONS.map((name) => charDoc.ref.collection(name).get()));
    const copies = [(b) => b.set(toRef, { ...data, movedFromUid: sourceUid })];
    subs.forEach((snap, i) => snap.docs.forEach((d) => {
      copies.push((b) => b.set(toRef.collection(CHARACTER_SUBCOLLECTIONS[i]).doc(d.id), { ...d.data(), movedFromUid: sourceUid }));
    }));
    await commitAll(db, copies);
    // Só apaga a origem depois que a cópia inteira foi gravada.
    const deletes = [];
    subs.forEach((snap) => snap.docs.forEach((d) => deletes.push((b) => b.delete(d.ref))));
    deletes.push((b) => b.delete(charDoc.ref));
    await commitAll(db, deletes);
  }
  return { moved: chars.size, idMapByWs };
}

/** Troca uid (e, se mudou, o id do agente) nos registros de uma pasta. */
async function rewriteWorkspaceRecords(db, wsId, sourceUid, targetUid, idMap) {
  const ws = db.doc(`workspaces/${wsId}`);
  const charId = (id) => (idMap && idMap.has(id) ? idMap.get(id) : id);
  const ops = [];

  const groups = await ws.collection('groups').where('memberUids', 'array-contains', sourceUid).get();
  groups.forEach((g) => {
    const data = g.data() || {};
    const slots = (Array.isArray(data.characterSlots) ? data.characterSlots : [])
      .map((s) => (s && s.uid === sourceUid ? { ...s, uid: targetUid, characterId: charId(s.characterId) } : s));
    // syncGroup recalcula memberUids a partir das vagas.
    ops.push((b) => b.update(g.ref, { characterSlots: slots, updatedAt: FieldValue.serverTimestamp() }));
  });

  const [playEvents, logs] = await Promise.all([
    ws.collection('playEvents').where('uid', '==', sourceUid).get(),
    ws.collection('activityLog').where('uid', '==', sourceUid).get(),
  ]);
  [...playEvents.docs, ...logs.docs].forEach((d) => {
    const patch = { uid: targetUid };
    const cid = d.data()?.characterId;
    if (typeof cid === 'string' && idMap?.has(cid)) patch.characterId = idMap.get(cid);
    ops.push((b) => b.update(d.ref, patch));
  });

  const sessions = await ws.collection('oracleSessions').get();
  sessions.forEach((session) => {
    const patch = {};
    Object.entries(session.data()?.slots || {}).forEach(([code, slot]) => {
      if (slot?.linkedUid === sourceUid) patch[`slots.${code}.linkedUid`] = targetUid;
    });
    if (Object.keys(patch).length > 0) ops.push((b) => b.update(session.ref, patch));
  });

  await commitAll(db, ops);
}

/** Vaga de jogador, co-mestria e índice de pastas passam da origem para o destino. */
async function moveMemberships(db, sourceUid, targetUid, idMapByWs, recomputeRoster) {
  const memberships = await db.collection(`users/${sourceUid}/memberships`).get();
  const wsIds = new Set(memberships.docs.map((m) => m.id));
  idMapByWs.forEach((_, wsId) => wsIds.add(wsId));
  wsIds.delete(sourceUid);

  for (const wsId of wsIds) {
    const membership = memberships.docs.find((m) => m.id === wsId)?.data() || null;
    const [playerSnap, memberSnap, targetPlayer] = await Promise.all([
      db.doc(`workspaces/${wsId}/players/${sourceUid}`).get(),
      db.doc(`workspaces/${wsId}/members/${sourceUid}`).get(),
      db.doc(`workspaces/${wsId}/players/${targetUid}`).get(),
    ]);
    const ops = [];
    if (playerSnap.exists) {
      const p = playerSnap.data() || {};
      const t = targetPlayer.exists ? targetPlayer.data() || {} : {};
      ops.push((b) => b.set(db.doc(`workspaces/${wsId}/players/${targetUid}`), {
        uid: targetUid,
        ...(t.notes ? {} : p.notes ? { notes: p.notes } : {}),
        ...(t.gmLabel ? {} : p.gmLabel ? { gmLabel: p.gmLabel } : {}),
        ...(targetPlayer.exists ? {} : { joinedAt: p.joinedAt || FieldValue.serverTimestamp() }),
      }, { merge: true }));
    }
    if (memberSnap.exists && wsId !== targetUid) {
      const m = memberSnap.data() || {};
      ops.push((b) => b.set(db.doc(`workspaces/${wsId}/members/${targetUid}`), {
        uid: targetUid,
        campaignIds: FieldValue.arrayUnion(...(Array.isArray(m.campaignIds) ? m.campaignIds : [])),
        ...(m.invitedBy ? { invitedBy: m.invitedBy } : {}),
        joinedAt: m.joinedAt || FieldValue.serverTimestamp(),
      }, { merge: true }));
    }
    if (wsId !== targetUid) {
      ops.push((b) => b.set(db.doc(`users/${targetUid}/memberships/${wsId}`), {
        wsId,
        ...(membership?.workspaceName ? { workspaceName: membership.workspaceName } : {}),
        ...(playerSnap.exists ? { isPlayer: true } : {}),
        ...(memberSnap.exists && Array.isArray(memberSnap.data()?.campaignIds)
          ? { cogmCampaignIds: FieldValue.arrayUnion(...memberSnap.data().campaignIds) }
          : {}),
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true }));
    }
    await commitAll(db, ops);
    await rewriteWorkspaceRecords(db, wsId, sourceUid, targetUid, idMapByWs.get(wsId));
    await commitAll(db, [
      (b) => b.delete(db.doc(`workspaces/${wsId}/players/${sourceUid}`)),
      (b) => b.delete(db.doc(`workspaces/${wsId}/members/${sourceUid}`)),
    ]);
    await recomputeRoster(wsId, targetUid);
  }
  return wsIds.size;
}

/** Aparelhos (push), bloqueios e histórico de aceites também passam para o destino. */
async function moveAccountExtras(db, sourceUid, targetUid) {
  const [devices, acceptances, blocks] = await Promise.all([
    db.collection(`users/${sourceUid}/devices`).get(),
    db.collection(`users/${sourceUid}/legalAcceptances`).get(),
    db.collection(`users/${sourceUid}/blocks`).get(),
  ]);
  const ops = [];
  devices.forEach((d) => ops.push((b) => b.set(db.doc(`users/${targetUid}/devices/${d.id}`), d.data(), { merge: true })));
  blocks.forEach((d) => {
    // A própria mesa não pode ficar bloqueada depois da junção.
    if (d.data()?.kind === 'table' && d.data()?.wsId === targetUid) return;
    ops.push((b) => b.set(db.doc(`users/${targetUid}/blocks/${d.id}`), d.data(), { merge: true }));
  });
  acceptances.forEach((d) => ops.push((b) => b.set(
    db.doc(`users/${targetUid}/legalAcceptances/merged-${sourceUid}-${d.id}`),
    { ...d.data(), mergedFromUid: sourceUid },
  )));
  await commitAll(db, ops);
}

/**
 * request.data: { sourceIdToken, confirm }. Sem confirm, só devolve o resumo da outra
 * conta (para a tela pedir a confirmação). recomputeRoster vem do index.js.
 */
function createMergeAccounts({ recomputeRoster }) {
  return async function mergeAccounts(request) {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Autenticação necessária.');
    }
    const targetUid = request.auth.uid;
    const db = getFirestore();
    const source = await verifySource(request.data?.sourceIdToken);
    const sourceUid = source.uid;
    assertVerifiedEmail(request.auth.token, 'target-email-unverified');
    assertVerifiedEmail(source, 'source-email-unverified');
    if (sourceUid === targetUid) {
      throw new HttpsError('invalid-argument', 'As duas contas são a mesma.', { reason: 'same-account' });
    }

    const auth = authFactory();
    const [sourceRecord, targetRecord, sourceProfile, targetProfile] = await Promise.all([
      auth.getUser(sourceUid),
      auth.getUser(targetUid),
      db.doc(`users/${sourceUid}`).get(),
      db.doc(`users/${targetUid}`).get(),
    ]);
    if (sourceProfile.data()?.suspended === true || targetProfile.data()?.suspended === true) {
      throw new HttpsError('permission-denied', 'Conta suspensa.');
    }

    const summary = await summarize(db, sourceUid, sourceRecord);
    if (request.data?.confirm !== true) return { preview: true, ...summary };

    if (!isRecent(request.auth.token?.auth_time) || !isRecent(source.auth_time)) {
      throw new HttpsError('failed-precondition', 'Confirme o login das duas contas de novo.', {
        reason: 'requires-recent-login',
      });
    }
    if (summary.ownsWorkspace) {
      throw new HttpsError('failed-precondition', 'A outra conta é dona de uma pasta de mestre em uso.', {
        reason: 'source-owns-workspace',
      });
    }

    const { moved, idMapByWs } = await moveCharacters(db, sourceUid, targetUid);
    const tables = await moveMemberships(db, sourceUid, targetUid, idMapByWs, recomputeRoster);
    await moveAccountExtras(db, sourceUid, targetUid);

    // Sugestão de e-mail para a conta antiga: o cliente envia o link de confirmação.
    const sourceEmail = (sourceRecord.email || '').toLowerCase();
    const suggestedEmail = sourceEmail && !isLegacyEmail(sourceEmail) && isLegacyEmail(targetRecord.email) ? sourceEmail : null;
    const socials = sourceRecord.providerData.filter((p) => SOCIAL_PROVIDERS.has(p.providerId));

    await db.recursiveDelete(db.doc(`users/${sourceUid}`));
    const sourceWorkspace = db.doc(`workspaces/${sourceUid}`);
    if ((await sourceWorkspace.get()).exists) await db.recursiveDelete(sourceWorkspace);
    await auth.deleteUser(sourceUid);

    const warnings = [];
    for (const p of socials) {
      try {
        await auth.updateUser(targetUid, {
          providerToLink: {
            providerId: p.providerId,
            uid: p.uid,
            ...(p.email ? { email: p.email } : {}),
            ...(p.displayName ? { displayName: p.displayName } : {}),
            ...(p.photoURL ? { photoURL: p.photoURL } : {}),
          },
        });
      } catch (err) {
        console.error('[mergeAccounts] falha ao ligar o provedor:', p.providerId, err);
        warnings.push(p.providerId);
      }
    }

    try {
      await db.collection('platformLog').add({
        timestamp: new Date(),
        category: 'accounts_merged',
        uid: targetUid,
        metadata: { sourceUid, characters: moved, tables, suggestedEmail: Boolean(suggestedEmail), linked: socials.map((p) => p.providerId), warnings },
      });
    } catch (err) {
      console.error('[mergeAccounts] platformLog falhou:', err);
    }
    return {
      success: true,
      characters: moved,
      tables,
      suggestedEmail,
      linked: socials.map((p) => p.providerId).filter((id) => !warnings.includes(id)),
      warnings,
    };
  };
}

module.exports = { createMergeAccounts, setMergeAuthForTests };
