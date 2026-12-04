// Exportação dos dados da conta pelo próprio usuário (LGPD, art. 18, II e V; art. 19).
// Junta, a partir do uid: a conta do Auth, users/{uid} com todas as subcoleções, o que
// as mesas de outros mestres guardam sobre a pessoa e, para quem é mestre, o conteúdo
// da própria pasta (sem os dados pessoais dos jogadores dela).
const { HttpsError } = require('firebase-functions/v2/https');
const { getAuth } = require('firebase-admin/auth');
const { getFirestore, Timestamp, DocumentReference, GeoPoint, FieldValue } = require('firebase-admin/firestore');
const { getStorage } = require('firebase-admin/storage');

/** Intervalo mínimo entre duas exportações da mesma conta. */
const EXPORT_COOLDOWN_MS = 5 * 60 * 1000;
/** Teto de documentos por coleção de registros (eventos, log) em cada mesa. */
const LOG_LIMIT = 2000;
/** Conteúdo da pasta própria que entra na exportação (roster, eventos e log ficam de fora). */
const OWN_WORKSPACE_COLLECTIONS = [
  'campaigns', 'groups', 'mediaAssets', 'mediaFolders', 'qrRedirects', 'achievementDefs',
  'npcContacts', 'npcDialogues', 'jukeboxTracks', 'oracleTemplates', 'config',
];
const SIGNED_URL_TTL_MS = 7 * 24 * 60 * 60 * 1000;

let authFactory = getAuth;
let storageFactory = getStorage;

/** Os testes do emulador só sobem o Firestore: Auth e Storage são injetados. */
function setExportDepsForTests({ auth, storage } = {}) {
  authFactory = auth || getAuth;
  storageFactory = storage || getStorage;
}

/** Converte valores do Firestore em JSON legível (datas em ISO, referências em caminho). */
function toPlain(value) {
  if (value === null || value === undefined) return value ?? null;
  if (value instanceof Timestamp) return value.toDate().toISOString();
  if (value instanceof Date) return value.toISOString();
  if (value instanceof DocumentReference) return value.path;
  if (value instanceof GeoPoint) return { latitude: value.latitude, longitude: value.longitude };
  if (value instanceof FieldValue) return null;
  if (Buffer.isBuffer(value)) return value.toString('base64');
  if (Array.isArray(value)) return value.map(toPlain);
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = toPlain(v);
    return out;
  }
  return value;
}

/** Token de push vira só o começo: identifica o aparelho sem servir para enviar nada. */
function redactDevice(data) {
  const plain = toPlain(data) || {};
  if (typeof plain.token === 'string') plain.token = `${plain.token.slice(0, 12)}…`;
  return plain;
}

/** Documento com as subcoleções, em árvore. */
async function dumpDoc(ref, transform = toPlain) {
  const snap = await ref.get();
  const node = { id: ref.id, path: ref.path, data: snap.exists ? transform(snap.data()) : null };
  const subs = await ref.listCollections();
  if (subs.length) {
    node.collections = {};
    for (const sub of subs) {
      const docs = await sub.listDocuments();
      const itemTransform = sub.id === 'devices' ? redactDevice : toPlain;
      node.collections[sub.id] = await Promise.all(docs.map((d) => dumpDoc(d, itemTransform)));
    }
  }
  return node;
}

function plainDocs(snap) {
  return snap.docs.map((d) => ({ id: d.id, ...toPlain(d.data()) }));
}

async function latest(query) {
  try {
    return plainDocs(await query.limit(LOG_LIMIT).get());
  } catch {
    return [];
  }
}

/** O que a mesa de outro mestre guarda sobre a pessoa. */
async function dumpForeignWorkspace(db, wsId, uid) {
  const ws = db.doc(`workspaces/${wsId}`);
  const [wsSnap, player, member, groups, playEvents, logs, sessions] = await Promise.all([
    ws.get(),
    ws.collection('players').doc(uid).get(),
    ws.collection('members').doc(uid).get(),
    ws.collection('groups').where('memberUids', 'array-contains', uid).get(),
    latest(ws.collection('playEvents').where('uid', '==', uid)),
    latest(ws.collection('activityLog').where('uid', '==', uid)),
    ws.collection('oracleSessions').get(),
  ]);
  const oracleSlots = [];
  sessions.forEach((s) => {
    const slots = s.data()?.slots || {};
    for (const [code, slot] of Object.entries(slots)) {
      if (slot?.linkedUid === uid) oracleSlots.push({ sessionId: s.id, sessionTitle: s.data()?.title || null, code, ...toPlain(slot) });
    }
  });
  return {
    workspaceId: wsId,
    workspaceName: wsSnap.data()?.name || null,
    roster: player.exists ? toPlain(player.data()) : null,
    coGm: member.exists ? toPlain(member.data()) : null,
    squads: groups.docs.map((g) => {
      const data = g.data() || {};
      const mySlots = (Array.isArray(data.characterSlots) ? data.characterSlots : []).filter((slot) => slot?.uid === uid);
      return { id: g.id, name: data.name || null, mySlots: toPlain(mySlots) };
    }),
    playEvents,
    activityLog: logs,
    oracleSlots,
  };
}

