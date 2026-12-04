// Exclusão da conta pelo próprio usuário (App Store, diretriz 5.1.1(v); LGPD, art. 18).
const { HttpsError } = require('firebase-functions/v2/https');
const { getAuth } = require('firebase-admin/auth');
const { getFirestore, FieldValue, Timestamp } = require('firebase-admin/firestore');
const { getStorage } = require('firebase-admin/storage');
const { requestAnalyticsUserDeletion } = require('./analyticsDeletion');

/** Login com mais de 5 minutos não serve: o app reautentica antes de chamar. */
const RECENT_LOGIN_SECONDS = 5 * 60;
/** Registro de aceite dos termos guardado por 5 anos após o encerramento (Política, seção 6). */
const LEGAL_RETENTION_YEARS = 5;
/** Marca que substitui o uid nos registros que ficam nas pastas de outros mestres. */
const DELETED_USER = 'deleted-user';

let authFactory = getAuth;
let storageFactory = getStorage;

/** Os testes do emulador só sobem o Firestore: Auth e Storage são injetados. */
function setAccountDepsForTests({ auth, storage } = {}) {
  authFactory = auth || getAuth;
  storageFactory = storage || getStorage;
}

function assertRecentLogin(request) {
  const authTime = Number(request.auth?.token?.auth_time);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(authTime) || now - authTime > RECENT_LOGIN_SECONDS) {
    throw new HttpsError('failed-precondition', 'Confirme sua identidade de novo para excluir a conta.', {
      reason: 'requires-recent-login',
    });
  }
}

/**
 * Dono de pasta com jogadores ou co-mestres não exclui a conta: apagar a pasta tiraria
 * a mesa de outras pessoas. Ele precisa removê-los antes (Mesa → Agentes & Contas).
 */
async function assertNoSharedWorkspace(db, uid) {
  const [players, members] = await Promise.all([
    db.collection(`workspaces/${uid}/players`).limit(1).get(),
    db.collection(`workspaces/${uid}/members`).limit(1).get(),
  ]);
  if (!players.empty || !members.empty) {
    const [playerCount, memberCount] = await Promise.all([
      db.collection(`workspaces/${uid}/players`).count().get(),
      db.collection(`workspaces/${uid}/members`).count().get(),
    ]);
    throw new HttpsError(
      'failed-precondition',
      'Sua pasta ainda tem jogadores ou co-mestres. Remova todos antes de excluir a conta.',
      {
        reason: 'workspace-has-members',
        players: playerCount.data().count,
        coGms: memberCount.data().count,
      },
    );
  }
}

/** Copia o histórico de aceites para legalArchive/{uid}, que só Functions leem. */
async function archiveLegalAcceptances(db, uid, email) {
  const history = await db.collection(`users/${uid}/legalAcceptances`).get();
  if (history.empty) return 0;
  const archiveRef = db.doc(`legalArchive/${uid}`);
  const purgeAfter = new Date();
  purgeAfter.setFullYear(purgeAfter.getFullYear() + LEGAL_RETENTION_YEARS);
  const writer = db.bulkWriter();
  writer.set(archiveRef, {
    uid,
    email: email || null,
    accountDeletedAt: FieldValue.serverTimestamp(),
    purgeAfter: Timestamp.fromDate(purgeAfter),
  });
  history.forEach((doc) => writer.set(archiveRef.collection('acceptances').doc(doc.id), doc.data()));
  await writer.close();
  return history.size;
}

/** Atualiza em lotes de até 400 escritas os documentos de uma consulta. */
async function patchQuery(db, query, patch) {
  const snap = await query.get();
  for (let i = 0; i < snap.docs.length; i += 400) {
    const batch = db.batch();
    snap.docs.slice(i, i + 400).forEach((d) => batch.update(d.ref, patch));
    await batch.commit();
  }
  return snap.size;
}

/**
 * Registros que pertencem à mesa de outro mestre continuam lá, sem identificar a
 * pessoa: eventos de reprodução e log trocam uid, agente e nome pela marca
 * DELETED_USER, e as vagas do Oráculo perdem o vínculo e os dados de inscrição.
 */
async function anonymizeInWorkspace(db, wsId, uid) {
  const ws = db.doc(`workspaces/${wsId}`);
  const [playEvents, logs] = await Promise.all([
    patchQuery(db, ws.collection('playEvents').where('uid', '==', uid), { uid: DELETED_USER, characterId: DELETED_USER }),
    patchQuery(db, ws.collection('activityLog').where('uid', '==', uid), {
      uid: DELETED_USER,
      characterId: DELETED_USER,
      username: DELETED_USER,
    }),
  ]);

  const sessions = await ws.collection('oracleSessions').get();
  let oracleSlots = 0;
  for (const session of sessions.docs) {
    const slots = session.data()?.slots || {};
    const patch = {};
    for (const [code, slot] of Object.entries(slots)) {
      if (slot?.linkedUid !== uid) continue;
      patch[`slots.${code}.linkedUid`] = null;
      patch[`slots.${code}.intakeData`] = FieldValue.delete();
      patch[`slots.${code}.linkedAccountDeleted`] = true;
      oracleSlots += 1;
    }
    if (Object.keys(patch).length > 0) await session.ref.update(patch);
  }
  return { playEvents, logs, oracleSlots };
}

