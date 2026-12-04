/**
 * Cadastro com e-mail e senha, com prova de que o e-mail existe e é da pessoa:
 *
 * 1. requestSignupCode: confere o reCAPTCHA (Google, v2) no servidor, aplica limites por
 *    e-mail e por IP e envia um código de 6 dígitos ao e-mail (Gmail ou Resend). Se o e-mail já
 *    é login de uma conta confirmada, envia um aviso "você já tem conta" no lugar do
 *    código; a resposta é a mesma nos dois casos, para a tela não revelar quem é cadastrado.
 * 2. completeSignup: confere o código (10 minutos, 5 tentativas) e cria a conta com o
 *    e-mail já confirmado. Uma conta antiga do mesmo e-mail que nunca foi confirmada é
 *    reaproveitada (mesmo uid): quem recebeu o código provou que o e-mail é seu.
 *
 * Configuração em backend/functions/.env (fora do git): RECAPTCHA_SECRET e o envio de e-mail.
 * Com GMAIL_USER e GMAIL_APP_PASSWORD o código sai por essa conta do Gmail; sem eles, sai pelo
 * Resend (RESEND_API_KEY e MAIL_FROM, que exige domínio verificado). No emulador, sem chaves,
 * o reCAPTCHA usa a chave de teste do Google e o código sai no log do servidor.
 */
const crypto = require('node:crypto');
const { HttpsError } = require('firebase-functions/v2/https');
const logger = require('firebase-functions/logger');
const { getAuth } = require('firebase-admin/auth');
const { getFirestore, FieldValue, Timestamp } = require('firebase-admin/firestore');
const { clientIp } = require('./codeAttempts');

const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_CODE_ATTEMPTS = 5;
const RESEND_COOLDOWN_MS = 60 * 1000;
const MAX_SENDS_PER_EMAIL_HOUR = 5;
const MAX_SENDS_PER_IP_HOUR = 20;
const HOUR_MS = 60 * 60 * 1000;
const MAIL_ATTEMPTS = 3;
const MAIL_TIMEOUT_MS = 8000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const LEGACY_DOMAIN = '@limboos.local';
/** Chave secreta de teste do Google: aceita qualquer resposta. Só no emulador. */
const RECAPTCHA_TEST_SECRET = '6LeIxAcTAAAAAGG-vFI1TnRWxMZNFuojJ4WifJWe';
const SITE_URL = 'https://limboos.web.app';

const isEmulator = () => process.env.FUNCTIONS_EMULATOR === 'true';
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

let deps = {
  auth: () => getAuth(),
  verifyCaptcha: verifyRecaptcha,
  sendMail: sendSignupMail,
  mailTransport: gmailTransport,
};

/** Os testes do emulador injetam Auth, reCAPTCHA e envio de e-mail. */
function setSignupDepsForTests(overrides = {}) {
  deps = {
    auth: overrides.auth ? () => overrides.auth : () => getAuth(),
    verifyCaptcha: overrides.verifyCaptcha || verifyRecaptcha,
    sendMail: overrides.sendMail || sendSignupMail,
    mailTransport: overrides.mailTransport || gmailTransport,
  };
}

async function verifyRecaptcha(token, ip) {
  const secret = process.env.RECAPTCHA_SECRET || (isEmulator() ? RECAPTCHA_TEST_SECRET : '');
  if (!secret) {
    throw new HttpsError('failed-precondition', 'O cadastro ainda não está configurado.', { reason: 'captcha-not-configured' });
  }
  const body = new URLSearchParams({ secret, response: token });
  if (ip) body.set('remoteip', ip);
  const res = await fetch('https://www.google.com/recaptcha/api/siteverify', { method: 'POST', body });
  const data = await res.json().catch(() => ({}));
  return data.success === true;
}

/** Escolhe o provedor pelo .env: Gmail quando a senha de app está preenchida, senão Resend. */
async function sendSignupMail(mail) {
  const gmailUser = (process.env.GMAIL_USER || '').trim();
  // O Google mostra a senha de app em quatro blocos separados por espaço.
  const gmailPass = (process.env.GMAIL_APP_PASSWORD || '').replace(/\s/g, '');
  if (gmailUser && gmailPass) return sendWithGmail(mail, gmailUser, gmailPass);
  if (process.env.RESEND_API_KEY && process.env.MAIL_FROM) return sendWithResend(mail);
  if (isEmulator()) {
    logger.info(`[signup] e-mail para ${mail.to}: ${mail.subject}\n${mail.text}`);
    return undefined;
  }
  throw new HttpsError('failed-precondition', 'O envio de e-mails ainda não está configurado.', { reason: 'email-not-configured' });
}

