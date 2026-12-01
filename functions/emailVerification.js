/**
 * Regra única de "e-mail confirmado": nada que dependa do e-mail da conta acontece sem
 * que a pessoa tenha provado, pelo link enviado ao endereço, que ele é dela.
 *
 * - Conta com e-mail real: precisa de email_verified (link de confirmação do Firebase;
 *   Google e Apple já entregam o e-mail confirmado).
 * - Conta antiga (@limboos.local): o e-mail é interno e não recebe nada. Ela passa aqui e
 *   troca para um e-mail real só pelo link de verifyBeforeUpdateEmail.
 * - Sem e-mail (login anônimo): não passa.
 */
const { HttpsError } = require('firebase-functions/v2/https');

const LEGACY_DOMAIN = '@limboos.local';

function hasVerifiedEmail(token) {
  const email = String(token?.email || '').toLowerCase();
  if (!email) return false;
  if (email.endsWith(LEGACY_DOMAIN)) return true;
  return token.email_verified === true;
}

function assertVerifiedEmail(token, reason = 'email-unverified') {
  if (!hasVerifiedEmail(token)) {
    throw new HttpsError('failed-precondition', 'Confirme o e-mail da conta pelo link enviado antes de continuar.', { reason });
  }
}

module.exports = { hasVerifiedEmail, assertVerifiedEmail };
