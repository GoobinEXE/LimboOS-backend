const { HttpsError } = require('firebase-functions/v2/https');
const { FieldValue } = require('firebase-admin/firestore');

// Limite de códigos errados por conta e por IP, numa janela fixa de 15 minutos.
// Só erros contam: quem digita um código certo nunca é bloqueado. Os contadores
// ficam em codeAttempts/{prefixo}_{uid|ip}, coleção fechada ao cliente.
const WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_FAILURES_PER_UID = 15;
const DEFAULT_FAILURES_PER_IP = 60;

function clientIp(request) {
  const raw = request?.rawRequest;
  const forwarded = raw?.headers?.['x-forwarded-for'];
  const first = typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : '';
  return first || raw?.ip || '';
}

function activeFailures(data, now) {
  const start = Number(data?.windowStart) || 0;
  return now - start < WINDOW_MS ? Number(data?.failures) || 0 : 0;
}

function createCodeAttemptLimiter({
  hashToken,
  prefix,
  perUid = DEFAULT_FAILURES_PER_UID,
  perIp = DEFAULT_FAILURES_PER_IP,
}) {
  function refs(db, request) {
    const out = [{ ref: db.doc(`codeAttempts/${prefix}_uid_${request.auth.uid}`), limit: perUid }];
    const ip = clientIp(request);
    if (ip) out.push({ ref: db.doc(`codeAttempts/${prefix}_ip_${hashToken(ip).slice(0, 40)}`), limit: perIp });
    return out;
  }

  /** Recusa a consulta quando a conta ou o IP já erraram códigos demais na janela. */
  async function assertAllowed(db, request) {
    const now = Date.now();
    const entries = refs(db, request);
    const snaps = await db.getAll(...entries.map((e) => e.ref));
    snaps.forEach((snap, i) => {
      if (snap.exists && activeFailures(snap.data(), now) >= entries[i].limit) {
        throw new HttpsError(
          'resource-exhausted',
          'Muitos códigos inválidos. Aguarde alguns minutos e tente de novo.',
          { reason: 'too-many-attempts' },
        );
      }
    });
  }

  async function recordFailure(db, request) {
    const now = Date.now();
    try {
      await Promise.all(refs(db, request).map(({ ref }) => db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const current = snap.exists ? activeFailures(snap.data(), now) : 0;
        tx.set(ref, {
          failures: current + 1,
          windowStart: current === 0 ? now : Number(snap.data()?.windowStart) || now,
          updatedAt: FieldValue.serverTimestamp(),
        });
      })));
    } catch (err) {
      console.error(`[codeAttempts:${prefix}] falha ao registrar tentativa:`, err);
    }
  }

  /** Conta o erro marcado com `reason` como tentativa errada e repassa o erro. */
  async function rethrowAfterMiss(db, request, err, reason) {
    if (err?.details?.reason === reason) {
      await recordFailure(db, request);
    }
    throw err;
  }

  return { assertAllowed, recordFailure, rethrowAfterMiss };
}

module.exports = { createCodeAttemptLimiter, clientIp, CODE_ATTEMPT_WINDOW_MS: WINDOW_MS };
