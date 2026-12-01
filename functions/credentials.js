/**
 * Migração das contas antigas, criadas automaticamente com "ID de agente" mapeado para
 * um e-mail interno `@limboos.local`. A conta Auth e o uid continuam os mesmos (agentes,
 * intel, conquistas e mesas não mudam): o usuário troca a senha e o e-mail pelo SDK do
 * cliente (updatePassword + verifyBeforeUpdateEmail) e esta Function só acompanha o
 * processo em users/{uid}, campo que o cliente não pode gravar.
 *
 * - check: antes de enviar o link, confere se o e-mail novo já pertence a outra conta.
 *   Com a proteção contra enumeração ligada, verifyBeforeUpdateEmail não acusa erro para
 *   e-mail em uso: simplesmente não envia o link, e a pessoa ficaria esperando para sempre.
 *   Só contas antigas, logo depois de reautenticar, chegam aqui.
 * - start: registra o e-mail pendente enquanto o link de confirmação não é clicado.
 * - complete: depois do primeiro login com o e-mail novo e verificado, copia o e-mail
 *   para o perfil, guarda o e-mail interno antigo em legacyEmail e limpa o pendente.
 */
const { HttpsError } = require('firebase-functions/v2/https');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');

const LEGACY_DOMAIN = '@limboos.local';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function isLegacyEmail(email) {
  return typeof email === 'string' && email.toLowerCase().endsWith(LEGACY_DOMAIN);
}

let lookupUserByEmail = (email) => getAuth().getUserByEmail(email);

/** Testes rodam sem o emulador de Auth: injetam a consulta por e-mail. */
function setUserLookupForTests(fn) {
  lookupUserByEmail = fn || ((email) => getAuth().getUserByEmail(email));
}

function readPendingEmail(request) {
  const pendingEmail = String(request.data?.pendingEmail || '').trim().toLowerCase();
  if (!EMAIL_RE.test(pendingEmail) || pendingEmail.length > 254 || isLegacyEmail(pendingEmail)) {
    throw new HttpsError('invalid-argument', 'E-mail inválido.');
  }
  return pendingEmail;
}

/** Recusa e-mail que já é login de outra conta (o link de troca nunca seria enviado). */
async function assertEmailFree(email, uid) {
  let existing = null;
  try {
    existing = await lookupUserByEmail(email);
  } catch (err) {
    if (err?.code !== 'auth/user-not-found') throw err;
  }
  if (existing && existing.uid !== uid) {
    throw new HttpsError('already-exists', 'Esse e-mail já pertence a outra conta.', { reason: 'email-in-use' });
  }
}

async function loadActiveUser(request) {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Autenticação necessária.');
  }
  const ref = getFirestore().doc(`users/${request.auth.uid}`);
  const snap = await ref.get();
  if (snap.exists && snap.data()?.suspended === true) {
    throw new HttpsError('permission-denied', 'Conta suspensa.');
  }
  return { ref, snap };
}

async function upgradeLegacyCredentials(request) {
  const { ref, snap } = await loadActiveUser(request);
  const action = request.data?.action;
  const tokenEmail = (request.auth.token?.email || '').toLowerCase();

  if (action === 'check') {
    if (!isLegacyEmail(tokenEmail)) {
      throw new HttpsError('failed-precondition', 'A conta já usa um e-mail real.');
    }
    await assertEmailFree(readPendingEmail(request), request.auth.uid);
    return { available: true };
  }

  if (action === 'start') {
    if (!isLegacyEmail(tokenEmail)) {
      throw new HttpsError('failed-precondition', 'A conta já usa um e-mail real.');
    }
    const pendingEmail = readPendingEmail(request);
    await assertEmailFree(pendingEmail, request.auth.uid);
    if (!snap.exists) {
      throw new HttpsError('failed-precondition', 'Perfil não encontrado.');
    }
    await ref.set({
      credentialUpgrade: {
        pendingEmail,
        legacyEmail: tokenEmail,
        requestedAt: FieldValue.serverTimestamp(),
      },
    }, { merge: true });
    return { success: true };
  }

  if (action === 'complete') {
    if (!tokenEmail || isLegacyEmail(tokenEmail)) {
      throw new HttpsError('failed-precondition', 'A conta ainda usa o e-mail antigo.');
    }
    if (request.auth.token?.email_verified !== true) {
      throw new HttpsError('failed-precondition', 'E-mail ainda não confirmado.');
    }
    if (!snap.exists) return { success: true, migrated: false };
    const data = snap.data() || {};
    const wasLegacy = isLegacyEmail(data.email) || Boolean(data.credentialUpgrade);
    if (!wasLegacy && data.email === tokenEmail) return { success: true, migrated: false };

    const update = {
      email: tokenEmail,
      credentialUpgrade: FieldValue.delete(),
    };
    if (wasLegacy) {
      update.legacyEmail = data.legacyEmail || (isLegacyEmail(data.email) ? data.email : data.credentialUpgrade?.legacyEmail || null);
      update.legacyMigratedAt = FieldValue.serverTimestamp();
    }
    await ref.set(update, { merge: true });
    return { success: true, migrated: wasLegacy };
  }

  throw new HttpsError('invalid-argument', 'Ação inválida.');
}

module.exports = { upgradeLegacyCredentials, isLegacyEmail, LEGACY_DOMAIN, setUserLookupForTests };
