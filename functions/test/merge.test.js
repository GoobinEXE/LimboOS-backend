// Junção de contas (merge.js). Rodar com cd backend/rules-tests && npm run test:functions
process.env.GCLOUD_PROJECT = process.env.GCLOUD_PROJECT || 'demo-limboos-fn';
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8085';

const { beforeEach, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fft = require('firebase-functions-test')({ projectId: process.env.GCLOUD_PROJECT });
const fns = require('../index.js');
const { setMergeAuthForTests } = require('../merge.js');
const { getFirestore } = require('firebase-admin/firestore');

const db = getFirestore();
const LEGACY = 'mg-legado';
const GOOGLE = 'mg-google';
const WS = 'mg-ws-outro';
const now = () => Math.floor(Date.now() / 1000);

let accounts;
let updates;
let deleted;

function fakeAuth() {
  return {
    async verifyIdToken(token) {
      const [uid, age] = token.split(':');
      if (!accounts[uid] || token.length < 20) throw new Error('token inválido');
      return { uid, auth_time: now() - Number(age || 0), email: accounts[uid].email, email_verified: accounts[uid].emailVerified };
    },
    async getUser(uid) {
      if (!accounts[uid]) throw Object.assign(new Error('não existe'), { code: 'auth/user-not-found' });
      return accounts[uid];
    },
    async deleteUser(uid) {
      deleted.push(uid);
      delete accounts[uid];
    },
    async updateUser(uid, patch) {
      updates.push({ uid, patch });
    },
  };
}

function call(uid, data, authAge = 0) {
  const account = accounts[uid];
  return fft.wrap(fns.mergeAccounts)({
    data,
    auth: uid ? { uid, token: { auth_time: now() - authAge, email: account?.email, email_verified: account?.emailVerified } } : undefined,
    rawRequest: {},
  });
}

const token = (uid, age = 0) => `${uid}:${age}:${'x'.repeat(24)}`;

async function expectReason(promise, code, reason) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, code, `esperado ${code}, veio ${err.code}: ${err.message}`);
    if (reason) assert.equal(err.details?.reason, reason);
    return true;
  });
}

beforeEach(async () => {
  accounts = {
    [LEGACY]: { uid: LEGACY, email: 'gm.teste@limboos.local', emailVerified: false, providerData: [{ providerId: 'password', uid: 'gm.teste@limboos.local' }] },
    [GOOGLE]: {
      uid: GOOGLE,
      email: 'pessoa@gmail.com',
      emailVerified: true,
      providerData: [{ providerId: 'google.com', uid: 'google-sub-123', email: 'pessoa@gmail.com', displayName: 'Pessoa' }],
    },
  };
  updates = [];
  deleted = [];
  setMergeAuthForTests(fakeAuth());

  await Promise.all([
    db.recursiveDelete(db.doc(`users/${LEGACY}`)),
    db.recursiveDelete(db.doc(`users/${GOOGLE}`)),
    db.recursiveDelete(db.doc(`workspaces/${WS}`)),
    db.recursiveDelete(db.doc(`workspaces/${GOOGLE}`)),
  ]);
  await db.doc(`users/${LEGACY}`).set({ uid: LEGACY, email: 'gm.teste@limboos.local', masterName: 'GM' });
  await db.doc(`users/${LEGACY}/characters/a1`).set({ codinome: 'Antigo', workspaceId: WS });
  await db.doc(`users/${GOOGLE}`).set({ uid: GOOGLE, email: 'pessoa@gmail.com' });
  // Mesmo id do agente do legado: precisa ganhar um id novo.
  await db.doc(`users/${GOOGLE}/characters/a1`).set({ codinome: 'Novo', workspaceId: WS });
  await db.doc(`users/${GOOGLE}/characters/a1/intel/i1`).set({ source: 'admin', workspaceId: WS, type: 'TEXT' });
  await db.doc(`users/${GOOGLE}/characters/g2`).set({ codinome: 'Segundo', workspaceId: WS });
  await db.doc(`users/${GOOGLE}/memberships/${WS}`).set({ wsId: WS, workspaceName: 'Mesa', isPlayer: true });
  await db.doc(`users/${GOOGLE}/devices/d1`).set({ token: 't' });
  await db.doc(`workspaces/${WS}`).set({ ownerUid: WS, name: 'Mesa' });
  await db.doc(`workspaces/${WS}/players/${GOOGLE}`).set({ uid: GOOGLE, notes: 'nota do mestre', characterIds: ['a1', 'g2'] });
  await db.doc(`workspaces/${WS}/groups/sq`).set({
    memberUids: [GOOGLE],
    characterSlots: [{ uid: GOOGLE, characterId: 'a1' }, { uid: GOOGLE, characterId: 'g2' }],
  });
  await db.doc(`workspaces/${WS}/activityLog/l1`).set({ uid: GOOGLE, characterId: 'a1', campaignId: null });
  await db.doc(`workspaces/${WS}/oracleSessions/s1`).set({ slots: { 'ORC-1': { linkedUid: GOOGLE, status: 'submitted' } } });
});