/** Tira o uid das mesas de outros mestres: roster, esquadrões, co-mestria e registros. */
async function leaveOtherWorkspaces(db, uid) {
  const memberships = await db.collection(`users/${uid}/memberships`).get();
  const wsIds = memberships.docs.map((m) => m.id).filter((wsId) => wsId !== uid);
  await Promise.all(wsIds.map(async (wsId) => {
    const groups = await db.collection(`workspaces/${wsId}/groups`).where('memberUids', 'array-contains', uid).get();
    const batch = db.batch();
    groups.forEach((g) => {
      const data = g.data() || {};
      const slots = (Array.isArray(data.characterSlots) ? data.characterSlots : []).filter((s) => s?.uid !== uid);
      // syncGroup recalcula memberUids a partir das vagas.
      batch.update(g.ref, { characterSlots: slots, memberUids: FieldValue.arrayRemove(uid), updatedAt: FieldValue.serverTimestamp() });
    });
    batch.delete(db.doc(`workspaces/${wsId}/players/${uid}`));
    batch.delete(db.doc(`workspaces/${wsId}/members/${uid}`));
    await batch.commit();
    try {
      await anonymizeInWorkspace(db, wsId, uid);
    } catch (err) {
      console.error('[deleteMyAccount] anonimização falhou na pasta:', wsId, err);
    }
    try {
      await db.collection(`workspaces/${wsId}/activityLog`).add({
        type: 'admin',
        source: 'system',
        category: 'account_deleted',
        campaignId: null,
        uid: DELETED_USER,
        message: 'Um participante excluiu a conta',
        timestamp: new Date(),
      });
    } catch (err) {
      console.error('[deleteMyAccount] log da pasta falhou:', wsId, err);
    }
  }));
  return wsIds.length;
}

/** Pasta própria sem outras pessoas: some junto com convites e códigos do Oráculo. */
async function deleteOwnWorkspace(db, uid) {
  const wsRef = db.doc(`workspaces/${uid}`);
  const [invites, oracleCodes] = await Promise.all([
    db.collection('invites').where('wsId', '==', uid).get(),
    db.collection('oracleCodes').where('wsId', '==', uid).get(),
  ]);
  const writer = db.bulkWriter();
  invites.forEach((d) => writer.delete(d.ref));
  oracleCodes.forEach((d) => writer.delete(d.ref));
  await writer.close();
  await db.recursiveDelete(wsRef);
}

async function deleteStoragePrefix(prefix) {
  try {
    await storageFactory().bucket().deleteFiles({ prefix, force: true });
  } catch (err) {
    // Arquivo órfão no Storage não deve impedir a exclusão da conta.
    console.error('[deleteMyAccount] falha ao apagar arquivos:', prefix, err);
  }
}

/**
 * Apaga users/{uid} (agentes com intel, conquistas e stats, aparelhos, índice de
 * pastas), tira o uid das mesas de outros mestres, apaga a pasta própria quando
 * ela não tem jogadores, guarda o histórico de aceites e por fim a conta do Auth.
 */
async function deleteMyAccount(request) {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Autenticação necessária.');
  }
  const uid = request.auth.uid;
  if (request.data?.confirm !== true) {
    throw new HttpsError('invalid-argument', 'Confirmação de exclusão ausente.');
  }
  assertRecentLogin(request);

  const db = getFirestore();
  await assertNoSharedWorkspace(db, uid);

  const userRef = db.doc(`users/${uid}`);
  const userSnap = await userRef.get();
  const email = request.auth.token?.email || (userSnap.exists ? userSnap.data()?.email : null) || null;

  // A denúncia continua para análise, sem dizer quem a fez.
  await patchQuery(db, db.collection('reports').where('reporterUid', '==', uid), { reporterUid: DELETED_USER });
  const archived = await archiveLegalAcceptances(db, uid, email);
  const leftWorkspaces = await leaveOtherWorkspaces(db, uid);
  const ownWorkspace = await db.doc(`workspaces/${uid}`).get();
  if (ownWorkspace.exists) await deleteOwnWorkspace(db, uid);
  await db.recursiveDelete(userRef);
  await db.doc(`dataExports/${uid}`).delete().catch(() => undefined);

  await Promise.all([
    deleteStoragePrefix(`profilePhotos/${uid}/`),
    ownWorkspace.exists ? deleteStoragePrefix(`workspaces/${uid}/`) : Promise.resolve(),
  ]);

  const analytics = await requestAnalyticsUserDeletion(uid);

  try {
    await db.collection('platformLog').add({
      timestamp: new Date(),
      category: 'account_deleted',
      uid,
      metadata: { leftWorkspaces, ownWorkspace: ownWorkspace.exists, legalArchived: archived, analytics },
    });
  } catch (err) {
    console.error('[deleteMyAccount] platformLog falhou:', err);
  }

  try {
    await authFactory().deleteUser(uid);
  } catch (err) {
    if (err?.code !== 'auth/user-not-found') {
      console.error('[deleteMyAccount] falha ao apagar a conta do Auth:', uid, err);
      throw new HttpsError('internal', 'Os dados foram apagados, mas a conta de login não. Tente de novo.');
    }
  }
  return { success: true, leftWorkspaces, deletedWorkspace: ownWorkspace.exists };
}

module.exports = { deleteMyAccount, setAccountDepsForTests, RECENT_LOGIN_SECONDS, DELETED_USER };