async function dumpOwnWorkspace(db, uid) {
  const ws = db.doc(`workspaces/${uid}`);
  const snap = await ws.get();
  if (!snap.exists) return null;
  const content = {};
  await Promise.all(OWN_WORKSPACE_COLLECTIONS.map(async (name) => {
    const docs = plainDocs(await ws.collection(name).get());
    // Vagas e membros dos esquadrões são dados dos jogadores, não do mestre.
    content[name] = name === 'groups'
      ? docs.map(({ characterSlots, memberUids, ...rest }) => rest)
      : docs;
  }));
  return { workspaceId: uid, data: toPlain(snap.data()), content };
}

async function listFiles(prefix) {
  try {
    const [files] = await storageFactory().bucket().getFiles({ prefix });
    return Promise.all(files.map(async (file) => {
      let url = null;
      try {
        [url] = await file.getSignedUrl({ action: 'read', expires: Date.now() + SIGNED_URL_TTL_MS });
      } catch {
        // Sem permissão de assinar URL: fica só o caminho e o tamanho.
      }
      return { path: file.name, size: Number(file.metadata?.size || 0), contentType: file.metadata?.contentType || null, url };
    }));
  } catch (err) {
    console.error('[exportMyData] falha ao listar arquivos:', prefix, err);
    return [];
  }
}

async function authRecord(uid) {
  try {
    const user = await authFactory().getUser(uid);
    return {
      uid: user.uid,
      email: user.email || null,
      emailVerified: user.emailVerified,
      displayName: user.displayName || null,
      providers: user.providerData.map((p) => ({ providerId: p.providerId, email: p.email || null })),
      createdAt: user.metadata.creationTime || null,
      lastSignInAt: user.metadata.lastSignInTime || null,
      disabled: user.disabled,
    };
  } catch {
    return { uid };
  }
}

async function exportMyData(request) {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Autenticação necessária.');
  }
  const uid = request.auth.uid;
  const db = getFirestore();

  const stampRef = db.doc(`dataExports/${uid}`);
  const stamp = await stampRef.get();
  const last = stamp.exists ? stamp.data()?.lastExportAt?.toMillis?.() : 0;
  if (last && Date.now() - last < EXPORT_COOLDOWN_MS) {
    throw new HttpsError('resource-exhausted', 'Aguarde alguns minutos para exportar de novo.', { reason: 'export-cooldown' });
  }
  await stampRef.set({ lastExportAt: Timestamp.now() });

  const userRef = db.doc(`users/${uid}`);
  const memberships = await userRef.collection('memberships').get();
  const foreignIds = memberships.docs.map((m) => m.id).filter((wsId) => wsId !== uid);

  const [account, profile, foreign, ownWorkspace, profilePhotos, ownMedia, reports] = await Promise.all([
    authRecord(uid),
    dumpDoc(userRef),
    Promise.all(foreignIds.map((wsId) => dumpForeignWorkspace(db, wsId, uid))),
    dumpOwnWorkspace(db, uid),
    listFiles(`profilePhotos/${uid}/`),
    listFiles(`workspaces/${uid}/`),
    db.collection('reports').where('reporterUid', '==', uid).get(),
  ]);

  return {
    format: 'limboos-data-export',
    version: 1,
    generatedAt: new Date().toISOString(),
    notes: [
      'Eventos de uso do Google Analytics ficam no Google e não entram neste arquivo; peça a exclusão deles excluindo a conta ou pelo contato da Política de Privacidade.',
      `Registros de eventos e de log vêm limitados a ${LOG_LIMIT} por mesa; acima disso, peça o restante pelo contato da Política de Privacidade.`,
      'Links de arquivos valem por 7 dias.',
    ],
    account,
    profile,
    tablesOfOtherGms: foreign,
    ownWorkspace,
    // Sem a conta denunciada nem o trecho copiado, que são dados de outra pessoa.
    reportsMade: plainDocs(reports).map(({ id, kind, reason, note, workspaceName, status, createdAt }) => ({
      id, kind, reason, note, workspaceName, status, createdAt,
    })),
    files: { profilePhotos, ownWorkspaceMedia: ownMedia },
  };
}

module.exports = { exportMyData, setExportDepsForTests, toPlain, EXPORT_COOLDOWN_MS };
