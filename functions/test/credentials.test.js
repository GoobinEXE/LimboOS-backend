// Migração de contas antigas (@limboos.local) para e-mail real. Rodar com
// cd backend/rules-tests && npm run test:functions
process.env.GCLOUD_PROJECT = process.env.GCLOUD_PROJECT || 'demo-limboos-fn';
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8085';

const { beforeEach, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fft = require('firebase-functions-test')({ projectId: process.env.GCLOUD_PROJECT });
const fns = require('../index.js');
const credentials = require('../credentials.js');
const { getFirestore } = require('firebase-admin/firestore');

const db = getFirestore();
const UID = 'legado1';
const LEGACY = 'rm-user-01@limboos.local';

function call(uid, data, token = {}) {
  return fft.wrap(fns.upgradeLegacyCredentials)({ data, auth: uid ? { uid, token } : undefined, rawRequest: {} });
}

async function expectCode(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, code, `esperado ${code}, veio ${err.code}: ${err.message}`);
    return true;
  });
}

const TAKEN = { 'ocupado@exemplo.com': 'outraConta', 'meu@exemplo.com': UID };
credentials.setUserLookupForTests(async (email) => {
  if (TAKEN[email]) return { uid: TAKEN[email], email };
  const err = new Error('não existe');
  err.code = 'auth/user-not-found';
  throw err;
});

beforeEach(async () => {
  await db.doc(`users/${UID}`).set({ uid: UID, email: LEGACY, masterName: 'RM-USER-01' });
  await db.doc(`users/${UID}/characters/c1`).set({ codinome: 'Coruja', workspaceId: 'wsA' });
  await db.doc('users/suspenso').set({ uid: 'suspenso', email: 'x@limboos.local', suspended: true });
});

describe('migração de credenciais de conta antiga', () => {
  test('exige login e conta ativa', async () => {
    await expectCode(call(null, { action: 'start', pendingEmail: 'a@b.com' }), 'unauthenticated');
    await expectCode(call('suspenso', { action: 'start', pendingEmail: 'a@b.com' }, { email: 'x@limboos.local' }), 'permission-denied');
  });

  test('start só vale para conta com e-mail interno e e-mail novo válido', async () => {
    await expectCode(call(UID, { action: 'start', pendingEmail: 'a@b.com' }, { email: 'real@exemplo.com' }), 'failed-precondition');
    await expectCode(call(UID, { action: 'start', pendingEmail: 'nao-e-email' }, { email: LEGACY }), 'invalid-argument');
    await expectCode(call(UID, { action: 'start', pendingEmail: 'outro@limboos.local' }, { email: LEGACY }), 'invalid-argument');
    await expectCode(call(UID, { action: 'nada' }, { email: LEGACY }), 'invalid-argument');
  });

  test('start grava o e-mail pendente sem mexer no resto', async () => {
    await call(UID, { action: 'start', pendingEmail: '  Pessoa@Exemplo.com ' }, { email: LEGACY });
    const user = (await db.doc(`users/${UID}`).get()).data();
    assert.equal(user.credentialUpgrade.pendingEmail, 'pessoa@exemplo.com');
    assert.equal(user.credentialUpgrade.legacyEmail, LEGACY);
    assert.equal(user.email, LEGACY);
    assert.equal(user.masterName, 'RM-USER-01');
  });

  test('complete exige e-mail novo e verificado', async () => {
    await expectCode(call(UID, { action: 'complete' }, { email: LEGACY, email_verified: false }), 'failed-precondition');
    await expectCode(call(UID, { action: 'complete' }, { email: 'pessoa@exemplo.com', email_verified: false }), 'failed-precondition');
  });

  test('complete troca o e-mail do perfil e preserva agentes e dados', async () => {
    await call(UID, { action: 'start', pendingEmail: 'pessoa@exemplo.com' }, { email: LEGACY });
    const res = await call(UID, { action: 'complete' }, { email: 'pessoa@exemplo.com', email_verified: true });
    assert.equal(res.migrated, true);
    const user = (await db.doc(`users/${UID}`).get()).data();
    assert.equal(user.email, 'pessoa@exemplo.com');
    assert.equal(user.legacyEmail, LEGACY);
    assert.ok(user.legacyMigratedAt);
    assert.equal(user.credentialUpgrade, undefined);
    assert.equal(user.masterName, 'RM-USER-01');
    const agent = (await db.doc(`users/${UID}/characters/c1`).get()).data();
    assert.equal(agent.codinome, 'Coruja');

    const again = await call(UID, { action: 'complete' }, { email: 'pessoa@exemplo.com', email_verified: true });
    assert.equal(again.migrated, false, 'idempotente');
  });

  test('check e start recusam e-mail que já é login de outra conta', async () => {
    await assert.rejects(call(UID, { action: 'check', pendingEmail: 'Ocupado@Exemplo.com' }, { email: LEGACY }), (err) => {
      assert.equal(err.code, 'already-exists');
      assert.equal(err.details?.reason, 'email-in-use');
      return true;
    });
    await expectCode(call(UID, { action: 'start', pendingEmail: 'ocupado@exemplo.com' }, { email: LEGACY }), 'already-exists');
    const user = (await db.doc(`users/${UID}`).get()).data();
    assert.equal(user.credentialUpgrade, undefined, 'nada pendente gravado');

    const free = await call(UID, { action: 'check', pendingEmail: 'livre@exemplo.com' }, { email: LEGACY });
    assert.equal(free.available, true);
    const own = await call(UID, { action: 'check', pendingEmail: 'meu@exemplo.com' }, { email: LEGACY });
    assert.equal(own.available, true, 'o próprio uid não conta como outra conta');
    await expectCode(call(UID, { action: 'check', pendingEmail: 'x@b.com' }, { email: 'real@exemplo.com' }), 'failed-precondition');
  });
});