describe('junção de contas', () => {
  test('exige login, token válido da outra conta e contas diferentes', async () => {
    await expectReason(call(null, { sourceIdToken: token(GOOGLE) }), 'unauthenticated');
    await expectReason(call(LEGACY, { sourceIdToken: 'curto' }), 'invalid-argument');
    await expectReason(call(LEGACY, { sourceIdToken: token('ninguem') }), 'permission-denied', 'source-login-invalid');
    await expectReason(call(LEGACY, { sourceIdToken: token(LEGACY) }), 'invalid-argument', 'same-account');
  });

  test('sem confirmação só mostra o resumo e não mexe em nada', async () => {
    const res = await call(LEGACY, { sourceIdToken: token(GOOGLE) });
    assert.equal(res.preview, true);
    assert.equal(res.email, 'pessoa@gmail.com');
    assert.deepEqual(res.characters.sort(), ['Novo', 'Segundo']);
    assert.equal(res.tables, 1);
    assert.equal(res.ownsWorkspace, false);
    assert.ok((await db.doc(`users/${GOOGLE}/characters/g2`).get()).exists);
    assert.equal(deleted.length, 0);
  });

  test('pede login recente nas duas contas', async () => {
    await expectReason(call(LEGACY, { sourceIdToken: token(GOOGLE), confirm: true }, 3600), 'failed-precondition', 'requires-recent-login');
    await expectReason(call(LEGACY, { sourceIdToken: token(GOOGLE, 3600), confirm: true }), 'failed-precondition', 'requires-recent-login');
    assert.equal(deleted.length, 0);
  });

  test('recusa quando a outra conta é dona de uma pasta em uso', async () => {
    await db.doc(`workspaces/${GOOGLE}`).set({ ownerUid: GOOGLE });
    await db.doc(`workspaces/${GOOGLE}/campaigns/c1`).set({ title: 'Mesa própria' });
    await expectReason(call(LEGACY, { sourceIdToken: token(GOOGLE), confirm: true }), 'failed-precondition', 'source-owns-workspace');
    assert.ok((await db.doc(`users/${GOOGLE}/characters/g2`).get()).exists, 'nada foi movido');
    assert.equal(deleted.length, 0);
  });

  test('move agentes, progresso, vagas e login social sem perder nada', async () => {
    const res = await call(LEGACY, { sourceIdToken: token(GOOGLE), confirm: true });
    assert.equal(res.success, true);
    assert.equal(res.characters, 2);
    assert.equal(res.suggestedEmail, 'pessoa@gmail.com', 'e-mail só sugerido; o link de confirmação troca');
    assert.deepEqual(res.linked, ['google.com']);

    const chars = await db.collection(`users/${LEGACY}/characters`).get();
    const byName = Object.fromEntries(chars.docs.map((d) => [d.data().codinome, d]));
    assert.deepEqual(Object.keys(byName).sort(), ['Antigo', 'Novo', 'Segundo']);
    assert.equal(byName.Antigo.id, 'a1', 'agente do destino continua com o mesmo id');
    const novoId = byName.Novo.id;
    assert.notEqual(novoId, 'a1', 'colisão de id ganhou id novo');
    assert.equal(byName.Segundo.id, 'g2');
    const intel = await db.doc(`users/${LEGACY}/characters/${novoId}/intel/i1`).get();
    assert.equal(intel.data().movedFromUid, GOOGLE, 'cópia marcada para não disparar push');

    const group = (await db.doc(`workspaces/${WS}/groups/sq`).get()).data();
    assert.deepEqual(group.characterSlots, [{ uid: LEGACY, characterId: novoId }, { uid: LEGACY, characterId: 'g2' }]);
    const roster = await db.doc(`workspaces/${WS}/players/${LEGACY}`).get();
    assert.equal(roster.data().notes, 'nota do mestre');
    assert.equal((await db.doc(`workspaces/${WS}/players/${GOOGLE}`).get()).exists, false);
    const log = (await db.doc(`workspaces/${WS}/activityLog/l1`).get()).data();
    assert.equal(log.uid, LEGACY);
    assert.equal(log.characterId, novoId);
    const session = (await db.doc(`workspaces/${WS}/oracleSessions/s1`).get()).data();
    assert.equal(session.slots['ORC-1'].linkedUid, LEGACY);
    assert.equal(session.slots['ORC-1'].status, 'submitted', 'ficha enviada continua enviada');
    assert.ok((await db.doc(`users/${LEGACY}/memberships/${WS}`).get()).exists);
    assert.ok((await db.doc(`users/${LEGACY}/devices/d1`).get()).exists);

    assert.equal((await db.doc(`users/${GOOGLE}`).get()).exists, false);
    assert.deepEqual(deleted, [GOOGLE]);
    assert.equal(updates.some((u) => u.patch.email), false, 'o servidor nunca troca o e-mail de login');
    const link = updates.find((u) => u.patch.providerToLink);
    assert.equal(link.patch.providerToLink.providerId, 'google.com');
    assert.equal(link.patch.providerToLink.uid, 'google-sub-123');
    const profile = (await db.doc(`users/${LEGACY}`).get()).data();
    assert.equal(profile.email, 'gm.teste@limboos.local');
    assert.equal(profile.masterName, 'GM');
  });

  test('destino com e-mail real mantém o próprio e-mail e só ganha o login social', async () => {
    accounts[LEGACY] = { ...accounts[LEGACY], email: 'real@exemplo.com', emailVerified: true };
    await db.doc(`users/${LEGACY}`).set({ email: 'real@exemplo.com' }, { merge: true });
    const res = await call(LEGACY, { sourceIdToken: token(GOOGLE), confirm: true });
    assert.equal(res.suggestedEmail, null);
    assert.equal(updates.some((u) => u.patch.email), false);
    assert.ok(updates.some((u) => u.patch.providerToLink));
    assert.equal((await db.doc(`users/${LEGACY}`).get()).data().email, 'real@exemplo.com');
  });

  test('recusa conta com e-mail ainda não confirmado, dos dois lados', async () => {
    accounts[GOOGLE] = { ...accounts[GOOGLE], emailVerified: false, providerData: [{ providerId: 'password', uid: 'pessoa@gmail.com' }] };
    await expectReason(call(LEGACY, { sourceIdToken: token(GOOGLE) }), 'failed-precondition', 'source-email-unverified');
    await expectReason(call(LEGACY, { sourceIdToken: token(GOOGLE), confirm: true }), 'failed-precondition', 'source-email-unverified');
    assert.ok((await db.doc(`users/${GOOGLE}/characters/g2`).get()).exists, 'nada foi movido');

    accounts[GOOGLE] = { ...accounts[GOOGLE], emailVerified: true };
    accounts[LEGACY] = { ...accounts[LEGACY], email: 'nova@exemplo.com', emailVerified: false };
    await expectReason(call(LEGACY, { sourceIdToken: token(GOOGLE), confirm: true }), 'failed-precondition', 'target-email-unverified');
    assert.equal(deleted.length, 0);
  });
});