/** Repete as falhas passageiras. `attempt` devolve true (enviado), 'retry' ou 'stop'. */
async function withMailRetries(attempt) {
  for (let n = 1; n <= MAIL_ATTEMPTS; n += 1) {
    const result = await attempt();
    if (result === true) return;
    if (result === 'stop') break;
    if (n < MAIL_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, 400 * n));
  }
  throw new HttpsError('unavailable', 'Não foi possível enviar o e-mail agora. Tente de novo em instantes.', { reason: 'email-send-failed' });
}

function gmailTransport(user, pass) {
  return require('nodemailer').createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: { user, pass },
    connectionTimeout: MAIL_TIMEOUT_MS,
    greetingTimeout: MAIL_TIMEOUT_MS,
    socketTimeout: MAIL_TIMEOUT_MS,
  });
}

async function sendWithGmail({ to, subject, html, text }, user, pass) {
  const transport = deps.mailTransport(user, pass);
  // O mesmo Message-ID em todas as tentativas: se a resposta se perder, o Gmail reconhece a repetição.
  const messageId = `<${crypto.randomUUID()}@${user.split('@')[1]}>`;
  await withMailRetries(async () => {
    try {
      await transport.sendMail({ from: { name: 'LimboOS', address: user }, to, subject, html, text, messageId });
      return true;
    } catch (err) {
      const status = Number(err?.responseCode || 0);
      logger.error('[signup] o Gmail não enviou', err?.code, status);
      // 5xx é recusa definitiva: senha de app inválida, limite diário ou destinatário recusado.
      return status >= 500 || err?.code === 'EAUTH' ? 'stop' : 'retry';
    }
  });
}

async function sendWithResend({ to, subject, html, text }) {
  // A mesma chave em todas as tentativas: se a resposta se perder, o Resend não manda o e-mail duas vezes.
  const idempotencyKey = crypto.randomUUID();
  const body = JSON.stringify({ from: process.env.MAIL_FROM, to: [to], subject, html, text });
  await withMailRetries(async () => {
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'content-type': 'application/json', 'Idempotency-Key': idempotencyKey },
        body,
        signal: AbortSignal.timeout(MAIL_TIMEOUT_MS),
      });
      if (res.ok) return true;
      const detail = await res.text().catch(() => '');
      logger.error('[signup] Resend recusou o envio', res.status, detail.slice(0, 300));
      return res.status === 429 || res.status >= 500 ? 'retry' : 'stop';
    } catch (err) {
      logger.warn('[signup] falha de conexão com o Resend', err?.cause?.code || err?.name);
      return 'retry';
    }
  });
}

// ---------------------------------------------------------------------------
// E-mails (tabelas e estilo inline, o que os leitores de e-mail entendem)
// ---------------------------------------------------------------------------

const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const MONO = "'SFMono-Regular', Menlo, Consolas, 'Liberation Mono', monospace";

