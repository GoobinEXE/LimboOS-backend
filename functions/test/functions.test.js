// Testes das Cloud Functions multi-tenant contra o emulador do Firestore.
// Rodar: cd backend/rules-tests && npm run test:functions
process.env.GCLOUD_PROJECT = process.env.GCLOUD_PROJECT || 'demo-limboos-fn';
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8085';

const { after, before, beforeEach, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fft = require('firebase-functions-test')({ projectId: process.env.GCLOUD_PROJECT });
const fns = require('../index.js');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');

const db = getFirestore();
const A = 'ownerA';
const B = 'ownerB';
const COGM = 'cogmX';
const PLAYER = 'playerX';

// Por padrão, conta com e-mail confirmado (acceptInvite e outras exigem).
function call(fn, uid, data, token = { email: `${uid}@exemplo.com`, email_verified: true }) {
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

async function seed() {
  const put = (path, data) => db.doc(path).set(data);
  await put(`users/${A}`, { uid: A, masterName: 'mestreA' });
  await put(`users/${B}`, { uid: B, masterName: 'mestreB' });
  await put(`users/${COGM}`, { uid: COGM, masterName: 'cobertura' });
  await put(`users/${PLAYER}`, { uid: PLAYER, masterName: 'jogador' });
  await put('users/suspenso', { uid: 'suspenso', suspended: true });

  await put(`workspaces/${A}`, { ownerUid: A, name: 'Pasta A' });
  await put(`workspaces/${B}`, { ownerUid: B, name: 'Pasta B' });
  await put(`workspaces/${A}/campaigns/X`, { name: 'Campanha X' });
  await put(`workspaces/${A}/campaigns/Y`, { name: 'Campanha Y' });
  await put(`workspaces/${B}/campaigns/X`, { name: 'Campanha X de B' });
  await put(`workspaces/${A}/groups/g-x`, {
    name: 'Esquadrão X', campaignId: 'X', unlockedCampaigns: [], campaignIds: ['X'],
    characterSlots: [], memberUids: [],
  });

  await put(`workspaces/${A}/mediaAssets/m-x`, { campaignId: 'X', title: 'fita x' });
  await put(`workspaces/${A}/mediaAssets/m-y`, { campaignId: 'Y', title: 'fita y' });
  await put(`workspaces/${A}/mediaAssets/m-lib`, { campaignId: null, title: 'livre' });
  await put(`workspaces/${B}/mediaAssets/m-b`, { campaignId: 'X', title: 'fita de B' });
  await put(`workspaces/${A}/qrRedirects/QR-X`, { campaignId: 'X', targetId: 'm-x' });
  await put(`workspaces/${B}/qrRedirects/QR-B`, { campaignId: 'X', targetId: 'm-b' });
}

/** Coloca o jogador na mesa A, campanha X, via convite. */
async function joinPlayer() {
  const { token } = await call(fns.createInvite, A, { wsId: A, kind: 'player', campaignId: 'X', squadId: 'g-x' });
  const res = await call(fns.acceptInvite, PLAYER, { token, codinome: 'Agente X' });
  return res.characterId;
}

async function joinCoGm() {
  const { token } = await call(fns.createInvite, A, { wsId: A, kind: 'cogm', campaignId: 'X' });
  await call(fns.acceptInvite, COGM, { token });
}

beforeEach(async () => {
  await clearDb();
  await seed();
});

after(() => fft.cleanup());

describe('convites', () => {
  test('aceitar convite exige e-mail confirmado (conta antiga passa)', async () => {
    const { token } = await call(fns.createInvite, A, { wsId: A, kind: 'player', campaignId: 'X', squadId: 'g-x' });
    await assert.rejects(call(fns.acceptInvite, PLAYER, { token, codinome: 'Agente X' }, { email: 'p@exemplo.com', email_verified: false }), (err) => {
      assert.equal(err.code, 'failed-precondition');
      assert.equal(err.details?.reason, 'email-unverified');
      return true;
    });
    await expectCode(call(fns.acceptInvite, PLAYER, { token, codinome: 'Agente X' }, {}), 'failed-precondition');
    const res = await call(fns.acceptInvite, PLAYER, { token, codinome: 'Agente X' }, { email: 'rm-user-01@limboos.local' });
    assert.equal(res.success, true);
  });

  test('só o dono cria convite', async () => {
    await expectCode(call(fns.createInvite, COGM, { wsId: A, kind: 'cogm', campaignId: 'X' }), 'permission-denied');
    await expectCode(call(fns.createInvite, B, { wsId: A, kind: 'player', campaignId: 'X' }), 'permission-denied');
  });

  test('convite para campanha inexistente é recusado', async () => {
    await expectCode(call(fns.createInvite, A, { wsId: A, kind: 'cogm', campaignId: 'Z' }), 'not-found');
  });

  test('o token não fica gravado; só o hash', async () => {
    const { token, inviteId } = await call(fns.createInvite, A, { wsId: A, kind: 'cogm', campaignId: 'X' });
    const snap = await db.doc(`invites/${inviteId}`).get();
    assert.ok(snap.exists);
    assert.ok(!JSON.stringify(snap.data()).includes(token));
    const listed = await call(fns.listInvites, A, { wsId: A });
    assert.equal(listed.invites.length, 1);
    assert.ok(!JSON.stringify(listed).includes(token));
  });

  test('prévia mostra pasta e campanha', async () => {
    const { token } = await call(fns.createInvite, A, { wsId: A, kind: 'cogm', campaignId: 'X' });
    const preview = await call(fns.getInvitePreview, null, { token });
    assert.deepEqual(preview, { kind: 'cogm', workspaceName: 'Pasta A', campaignName: 'Campanha X', valid: true });
    const bad = await call(fns.getInvitePreview, null, { token: 'x'.repeat(22) });
    assert.equal(bad.valid, false);
  });

  test('co-mestre aceita e ganha acesso só a X', async () => {
    await joinCoGm();
    const member = (await db.doc(`workspaces/${A}/members/${COGM}`).get()).data();
    assert.deepEqual(member.campaignIds, ['X']);
    const membership = (await db.doc(`users/${COGM}/memberships/${A}`).get()).data();
    assert.deepEqual(membership.cogmCampaignIds, ['X']);
    assert.equal(membership.workspaceName, 'Pasta A');
  });

  test('convite de uso único não serve duas vezes', async () => {
    const { token } = await call(fns.createInvite, A, { wsId: A, kind: 'cogm', campaignId: 'X' });
    await call(fns.acceptInvite, COGM, { token });
    await expectCode(call(fns.acceptInvite, B, { token }), 'failed-precondition');
  });

  test('convite revogado e expirado são recusados', async () => {
    const r1 = await call(fns.createInvite, A, { wsId: A, kind: 'cogm', campaignId: 'X' });
    await call(fns.revokeInvite, A, { wsId: A, inviteId: r1.inviteId });
    await expectCode(call(fns.acceptInvite, COGM, { token: r1.token }), 'failed-precondition');

    const r2 = await call(fns.createInvite, A, { wsId: A, kind: 'cogm', campaignId: 'X' });
    await db.doc(`invites/${r2.inviteId}`).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
    await expectCode(call(fns.acceptInvite, COGM, { token: r2.token }), 'failed-precondition');
  });

  test('outro dono não revoga convite da pasta A', async () => {
    const { inviteId } = await call(fns.createInvite, A, { wsId: A, kind: 'cogm', campaignId: 'X' });
    await expectCode(call(fns.revokeInvite, B, { wsId: A, inviteId }), 'permission-denied');
    await expectCode(call(fns.revokeInvite, B, { wsId: B, inviteId }), 'not-found');
  });

  test('dono não vira co-mestre da própria pasta', async () => {
    const { token } = await call(fns.createInvite, A, { wsId: A, kind: 'cogm', campaignId: 'X' });
    await expectCode(call(fns.acceptInvite, A, { token }), 'failed-precondition');
  });

  test('conta suspensa não aceita convite', async () => {
    const { token } = await call(fns.createInvite, A, { wsId: A, kind: 'player', campaignId: 'X' });
    await expectCode(call(fns.acceptInvite, 'suspenso', { token }), 'permission-denied');
  });

  test('jogador aceita: agente na mesa, roster e vaga no esquadrão', async () => {
    const characterId = await joinPlayer();
    const char = (await db.doc(`users/${PLAYER}/characters/${characterId}`).get()).data();
    assert.equal(char.workspaceId, A);
    assert.equal(char.campaignId, 'X');
    assert.deepEqual(char.unlockedCampaigns, ['X']);
    assert.equal(char.codinome, 'Agente X');
    const roster = (await db.doc(`workspaces/${A}/players/${PLAYER}`).get()).data();
    assert.deepEqual(roster.campaignIds, ['X']);
    assert.deepEqual(roster.characterIds, [characterId]);
    const group = (await db.doc(`workspaces/${A}/groups/g-x`).get()).data();
    assert.deepEqual(group.memberUids, [PLAYER]);
    assert.equal(group.characterSlots[0].characterId, characterId);
    const membership = (await db.doc(`users/${PLAYER}/memberships/${A}`).get()).data();
    assert.equal(membership.isPlayer, true);
  });

  test('segundo convite da mesma mesa reaproveita o agente', async () => {
    const first = await joinPlayer();
    const { token } = await call(fns.createInvite, A, { wsId: A, kind: 'player', campaignId: 'Y' });
    const res = await call(fns.acceptInvite, PLAYER, { token });
    assert.equal(res.characterId, first);
    const char = (await db.doc(`users/${PLAYER}/characters/${first}`).get()).data();
    assert.deepEqual([...char.unlockedCampaigns].sort(), ['X', 'Y']);
    assert.equal(char.campaignId, 'X');
  });

  test('remover co-mestre tira o acesso', async () => {
    await joinCoGm();
    await call(fns.removeCoGm, A, { wsId: A, uid: COGM, campaignId: 'X' });
    assert.equal((await db.doc(`workspaces/${A}/members/${COGM}`).get()).exists, false);
    const membership = (await db.doc(`users/${COGM}/memberships/${A}`).get()).data();
    assert.deepEqual(membership.cogmCampaignIds, []);
  });

  test('remover jogador arquiva o agente e libera a vaga', async () => {
    const characterId = await joinPlayer();
    await call(fns.removePlayer, A, { wsId: A, uid: PLAYER });
    assert.equal((await db.doc(`workspaces/${A}/players/${PLAYER}`).get()).exists, false);
    const char = (await db.doc(`users/${PLAYER}/characters/${characterId}`).get()).data();
    assert.equal(char.archived, true);
    const group = (await db.doc(`workspaces/${A}/groups/g-x`).get()).data();
    assert.deepEqual(group.characterSlots, []);
  });
});

describe('intel e QR com escopo de pasta', () => {
  test('jogador desbloqueia com QR da própria mesa', async () => {
    const characterId = await joinPlayer();
    await call(fns.unlockIntel, PLAYER, { characterId, intelId: 'm-x', sourceCode: 'QR-X' });
    const unlock = (await db.doc(`users/${PLAYER}/characters/${characterId}/intel/m-x`).get()).data();
    assert.equal(unlock.workspaceId, A);
    assert.equal(unlock.campaignId, 'X');
  });

  test('jogador não desbloqueia sem QR', async () => {
    const characterId = await joinPlayer();
    await expectCode(call(fns.unlockIntel, PLAYER, { characterId, intelId: 'm-x' }), 'permission-denied');
  });

  test('jogador não desbloqueia item de outra campanha', async () => {
    const characterId = await joinPlayer();
    await expectCode(
      call(fns.unlockIntel, PLAYER, { characterId, intelId: 'm-y', sourceCode: 'm-y' }),
      'permission-denied',
    );
  });

  test('QR e item de outra pasta não existem para o agente', async () => {
    const characterId = await joinPlayer();
    await expectCode(
      call(fns.unlockIntel, PLAYER, { characterId, intelId: 'm-b', sourceCode: 'QR-B' }),
      'not-found',
    );
    const resolved = await call(fns.resolveIntelCode, PLAYER, { code: 'QR-B', characterId });
    assert.equal(resolved.asset, null);
    const own = await call(fns.resolveIntelCode, PLAYER, { code: 'QR-X', characterId });
    assert.equal(own.asset.id, 'm-x');
  });

  test('outro mestre não entrega intel a agente da mesa A', async () => {
    const characterId = await joinPlayer();
    await expectCode(
      call(fns.unlockIntel, B, { characterId, intelId: 'm-x', targetUid: PLAYER }),
      'permission-denied',
    );
    await expectCode(
      call(fns.getMediaAssetsByIds, B, { characterId, assetIds: ['m-x'], targetUid: PLAYER }),
      'permission-denied',
    );
  });

  test('co-mestre entrega intel de X e não de Y', async () => {
    const characterId = await joinPlayer();
    await joinCoGm();
    await call(fns.unlockIntel, COGM, { characterId, intelId: 'm-x', targetUid: PLAYER });
    await expectCode(
      call(fns.unlockIntel, COGM, { characterId, intelId: 'm-y', targetUid: PLAYER }),
      'permission-denied',
    );
    await expectCode(
      call(fns.unlockIntel, COGM, { characterId, intelId: 'm-lib', targetUid: PLAYER }),
      'permission-denied',
    );
  });

  test('mídia por id: jogador recebe só o desbloqueado', async () => {
    const characterId = await joinPlayer();
    await call(fns.unlockIntel, PLAYER, { characterId, intelId: 'm-x', sourceCode: 'QR-X' });
    const res = await call(fns.getMediaAssetsByIds, PLAYER, { characterId, assetIds: ['m-x', 'm-y', 'm-b'] });
    assert.deepEqual(res.assets.map((a) => a.id), ['m-x']);
  });

  test('mestre consulta mídia da pasta sem agente', async () => {
    await joinCoGm();
    const owner = await call(fns.getMediaAssetsByIds, A, { wsId: A, assetIds: ['m-x', 'm-y', 'm-lib'] });
    assert.equal(owner.assets.length, 3);
    const cogm = await call(fns.getMediaAssetsByIds, COGM, { wsId: A, assetIds: ['m-x', 'm-y', 'm-lib'] });
    assert.deepEqual(cogm.assets.map((a) => a.id), ['m-x']);
    await expectCode(call(fns.getMediaAssetsByIds, B, { wsId: A, assetIds: ['m-x'] }), 'permission-denied');
  });

  test('conquista concedida grava a pasta e respeita a campanha', async () => {
    const characterId = await joinPlayer();
    await db.doc(`workspaces/${A}/achievementDefs/ach1`).set({
      campaignIds: ['X'], global: false, enabled: true, rule: { type: 'tapeCount', count: 1 },
    });
    await call(fns.grantAchievements, PLAYER, { characterId, achievementIds: ['ach1'], campaignId: 'X' });
    const doc = (await db.doc(`users/${PLAYER}/characters/${characterId}/achievements/ach1__X`).get()).data();
    assert.equal(doc.workspaceId, A);
    await expectCode(
      call(fns.grantAchievements, PLAYER, { characterId, achievementIds: ['ach2__Y'] }),
      'permission-denied',
    );
  });

  test('jogador não se concede conquista manual, inexistente ou desligada; mestre concede', async () => {
    const characterId = await joinPlayer();
    await db.doc(`workspaces/${A}/achievementDefs/achManual`).set({
      campaignIds: ['X'], global: false, enabled: true, rule: { type: 'manual' },
    });
    await db.doc(`workspaces/${A}/achievementDefs/achOff`).set({
      campaignIds: ['X'], global: false, enabled: false, rule: { type: 'tapeCount', count: 1 },
    });
    const res = await call(fns.grantAchievements, PLAYER, {
      characterId, achievementIds: ['achManual', 'achOff', 'achGhost', 'ACH-LIMBO-FOUND'], campaignId: 'X',
    });
    assert.equal(res.count, 1);
    assert.equal(res.skipped, 3);
    const base = `users/${PLAYER}/characters/${characterId}/achievements`;
    assert.equal((await db.doc(`${base}/achManual__X`).get()).exists, false);
    assert.equal((await db.doc(`${base}/achGhost__X`).get()).exists, false);
    assert.ok((await db.doc(`${base}/ACH-LIMBO-FOUND__X`).get()).exists);
    await call(fns.grantAchievements, A, { characterId, achievementIds: ['achManual'], campaignId: 'X', targetUid: PLAYER });
    assert.ok((await db.doc(`${base}/achManual__X`).get()).exists);
  });

  test('códigos de intel errados em excesso bloqueiam o jogador, não o mestre', async () => {
    const characterId = await joinPlayer();
    for (let i = 0; i < 30; i += 1) {
      await call(fns.resolveIntelCode, PLAYER, { characterId, code: `chute-${i}` });
    }
    await expectCode(call(fns.resolveIntelCode, PLAYER, { characterId, code: 'm-x' }), 'resource-exhausted');
    await expectCode(
      call(fns.unlockIntel, PLAYER, { characterId, intelId: 'm-x', sourceCode: 'm-x' }),
      'resource-exhausted',
    );
    const gm = await call(fns.resolveIntelCode, A, { characterId, code: 'm-x', targetUid: PLAYER });
    assert.ok(gm.asset);
  });

  test('campanha ativa: só da mesa e liberada', async () => {
    const characterId = await joinPlayer();
    await expectCode(call(fns.setCharacterCampaign, PLAYER, { characterId, campaignId: 'Z' }), 'not-found');
    await expectCode(call(fns.setCharacterCampaign, PLAYER, { characterId, campaignId: 'Y' }), 'permission-denied');
    await call(fns.setCharacterCampaign, A, { characterId, campaignId: 'Y', targetUid: PLAYER });
    const char = (await db.doc(`users/${PLAYER}/characters/${characterId}`).get()).data();
    assert.equal(char.campaignId, 'Y');
  });
});

describe('agentes pelo dono', () => {
  test('cria agente extra só para jogador da mesa', async () => {
    await joinPlayer();
    const res = await call(fns.gmCreateCharacter, A, { wsId: A, uid: PLAYER, codinome: 'Reserva', campaignId: 'X' });
    const char = (await db.doc(`users/${PLAYER}/characters/${res.characterId}`).get()).data();
    assert.equal(char.workspaceId, A);
    assert.deepEqual(char.unlockedCampaigns, ['X']);
    await expectCode(call(fns.gmCreateCharacter, A, { wsId: A, uid: COGM, codinome: 'X' }), 'failed-precondition');
    await expectCode(call(fns.gmCreateCharacter, B, { wsId: A, uid: PLAYER, codinome: 'X' }), 'permission-denied');
  });

  test('transfere agente entre jogadores da mesma mesa', async () => {
    const characterId = await joinPlayer();
    await call(fns.unlockIntel, PLAYER, { characterId, intelId: 'm-x', sourceCode: 'QR-X' });
    const { token } = await call(fns.createInvite, A, { wsId: A, kind: 'player', campaignId: 'X' });
    await call(fns.acceptInvite, 'outro', { token, codinome: 'Outro' });
    await call(fns.transferCharacter, A, { wsId: A, fromUid: PLAYER, toUid: 'outro', characterId });
    assert.equal((await db.doc(`users/${PLAYER}/characters/${characterId}`).get()).exists, false);
    assert.equal((await db.doc(`users/outro/characters/${characterId}`).get()).data().workspaceId, A);
    assert.equal((await db.doc(`users/outro/characters/${characterId}/intel/m-x`).get()).exists, true);
    const group = (await db.doc(`workspaces/${A}/groups/g-x`).get()).data();
    assert.equal(group.characterSlots[0].uid, 'outro');
  });

  test('transferência para quem não joga na mesa é recusada', async () => {
    const characterId = await joinPlayer();
    await expectCode(
      call(fns.transferCharacter, A, { wsId: A, fromUid: PLAYER, toUid: COGM, characterId }),
      'failed-precondition',
    );
  });
});

describe('admin da plataforma', () => {
  test('callables de conta exigem o claim', async () => {
    await expectCode(call(fns.setAccountSuspended, A, { targetUid: PLAYER, suspended: true }), 'permission-denied');
    await expectCode(call(fns.adminResetPassword, A, { targetUid: PLAYER, newPassword: '123456' }), 'permission-denied');
    await expectCode(call(fns.adminCreateUser, A, { masterId: 'novo', password: '123456' }), 'permission-denied');
  });

  test('o claim não abre conteúdo de pasta nas Functions', async () => {
    await expectCode(
      call(fns.getMediaAssetsByIds, 'plat', { wsId: A, assetIds: ['m-x'] }, { platformAdmin: true }),
      'permission-denied',
    );
    await expectCode(
      call(fns.createInvite, 'plat', { wsId: A, kind: 'cogm', campaignId: 'X' }, { platformAdmin: true }),
      'permission-denied',
    );
  });
});

describe('aceite dos termos', () => {
  const VERSIONS = { termsVersion: '2026-12-04.1', privacyVersion: '2026-12-04.1' };
  const year = new Date().getUTCFullYear();
  const ADULT = { birthDay: 1, birthMonth: 1, birthYear: year - 30 };
  const TEEN = { birthDay: 1, birthMonth: 1, birthYear: year - 15 };
  const CHILD = { birthDay: 1, birthMonth: 1, birthYear: year - 10 };

  test('exige login, versão atual e data de nascimento válida', async () => {
    await expectCode(call(fns.acceptLegalTerms, null, { ...VERSIONS, ...ADULT }), 'unauthenticated');
    await expectCode(
      call(fns.acceptLegalTerms, PLAYER, { termsVersion: '2000-01-01', privacyVersion: VERSIONS.privacyVersion, ...ADULT }),
      'failed-precondition',
    );
    await expectCode(call(fns.acceptLegalTerms, PLAYER, { ...VERSIONS, ageConfirmed: true }), 'invalid-argument');
    await expectCode(call(fns.acceptLegalTerms, PLAYER, { ...VERSIONS, birthMonth: 13, birthYear: year - 30 }), 'invalid-argument');
    // Dia inexistente no mês (31 de abril, 29 de fevereiro fora de ano bissexto).
    await expectCode(call(fns.acceptLegalTerms, PLAYER, { ...VERSIONS, birthDay: 31, birthMonth: 4, birthYear: year - 30 }), 'invalid-argument');
    await expectCode(call(fns.acceptLegalTerms, PLAYER, { ...VERSIONS, birthDay: 29, birthMonth: 2, birthYear: 2001 }), 'invalid-argument');
  });

  test('com o dia, a idade é exata no aniversário; sem o dia, vale o pior caso do mês', () => {
    const { ageFrom } = require('../legalAge.js');
    const now = new Date(Date.UTC(2026, 10, 29, 12));
    assert.equal(ageFrom(11, 2013, now, 29), 13, 'faz 13 hoje');
    assert.equal(ageFrom(11, 2013, now, 30), 12, 'faz 13 amanhã');
    assert.equal(ageFrom(11, 2013, now), 12, 'sem o dia: mês do aniversário conta como não feito');
    assert.equal(ageFrom(12, 2026, now, 1), null, 'data no futuro');
    assert.equal(ageFrom(2, 2000, now, 29), 26, '29 de fevereiro em ano bissexto');
  });

  test('menor de 13 é recusado e adolescente precisa da autorização do responsável', async () => {
    await assert.rejects(call(fns.acceptLegalTerms, PLAYER, { ...VERSIONS, ...CHILD }), (err) => err.details?.reason === 'underage');
    await assert.rejects(call(fns.acceptLegalTerms, PLAYER, { ...VERSIONS, ...TEEN }), (err) => err.details?.reason === 'guardian-required');
    assert.equal((await db.doc(`users/${PLAYER}`).get()).data().legal, undefined);
    await call(fns.acceptLegalTerms, PLAYER, { ...VERSIONS, ...TEEN, guardianConsent: true });
    const legal = (await db.doc(`users/${PLAYER}`).get()).data().legal;
    assert.equal(legal.ageBracket, 'teen');
    assert.equal(legal.guardianConsent, true);
    assert.equal(legal.birthYear, undefined, 'não guarda o ano');
    assert.equal(legal.birthMonth, undefined, 'não guarda o mês');
    assert.equal(legal.birthDay, undefined, 'não guarda o dia');
  });

  test('grava o aceite e o histórico', async () => {
    await call(fns.acceptLegalTerms, PLAYER, { ...VERSIONS, ...ADULT }, { firebase: { sign_in_provider: 'password' } });
    const user = (await db.doc(`users/${PLAYER}`).get()).data();
    assert.equal(user.legal.termsVersion, VERSIONS.termsVersion);
    assert.equal(user.legal.privacyVersion, VERSIONS.privacyVersion);
    assert.equal(user.legal.ageConfirmed, true);
    assert.equal(user.legal.ageBracket, 'adult');
    assert.equal(user.legal.guardianConsent, false);
    assert.equal(user.legal.method, 'password');
    assert.ok(user.legal.acceptedAt);
    assert.equal(user.masterName, 'jogador', 'não mexe no perfil existente');
    const history = await db.collection(`users/${PLAYER}/legalAcceptances`).get();
    assert.equal(history.size, 1);
  });

  test('cria o perfil de conta recém-criada antes do trigger', async () => {
    await call(fns.acceptLegalTerms, 'recemCriado', { ...VERSIONS, ...ADULT, displayName: '  Nova Agente  ' }, { email: 'nova@exemplo.com' });
    const user = (await db.doc('users/recemCriado').get()).data();
    assert.equal(user.email, 'nova@exemplo.com');
    assert.equal(user.masterName, 'Nova Agente');
    assert.equal(user.legal.termsVersion, VERSIONS.termsVersion);
  });

  test('conta suspensa não aceita', async () => {
    await expectCode(call(fns.acceptLegalTerms, 'suspenso', { ...VERSIONS, ...ADULT }), 'permission-denied');
  });
});

describe('triggers de consistência', () => {
  test('syncAccountToRosters copia nome e último acesso para o roster', async () => {
    await joinPlayer();
    const ref = db.doc(`users/${PLAYER}`);
    const before = await ref.get();
    await ref.set({ masterName: 'novoNome', lastLogin: Timestamp.now() }, { merge: true });
    const afterSnap = await ref.get();
    await fft.wrap(fns.syncAccountToRosters)({
      data: fft.makeChange(before, afterSnap),
      params: { uid: PLAYER },
    });
    const roster = (await db.doc(`workspaces/${A}/players/${PLAYER}`).get()).data();
    assert.equal(roster.masterName, 'novoNome');
    assert.ok(roster.lastLogin);
  });

  test('syncGroup deriva campaignIds e memberUids', async () => {
    const ref = db.doc(`workspaces/${A}/groups/g-sync`);
    const data = {
      name: 'S', campaignId: 'X', unlockedCampaigns: ['Y'],
      characterSlots: [{ uid: PLAYER, characterId: 'c1' }],
    };
    await ref.set(data);
    const beforeSnap = fft.firestore.makeDocumentSnapshot({}, `workspaces/${A}/groups/g-sync`);
    const afterSnap = await ref.get();
    await fft.wrap(fns.syncGroup)({
      data: fft.makeChange(beforeSnap, afterSnap),
      params: { wsId: A, groupId: 'g-sync' },
    });
    const saved = (await ref.get()).data();
    assert.deepEqual(saved.campaignIds, ['X', 'Y']);
    assert.deepEqual(saved.memberUids, [PLAYER]);
  });

  test('roster recalcula campanhas do agente e do esquadrão', async () => {
    const characterId = await joinPlayer();
    await db.doc(`workspaces/${A}/groups/g-x`).update({ unlockedCampaigns: ['Y'], campaignIds: ['X', 'Y'] });
    const groupSnap = await db.doc(`workspaces/${A}/groups/g-x`).get();
    await fft.wrap(fns.syncGroup)({
      data: fft.makeChange(groupSnap, groupSnap),
      params: { wsId: A, groupId: 'g-x' },
    });
    const roster = (await db.doc(`workspaces/${A}/players/${PLAYER}`).get()).data();
    assert.deepEqual(roster.campaignIds, ['X', 'Y']);
    assert.deepEqual(roster.characterIds, [characterId]);
  });
});

describe('agentes geridos pelo dono', () => {
  const OTHER = 'playerZ';

  async function joinOther() {
    await db.doc(`users/${OTHER}`).set({ uid: OTHER, masterName: 'outro' });
    const { token } = await call(fns.createInvite, A, { wsId: A, kind: 'player', campaignId: 'X' });
    return (await call(fns.acceptInvite, OTHER, { token, codinome: 'Agente Z' })).characterId;
  }

  test('gmCreateCharacter cria agente na pasta para jogador do roster', async () => {
    await joinPlayer();
    const res = await call(fns.gmCreateCharacter, A, { wsId: A, uid: PLAYER, codinome: ' Reserva ', campaignId: 'Y' });
    const ch = (await db.doc(`users/${PLAYER}/characters/${res.characterId}`).get()).data();
    assert.equal(ch.codinome, 'Reserva');
    assert.equal(ch.workspaceId, A);
    assert.equal(ch.campaignId, 'Y');
  });

  test('gmCreateCharacter recusa quem não é dono, quem não joga e campanha alheia', async () => {
    await joinPlayer();
    await expectCode(call(fns.gmCreateCharacter, B, { wsId: A, uid: PLAYER, codinome: 'x' }), 'permission-denied');
    await expectCode(call(fns.gmCreateCharacter, A, { wsId: A, uid: B, codinome: 'x' }), 'failed-precondition');
    await expectCode(
      call(fns.gmCreateCharacter, A, { wsId: A, uid: PLAYER, codinome: 'x', campaignId: 'nada' }),
      'not-found',
    );
    await expectCode(call(fns.gmCreateCharacter, A, { wsId: A, uid: PLAYER, codinome: '  ' }), 'invalid-argument');
  });

  test('transferCharacter move agente, progresso e vaga do esquadrão', async () => {
    const characterId = await joinPlayer();
    await joinOther();
    await db.doc(`users/${PLAYER}/characters/${characterId}/intel/i1`).set({ unlockedAt: 1 });
    await db.doc(`workspaces/${A}/groups/g-x`).set({
      characterSlots: [{ uid: PLAYER, characterId }], memberUids: [PLAYER],
    }, { merge: true });

    await call(fns.transferCharacter, A, { wsId: A, fromUid: PLAYER, toUid: OTHER, characterId });

    assert.equal((await db.doc(`users/${PLAYER}/characters/${characterId}`).get()).exists, false);
    assert.equal((await db.doc(`users/${PLAYER}/characters/${characterId}/intel/i1`).get()).exists, false);
    assert.equal((await db.doc(`users/${OTHER}/characters/${characterId}`).get()).data().workspaceId, A);
    assert.ok((await db.doc(`users/${OTHER}/characters/${characterId}/intel/i1`).get()).exists);
    const slots = (await db.doc(`workspaces/${A}/groups/g-x`).get()).data().characterSlots;
    assert.deepEqual(slots, [{ uid: OTHER, characterId }]);
    const roster = (await db.doc(`workspaces/${A}/players/${PLAYER}`).get()).data();
    assert.ok(!roster.characterIds.includes(characterId));
  });

  test('transferCharacter recusa destino fora da mesa, mesma conta e não dono', async () => {
    const characterId = await joinPlayer();
    await expectCode(
      call(fns.transferCharacter, A, { wsId: A, fromUid: PLAYER, toUid: B, characterId }),
      'failed-precondition',
    );
    await expectCode(
      call(fns.transferCharacter, A, { wsId: A, fromUid: PLAYER, toUid: PLAYER, characterId }),
      'invalid-argument',
    );
    await expectCode(
      call(fns.transferCharacter, B, { wsId: A, fromUid: PLAYER, toUid: B, characterId }),
      'permission-denied',
    );
  });
});

describe('exclusão da conta pelo próprio usuário', () => {
  const { setAccountDepsForTests } = require('../account.js');
  const { setAnalyticsDeletionForTests } = require('../analyticsDeletion.js');
  let deletedAuth;
  let deletedPrefixes;
  let gaRequests;

  before(() => {
    setAnalyticsDeletionForTests(async (url, body) => { gaRequests.push({ url, body }); });
    setAccountDepsForTests({
      auth: () => ({ deleteUser: async (uid) => { deletedAuth.push(uid); } }),
      storage: () => ({ bucket: () => ({ deleteFiles: async ({ prefix }) => { deletedPrefixes.push(prefix); } }) }),
    });
  });
  after(() => {
    setAccountDepsForTests();
    setAnalyticsDeletionForTests();
    delete process.env.GA4_PROPERTY_ID;
  });
  beforeEach(() => {
    deletedAuth = [];
    deletedPrefixes = [];
    gaRequests = [];
    delete process.env.GA4_PROPERTY_ID;
  });

  const fresh = (extra = {}) => ({ auth_time: Math.floor(Date.now() / 1000) - 30, email: 'jogador@exemplo.com', ...extra });
  const del = (uid, token = fresh(), data = { confirm: true }) => call(fns.deleteMyAccount, uid, data, token);

  test('exige login, confirmação e login recente', async () => {
    await expectCode(call(fns.deleteMyAccount, null, { confirm: true }), 'unauthenticated');
    await expectCode(del(PLAYER, fresh(), {}), 'invalid-argument');
    await expectCode(del(PLAYER, fresh({ auth_time: Math.floor(Date.now() / 1000) - 3600 })), 'failed-precondition');
    await expectCode(del(PLAYER, {}), 'failed-precondition');
    assert.deepEqual(deletedAuth, []);
    assert.ok((await db.doc(`users/${PLAYER}`).get()).exists);
  });

  test('jogador sai da mesa e perde agentes, progresso e aparelhos; o aceite vai para o arquivo', async () => {
    const characterId = await joinPlayer();
    await joinCoGm();
    await call(fns.acceptLegalTerms, PLAYER, { termsVersion: '2026-12-04.1', privacyVersion: '2026-12-04.1', birthMonth: 1, birthYear: 1990 });
    await db.doc(`users/${PLAYER}/characters/${characterId}/intel/m-x`).set({ unlockedAt: new Date() });
    await db.doc(`users/${PLAYER}/characters/${characterId}/achievements/a1`).set({ workspaceId: A });
    await db.doc(`users/${PLAYER}/devices/d1`).set({ token: 't', platform: 'ios', enabled: true });
    assert.ok((await db.doc(`workspaces/${A}/players/${PLAYER}`).get()).exists);

    const res = await del(PLAYER);
    assert.equal(res.success, true);
    assert.equal(res.deletedWorkspace, false);
    assert.deepEqual(deletedAuth, [PLAYER]);
    assert.ok(deletedPrefixes.includes(`profilePhotos/${PLAYER}/`));

    assert.equal((await db.doc(`users/${PLAYER}`).get()).exists, false);
    for (const sub of ['characters', 'devices', 'memberships', 'legalAcceptances']) {
      assert.equal((await db.collection(`users/${PLAYER}/${sub}`).get()).size, 0, sub);
    }
    assert.equal((await db.collection(`users/${PLAYER}/characters/${characterId}/intel`).get()).size, 0);
    assert.equal((await db.collection(`users/${PLAYER}/characters/${characterId}/achievements`).get()).size, 0);
    assert.equal((await db.doc(`workspaces/${A}/players/${PLAYER}`).get()).exists, false);
    const group = (await db.doc(`workspaces/${A}/groups/g-x`).get()).data();
    assert.ok(!group.characterSlots.some((s) => s.uid === PLAYER));
    assert.ok(!group.memberUids.includes(PLAYER));

    const archive = (await db.doc(`legalArchive/${PLAYER}`).get()).data();
    assert.equal(archive.email, 'jogador@exemplo.com');
    assert.ok(archive.purgeAfter.toDate() > new Date(Date.now() + 4 * 365 * 24 * 3600 * 1000));
    assert.equal((await db.collection(`legalArchive/${PLAYER}/acceptances`).get()).size, 1);

    // A mesa e o co-mestre de A continuam intactos.
    assert.ok((await db.doc(`workspaces/${A}/members/${COGM}`).get()).exists);
    assert.ok((await db.doc(`workspaces/${A}/campaigns/X`).get()).exists);
  });

  test('co-mestre sai da lista de membros da pasta', async () => {
    await joinCoGm();
    await del(COGM, fresh({ email: 'co@exemplo.com' }));
    assert.equal((await db.doc(`workspaces/${A}/members/${COGM}`).get()).exists, false);
    assert.equal((await db.doc(`users/${COGM}`).get()).exists, false);
  });

  test('dono de pasta com jogador ou co-mestre é recusado sem apagar nada', async () => {
    await joinPlayer();
    await expectCode(del(A, fresh({ email: 'a@exemplo.com' })), 'failed-precondition');
    assert.ok((await db.doc(`users/${A}`).get()).exists);
    assert.ok((await db.doc(`workspaces/${A}/campaigns/X`).get()).exists);
    assert.deepEqual(deletedAuth, []);

    await call(fns.removePlayer, A, { wsId: A, uid: PLAYER });
    await joinCoGm();
    await assert.rejects(del(A, fresh()), (err) => err.details?.reason === 'workspace-has-members' && err.details.coGms === 1);
  });

  test('dono de pasta vazia apaga a pasta, os convites e os arquivos dela', async () => {
    await call(fns.createInvite, A, { wsId: A, kind: 'player', campaignId: 'X' });
    await db.doc('oracleCodes/hashA').set({ wsId: A, sessionId: 's1', slotCode: 'ABCD' });
    await db.doc('oracleCodes/hashB').set({ wsId: B, sessionId: 's2', slotCode: 'EFGH' });

    const res = await del(A, fresh({ email: 'a@exemplo.com' }));
    assert.equal(res.deletedWorkspace, true);
    assert.equal((await db.doc(`workspaces/${A}`).get()).exists, false);
    assert.equal((await db.collection(`workspaces/${A}/mediaAssets`).get()).size, 0);
    assert.equal((await db.collection('invites').where('wsId', '==', A).get()).size, 0);
    assert.equal((await db.doc('oracleCodes/hashA').get()).exists, false);
    assert.ok((await db.doc('oracleCodes/hashB').get()).exists);
    assert.ok((await db.doc(`workspaces/${B}/mediaAssets/m-b`).get()).exists);
    assert.ok(deletedPrefixes.includes(`workspaces/${A}/`));
    assert.deepEqual(deletedAuth, [A]);
  });
  test('registros na mesa de outro mestre perdem o identificador e o GA recebe o pedido', async () => {
    const characterId = await joinPlayer();
    await db.doc(`workspaces/${A}/playEvents/p1`).set({ uid: PLAYER, characterId, tapeId: 't1', campaignId: 'X' });
    await db.doc(`workspaces/${A}/playEvents/p2`).set({ uid: COGM, characterId: 'c2', tapeId: 't1', campaignId: 'X' });
    await db.doc(`workspaces/${A}/activityLog/l1`).set({ uid: PLAYER, characterId, username: 'CORVO', campaignId: 'X', message: 'abriu' });
    await db.doc(`workspaces/${A}/oracleSessions/s1`).set({
      title: 'Sessão',
      slots: {
        AAAA: { code: 'AAAA', linkedUid: PLAYER, intakeData: { name: 'Fulano' }, answers: { q1: 'a' } },
        BBBB: { code: 'BBBB', linkedUid: 'outro', intakeData: { name: 'Beltrano' } },
      },
    });
    process.env.GA4_PROPERTY_ID = '123456';

    await del(PLAYER);

    const p1 = (await db.doc(`workspaces/${A}/playEvents/p1`).get()).data();
    assert.equal(p1.uid, 'deleted-user');
    assert.equal(p1.characterId, 'deleted-user');
    assert.equal(p1.tapeId, 't1');
    assert.equal((await db.doc(`workspaces/${A}/playEvents/p2`).get()).data().uid, COGM);
    const l1 = (await db.doc(`workspaces/${A}/activityLog/l1`).get()).data();
    assert.equal(l1.uid, 'deleted-user');
    assert.equal(l1.username, 'deleted-user');
    const slots = (await db.doc(`workspaces/${A}/oracleSessions/s1`).get()).data().slots;
    assert.equal(slots.AAAA.linkedUid, null);
    assert.equal(slots.AAAA.intakeData, undefined);
    assert.equal(slots.AAAA.linkedAccountDeleted, true);
    assert.deepEqual(slots.AAAA.answers, { q1: 'a' });
    assert.equal(slots.BBBB.linkedUid, 'outro');
    const logs = await db.collection(`workspaces/${A}/activityLog`).where('uid', '==', PLAYER).get();
    assert.equal(logs.size, 0, 'nenhum log novo com o uid');

    assert.equal(gaRequests.length, 1);
    assert.match(gaRequests[0].url, /properties\/123456:submitUserDeletion$/);
    assert.deepEqual(gaRequests[0].body, { userId: PLAYER });
  });

  test('sem GA4_PROPERTY_ID a exclusão segue sem chamar o GA', async () => {
    await joinCoGm();
    await del(COGM, fresh({ email: 'co@exemplo.com' }));
    assert.equal(gaRequests.length, 0);
    assert.deepEqual(deletedAuth, [COGM]);
  });
});

describe('exportação dos dados da conta', () => {
  const { setExportDepsForTests } = require('../dataExport.js');

  before(() => {
    setExportDepsForTests({
      auth: () => ({
        getUser: async (uid) => ({
          uid,
          email: 'jogador@exemplo.com',
          emailVerified: true,
          displayName: 'Jogador',
          providerData: [{ providerId: 'password', email: 'jogador@exemplo.com' }],
          metadata: { creationTime: 'Mon, 01 Jan 2026 00:00:00 GMT', lastSignInTime: null },
          disabled: false,
        }),
      }),
      storage: () => ({ bucket: () => ({ getFiles: async ({ prefix }) => [[{
        name: `${prefix}foto.jpg`,
        metadata: { size: '10', contentType: 'image/jpeg' },
        getSignedUrl: async () => ['https://exemplo.test/foto'],
      }]] }) }),
    });
  });
  after(() => setExportDepsForTests());

  test('exige login', async () => {
    await expectCode(call(fns.exportMyData, null, {}), 'unauthenticated');
  });

  test('junta conta, agentes, mesa de outro mestre e arquivos, sem dados de outros jogadores', async () => {
    const characterId = await joinPlayer();
    await db.doc(`users/${PLAYER}/characters/${characterId}/intel/m-x`).set({ unlockedAt: new Date() });
    await db.doc(`users/${PLAYER}/devices/d1`).set({ token: 'abcdefghijklmnopqrstuvwxyz', platform: 'ios' });
    await db.doc(`workspaces/${A}/playEvents/p1`).set({ uid: PLAYER, characterId, tapeId: 't1' });
    await db.doc(`workspaces/${A}/playEvents/p2`).set({ uid: COGM, characterId: 'c2', tapeId: 't1' });

    const out = await call(fns.exportMyData, PLAYER, {});
    assert.equal(out.format, 'limboos-data-export');
    assert.equal(out.account.email, 'jogador@exemplo.com');
    assert.equal(out.profile.path, `users/${PLAYER}`);
    const chars = out.profile.collections.characters;
    assert.ok(chars.some((c) => c.id === characterId && c.collections?.intel?.some((i) => i.id === 'm-x')));
    const device = out.profile.collections.devices.find((d) => d.id === 'd1');
    assert.ok(device.data.token.endsWith('…') && device.data.token.length < 20, 'token de push vem cortado');
    const table = out.tablesOfOtherGms.find((w) => w.workspaceId === A);
    assert.ok(table.roster);
    assert.deepEqual(table.playEvents.map((e) => e.id), ['p1']);
    assert.equal(out.ownWorkspace, null);
    assert.equal(out.files.profilePhotos[0].url, 'https://exemplo.test/foto');
    assert.ok(!JSON.stringify(out).includes(COGM), 'não traz dados de outra pessoa');
  });

  test('segunda exportação seguida é recusada', async () => {
    await call(fns.exportMyData, PLAYER, {});
    await assert.rejects(call(fns.exportMyData, PLAYER, {}), (err) => err.details?.reason === 'export-cooldown');
  });

  test('mestre recebe o conteúdo da própria pasta sem o roster', async () => {
    await joinPlayer();
    const out = await call(fns.exportMyData, A, {});
    assert.equal(out.ownWorkspace.workspaceId, A);
    assert.ok(Array.isArray(out.ownWorkspace.content.campaigns));
    assert.equal(out.ownWorkspace.content.players, undefined);
    const group = out.ownWorkspace.content.groups.find((g) => g.id === 'g-x');
    assert.ok(group, 'esquadrão do mestre entra');
    assert.equal(group.memberUids, undefined);
    assert.equal(group.characterSlots, undefined);
    assert.ok(!JSON.stringify(out.ownWorkspace).includes(PLAYER), 'não traz o jogador da mesa');
  });
});

describe('denunciar, sair e bloquear', () => {
  const { setSignupDepsForTests } = require('../signup');
  let mails;

  beforeEach(() => {
    mails = [];
    process.env.REPORTS_TO = 'equipe@exemplo.com';
    setSignupDepsForTests({ sendMail: async (mail) => { mails.push(mail); } });
  });
  after(() => {
    delete process.env.REPORTS_TO;
    setSignupDepsForTests();
  });

  async function seedChat(characterId) {
    const messages = db.collection(`workspaces/${A}/groups/g-x/messages`);
    await messages.add({ senderId: 'npc-1', senderName: 'Sombra', text: 'para <b>todos</b>', createdAt: Timestamp.fromMillis(1) });
    await messages.add({ senderId: 'npc-1', senderName: 'Sombra', text: 'para você', recipientId: characterId, createdAt: Timestamp.fromMillis(2) });
    await messages.add({ senderId: 'npc-1', senderName: 'Sombra', text: 'segredo de outro', recipientId: 'outro', createdAt: Timestamp.fromMillis(3) });
  }

  test('denúncia de contato copia só o que a pessoa podia ler e avisa por e-mail', async () => {
    const characterId = await joinPlayer();
    await seedChat(characterId);
    await call(fns.reportContent, PLAYER, {
      wsId: A, kind: 'contact', targetId: 'npc-1', groupId: 'g-x', characterId, reason: 'harassment', note: ' relato ',
    });
    const [report] = (await db.collection('reports').get()).docs.map((d) => d.data());
    assert.deepEqual(report.excerpts, ['para <b>todos</b>', 'para você']);
    assert.equal(report.reportedUid, A);
    assert.equal(report.reporterUid, PLAYER);
    assert.equal(report.note, 'relato');
    assert.equal(report.emailed, true);
    assert.equal(mails[0].to, 'equipe@exemplo.com');
    assert.ok(!mails[0].html.includes('<b>todos'));
  });

  test('contato que é agente de outro jogador aponta a conta dele', async () => {
    const characterId = await joinPlayer();
    await db.doc(`workspaces/${A}/groups/g-x`).update({
      characterSlots: [{ uid: PLAYER, characterId }, { uid: 'vizinho', characterId: 'char-v' }],
      memberUids: [PLAYER, 'vizinho'],
    });
    await call(fns.reportContent, PLAYER, { wsId: A, kind: 'contact', targetId: 'char-v', groupId: 'g-x', characterId, reason: 'hate' });
    assert.equal((await db.collection('reports').get()).docs[0].data().reportedUid, 'vizinho');
  });

  test('falha no e-mail guarda a denúncia e a rotina diária reenvia e apaga as vencidas', async () => {
    await joinPlayer();
    setSignupDepsForTests({ sendMail: async () => { throw new Error('fora do ar'); } });
    await call(fns.reportContent, PLAYER, { wsId: A, kind: 'table', reason: 'other' });
    await db.doc('reports/velha').set({ purgeAfter: Timestamp.fromMillis(1), emailed: true });
    setSignupDepsForTests({ sendMail: async (mail) => { mails.push(mail); } });
    await fft.wrap(fns.maintainReports)({});
    const docs = (await db.collection('reports').get()).docs;
    assert.equal(docs.length, 1);
    assert.equal(docs[0].data().emailed, true);
    assert.equal(mails.length, 1);
  });

  test('quem está fora da mesa, motivo inválido e excesso são recusados', async () => {
    await expectCode(call(fns.reportContent, B, { wsId: A, kind: 'table', reason: 'other' }), 'permission-denied');
    await expectCode(call(fns.reportContent, null, { wsId: A, kind: 'table', reason: 'other' }), 'unauthenticated');
    await joinPlayer();
    await expectCode(call(fns.reportContent, PLAYER, { wsId: A, kind: 'table', reason: 'toString' }), 'invalid-argument');
    for (let i = 0; i < 10; i += 1) await call(fns.reportContent, PLAYER, { wsId: A, kind: 'table', reason: 'other' });
    await expectCode(call(fns.reportContent, PLAYER, { wsId: A, kind: 'table', reason: 'other' }), 'resource-exhausted');
  });

  test('sair da mesa arquiva o agente e um convite novo volta a funcionar', async () => {
    const characterId = await joinPlayer();
    await call(fns.leaveTable, PLAYER, { wsId: A });
    assert.equal((await db.doc(`workspaces/${A}/players/${PLAYER}`).get()).exists, false);
    assert.equal((await db.doc(`users/${PLAYER}/characters/${characterId}`).get()).data().archived, true);
    const group = (await db.doc(`workspaces/${A}/groups/g-x`).get()).data();
    assert.deepEqual([group.memberUids, group.characterSlots], [[], []]);
    await expectCode(call(fns.leaveTable, PLAYER, { wsId: A }), 'failed-precondition');
    assert.notEqual(await joinPlayer(), characterId);
  });

  test('mesa bloqueada recusa convite até a pessoa desbloquear', async () => {
    await joinPlayer();
    await call(fns.leaveTable, PLAYER, { wsId: A, block: true });
    await assert.rejects(joinPlayer(), (err) => err.details?.reason === 'table-blocked');
    await db.doc(`users/${PLAYER}/blocks/table_${A}`).delete();
    await joinPlayer();
  });

  test('bloquear a mesa tira também a co-mestria; a própria mesa não pode ser bloqueada', async () => {
    await joinCoGm();
    await call(fns.leaveTable, COGM, { wsId: A, block: true });
    assert.equal((await db.doc(`workspaces/${A}/members/${COGM}`).get()).exists, false);
    await expectCode(call(fns.leaveTable, A, { wsId: A, block: true }), 'invalid-argument');
  });
});