function mailLayout({ preheader, title, body, footnote }) {
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head>
<body style="margin:0;padding:0;background:#0d0e10;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${preheader}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#0d0e10"><tr><td align="center" style="padding:32px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px;">
<tr><td style="padding:0 4px 18px;font-family:${FONT};font-size:22px;font-weight:800;color:#e8e4dc;">Limbo<span style="color:#ff8c00;">OS</span></td></tr>
<tr><td bgcolor="#17181b" style="background:#17181b;border-radius:10px;padding:32px 28px;">
<h1 style="margin:0 0 14px;font-family:${FONT};font-size:21px;line-height:1.3;font-weight:700;color:#e8e4dc;">${title}</h1>
${body}
</td></tr>
<tr><td style="padding:20px 4px 0;font-family:${FONT};font-size:12px;line-height:1.6;color:#6f6c67;">${footnote}<br>Mensagem automática do LimboOS, <a href="${SITE_URL}" style="color:#6f6c67;">limboos.web.app</a>.</td></tr>
</table></td></tr></table></body></html>`;
}

const para = (text) => `<p style="margin:0 0 14px;font-family:${FONT};font-size:15px;line-height:1.6;color:#a3a09a;">${text}</p>`;

function codeMail(code) {
  const spaced = `${code.slice(0, 3)} ${code.slice(3)}`;
  return {
    subject: `${spaced} é o seu código do LimboOS`,
    text: `Seu código para criar a conta no LimboOS: ${code}\nEle vale por 10 minutos. Se não foi você, ignore este e-mail.`,
    html: mailLayout({
      preheader: `Seu código: ${spaced}. Vale por 10 minutos.`,
      title: 'Seu código de verificação',
      body: `${para('Digite este código na tela de cadastro para confirmar que o e-mail é seu:')}
<div style="margin:20px 0 22px;padding:18px 0;text-align:center;background:#101113;border-radius:8px;font-family:${MONO};font-size:32px;font-weight:700;letter-spacing:0.3em;color:#ff8c00;">${spaced}</div>
${para('O código vale por 10 minutos e só pode ser usado uma vez.')}`,
      footnote: 'Não está criando uma conta? Ignore este e-mail: sem o código, nenhuma conta é criada.',
    }),
  };
}

function alreadyRegisteredMail() {
  return {
    subject: 'Você já tem uma conta no LimboOS',
    text: 'Alguém tentou criar uma conta no LimboOS com este e-mail, mas ele já tem conta. Para entrar, use "Esqueci a senha" na tela de entrada. Se não foi você, ignore este e-mail.',
    html: mailLayout({
      preheader: 'Este e-mail já tem conta. Use "Esqueci a senha" para entrar.',
      title: 'Este e-mail já tem conta',
      body: `${para('Recebemos um pedido para criar uma conta no LimboOS com este e-mail, mas ele já tem uma.')}
${para('Para entrar, use a sua senha ou toque em <strong style="color:#e8e4dc;">Esqueci a senha</strong> na tela de entrada para receber um link e definir uma nova.')}`,
      footnote: 'Não foi você? Ignore este e-mail: nada muda na sua conta.',
    }),
  };
}

// ---------------------------------------------------------------------------
// Regras
// ---------------------------------------------------------------------------

function readEmail(raw) {
  const email = String(raw || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 254 || email.endsWith(LEGACY_DOMAIN)) {
    throw new HttpsError('invalid-argument', 'E-mail inválido.', { reason: 'invalid-email' });
  }
  return email;
}

/** Janela de uma hora: devolve a contagem nova ou recusa quando passou do limite. */
function bumpWindow(data, now, max) {
  const start = data?.windowStart?.toMillis?.() ?? 0;
  const count = now - start < HOUR_MS ? Number(data?.windowCount || 0) : 0;
  if (count >= max) return null;
  return { windowStart: count === 0 ? Timestamp.fromMillis(now) : data.windowStart, windowCount: count + 1 };
}

async function existingAccount(email) {
  try {
    return await deps.auth().getUserByEmail(email);
  } catch (err) {
    if (err?.code === 'auth/user-not-found') return null;
    throw err;
  }
}

/** Conta confirmada (ou que entra pelo Google/Apple) não pode ser recriada pelo cadastro. */
function isTaken(user) {
  if (!user) return false;
  if (user.emailVerified) return true;
  return user.providerData.some((p) => p.providerId !== 'password');
}

/**
 * O e-mail novo não saiu: o código que a pessoa já tem volta a valer e ela pode pedir
 * outro sem esperar. A contagem por hora fica, para a falha não abrir envio sem limite.
 */
async function restorePreviousCode(db, codeRef, salt, previous) {
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(codeRef);
    if (!snap.exists || snap.data().salt !== salt) return;
    tx.update(codeRef, {
      codeHash: previous?.codeHash ?? null,
      salt: previous?.salt ?? salt,
      expiresAt: previous?.expiresAt ?? Timestamp.fromMillis(0),
      attempts: previous?.attempts ?? 0,
      lastSentAt: previous?.lastSentAt ?? Timestamp.fromMillis(0),
    });
  }).catch((err) => logger.error('[signup] não foi possível restaurar o código anterior', err));
}

async function requestSignupCode(request) {
  const db = getFirestore();
  const email = readEmail(request.data?.email);
  const token = String(request.data?.captchaToken || '');
  if (!token || token.length > 4096) {
    throw new HttpsError('invalid-argument', 'Confirme o "Não sou um robô".', { reason: 'captcha-required' });
  }
  const ip = clientIp(request);
  if (!(await deps.verifyCaptcha(token, ip))) {
    throw new HttpsError('permission-denied', 'Não foi possível confirmar o "Não sou um robô". Tente de novo.', { reason: 'captcha-failed' });
  }

  const taken = isTaken(await existingAccount(email));
  const now = Date.now();
  const codeRef = db.doc(`signupCodes/${sha256(email)}`);
  const ipRef = ip ? db.doc(`signupIps/${sha256(ip)}`) : null;
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  const salt = crypto.randomBytes(16).toString('hex');

  const previous = await db.runTransaction(async (tx) => {
    const [codeSnap, ipSnap] = await Promise.all([tx.get(codeRef), ipRef ? tx.get(ipRef) : Promise.resolve(null)]);
    const data = codeSnap.exists ? codeSnap.data() : null;
    const last = data?.lastSentAt?.toMillis?.() ?? 0;
    if (now - last < RESEND_COOLDOWN_MS) {
      throw new HttpsError('resource-exhausted', 'Aguarde um minuto para pedir outro código.', {
        reason: 'cooldown',
        retryAfterSeconds: Math.ceil((RESEND_COOLDOWN_MS - (now - last)) / 1000),
      });
    }
    const emailWindow = bumpWindow(data, now, MAX_SENDS_PER_EMAIL_HOUR);
    const ipWindow = ipRef ? bumpWindow(ipSnap?.exists ? ipSnap.data() : null, now, MAX_SENDS_PER_IP_HOUR) : null;
    if (!emailWindow || (ipRef && !ipWindow)) {
      throw new HttpsError('resource-exhausted', 'Muitos pedidos de código. Tente de novo mais tarde.', { reason: 'too-many-codes' });
    }
    tx.set(codeRef, {
      ...emailWindow,
      // E-mail que já tem conta recebe um aviso, não o código: nenhum código vale.
      codeHash: taken ? null : sha256(`${salt}:${email}:${code}`),
      salt,
      expiresAt: Timestamp.fromMillis(now + CODE_TTL_MS),
      attempts: 0,
      lastSentAt: Timestamp.fromMillis(now),
    });
    if (ipRef) tx.set(ipRef, ipWindow);
    return data;
  });

  try {
    await deps.sendMail({ to: email, ...(taken ? alreadyRegisteredMail() : codeMail(code)) });
  } catch (err) {
    await restorePreviousCode(db, codeRef, salt, previous);
    throw err;
  }
  return { sent: true, cooldownSeconds: RESEND_COOLDOWN_MS / 1000, expiresInSeconds: CODE_TTL_MS / 1000 };
}

async function completeSignup(request) {
  const db = getFirestore();
  const email = readEmail(request.data?.email);
  const code = String(request.data?.code || '').replace(/\D/g, '');
  const password = String(request.data?.password || '');
  const displayName = String(request.data?.displayName || '').trim().slice(0, 40);
  if (code.length !== 6) {
    throw new HttpsError('invalid-argument', 'Digite os 6 números do código.', { reason: 'code-format' });
  }
  if (password.length < 12 || password.length > 128) {
    throw new HttpsError('invalid-argument', 'A senha precisa ter de 12 a 128 caracteres.', { reason: 'weak-password' });
  }
  if (displayName.length < 2) {
    throw new HttpsError('invalid-argument', 'Nome inválido.', { reason: 'invalid-name' });
  }

  const codeRef = db.doc(`signupCodes/${sha256(email)}`);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(codeRef);
    const data = snap.exists ? snap.data() : null;
    if (!data?.codeHash) {
      throw new HttpsError('failed-precondition', 'Peça um código novo.', { reason: 'code-missing' });
    }
    if ((data.expiresAt?.toMillis?.() ?? 0) < Date.now()) {
      throw new HttpsError('deadline-exceeded', 'O código expirou. Peça um novo.', { reason: 'code-expired' });
    }
    if ((data.attempts || 0) >= MAX_CODE_ATTEMPTS) {
      throw new HttpsError('resource-exhausted', 'Muitas tentativas erradas. Peça um código novo.', { reason: 'code-locked' });
    }
    const expected = Buffer.from(data.codeHash, 'hex');
    const given = Buffer.from(sha256(`${data.salt}:${email}:${code}`), 'hex');
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
      tx.update(codeRef, { attempts: FieldValue.increment(1) });
      return;
    }
    tx.delete(codeRef);
  });
  // Código certo apaga o doc; errado só conta a tentativa.
  const after = await codeRef.get();
  if (after.exists) {
    const left = MAX_CODE_ATTEMPTS - Number(after.data()?.attempts || 0);
    throw new HttpsError('permission-denied', 'Código incorreto.', { reason: 'code-wrong', attemptsLeft: Math.max(left, 0) });
  }

  const auth = deps.auth();
  const existing = await existingAccount(email);
  if (isTaken(existing)) {
    throw new HttpsError('already-exists', 'Este e-mail já tem conta.', { reason: 'email-in-use' });
  }
  if (existing) {
    // Conta de e-mail e senha nunca confirmada: quem tem o código é dono do e-mail.
    await auth.updateUser(existing.uid, { password, displayName, emailVerified: true });
    await auth.revokeRefreshTokens(existing.uid);
    return { created: false };
  }
  await auth.createUser({ email, password, displayName, emailVerified: true });
  return { created: true };
}

/** Envio e moldura reaproveitados pelos avisos de denúncia (safety.js). */
const sendMail = (mail) => deps.sendMail(mail);

module.exports = { sendMail, mailLayout, para, requestSignupCode, completeSignup, setSignupDepsForTests, CODE_TTL_MS, MAX_CODE_ATTEMPTS };
