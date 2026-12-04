// Cadastro com reCAPTCHA e código por e-mail (signup.js). Rodar com cd backend/rules-tests && npm run test:functions
process.env.GCLOUD_PROJECT = process.env.GCLOUD_PROJECT || 'demo-limboos-fn';
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8085';

const crypto = require('node:crypto');
const { beforeEach, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fft = require('firebase-functions-test')({ projectId: process.env.GCLOUD_PROJECT });
const fns = require('../index.js');
const { setSignupDepsForTests } = require('../signup.js');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');

const db = getFirestore();
const EMAIL = 'nova.pessoa@exemplo.com';
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');

let users;
let mails;
let captchaOk;

function fakeAuth() {
  return {
    async getUserByEmail(email) {
      const u = Object.values(users).find((x) => x.email === email);
      if (!u) throw Object.assign(new Error('não existe'), { code: 'auth/user-not-found' });
      return u;
    },
    async createUser(data) {
      const uid = `u${Object.keys(users).length + 1}`;
      users[uid] = { uid, providerData: [{ providerId: 'password' }], ...data };
      return users[uid];
    },
    async updateUser(uid, patch) {
      users[uid] = { ...users[uid], ...patch };
      return users[uid];
    },
    async revokeRefreshTokens() {},
  };
}

function call(fn, data, ip = '203.0.113.7') {
  return fft.wrap(fn)({ data, rawRequest: { ip, headers: {} } });
}

async function expectReason(promise, code, reason) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, code, `esperado ${code}, veio ${err.code}: ${err.message}`);
    if (reason) assert.equal(err.details?.reason, reason);
    return true;
  });
}

const lastCode = () => (mails.at(-1).text.match(/(\d{6})/) || [])[1];
const signupData = (code, extra = {}) => ({ email: EMAIL, code, password: 'fita magnetica azul', displayName: 'Nova Pessoa', ...extra });

beforeEach(async () => {
  users = {};
  mails = [];
  captchaOk = true;
  setSignupDepsForTests({
    auth: fakeAuth(),
    verifyCaptcha: async (token) => captchaOk && token === 'ok',
    sendMail: async (mail) => mails.push(mail),
  });
  for (const col of ['signupCodes', 'signupIps']) {
    const snap = await db.collection(col).get();
    await Promise.all(snap.docs.map((d) => d.ref.delete()));
  }
});

describe('cadastro com código por e-mail', () => {
  test('exige reCAPTCHA válido antes de enviar qualquer e-mail', async () => {
    await expectReason(call(fns.requestSignupCode, { email: EMAIL }), 'invalid-argument', 'captcha-required');
    captchaOk = false;
    await expectReason(call(fns.requestSignupCode, { email: EMAIL, captchaToken: 'ok' }), 'permission-denied', 'captcha-failed');
    await expectReason(call(fns.requestSignupCode, { email: 'x@limboos.local', captchaToken: 'ok' }), 'invalid-argument', 'invalid-email');
    assert.equal(mails.length, 0);
  });

  test('envia código de 6 dígitos e cria a conta com e-mail confirmado', async () => {
    const res = await call(fns.requestSignupCode, { email: ' Nova.Pessoa@Exemplo.com ', captchaToken: 'ok' });
    assert.equal(res.sent, true);
    assert.equal(mails.length, 1);
    assert.equal(mails[0].to, EMAIL);
    const code = lastCode();
    assert.match(code, /^\d{6}$/);
    const stored = (await db.doc(`signupCodes/${sha256(EMAIL)}`).get()).data();
    assert.equal(JSON.stringify(stored).includes(code), false, 'o código nunca é gravado em texto');

    const done = await call(fns.completeSignup, signupData(code));
    assert.equal(done.created, true);
    const user = Object.values(users)[0];
    assert.equal(user.email, EMAIL);
    assert.equal(user.emailVerified, true);
    assert.equal((await db.doc(`signupCodes/${sha256(EMAIL)}`).get()).exists, false, 'código usado some');
    await expectReason(call(fns.completeSignup, signupData(code)), 'failed-precondition', 'code-missing');
  });

  test('código errado conta tentativa e trava depois de 5', async () => {
    await call(fns.requestSignupCode, { email: EMAIL, captchaToken: 'ok' });
    const code = lastCode();
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 4; i += 1) {
      await expectReason(call(fns.completeSignup, signupData(wrong)), 'permission-denied', 'code-wrong');
    }
    await expectReason(call(fns.completeSignup, signupData(wrong)), 'permission-denied', 'code-wrong');
    await expectReason(call(fns.completeSignup, signupData(code)), 'resource-exhausted', 'code-locked');
    assert.equal(Object.keys(users).length, 0);
  });

  test('código expirado não vale', async () => {
    await call(fns.requestSignupCode, { email: EMAIL, captchaToken: 'ok' });
    const code = lastCode();
    await db.doc(`signupCodes/${sha256(EMAIL)}`).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
    await expectReason(call(fns.completeSignup, signupData(code)), 'deadline-exceeded', 'code-expired');
  });

  test('reenvio troca o código: só o mais novo vale', async () => {
    await call(fns.requestSignupCode, { email: EMAIL, captchaToken: 'ok' });
    const first = lastCode();
    const ref = db.doc(`signupCodes/${sha256(EMAIL)}`);
    let second = first;
    while (second === first) {
      await ref.update({ lastSentAt: Timestamp.fromMillis(Date.now() - 61_000) });
      await call(fns.requestSignupCode, { email: EMAIL, captchaToken: 'ok' });
      second = lastCode();
    }
    await expectReason(call(fns.completeSignup, signupData(first)), 'permission-denied', 'code-wrong');
    assert.equal((await call(fns.completeSignup, signupData(second))).created, true);
  });

  test('se o e-mail novo não sai, o código anterior continua valendo e dá para pedir de novo', async () => {
    await call(fns.requestSignupCode, { email: EMAIL, captchaToken: 'ok' });
    const code = lastCode();
    await db.doc(`signupCodes/${sha256(EMAIL)}`).update({ lastSentAt: Timestamp.fromMillis(Date.now() - 61_000) });
    process.env.RESEND_API_KEY = 're_teste';
    process.env.MAIL_FROM = 'LimboOS <teste@exemplo.com>';
    const realFetch = globalThis.fetch;
    const keys = [];
    let failures = Infinity;
    globalThis.fetch = async (_url, init) => {
      keys.push(init.headers['Idempotency-Key']);
      if (failures > 0) {
        failures -= 1;
        throw new TypeError('fetch failed');
      }
      return new Response('{"id":"1"}', { status: 200 });
    };
    try {
      setSignupDepsForTests({ auth: fakeAuth(), verifyCaptcha: async () => true });
      await expectReason(call(fns.requestSignupCode, { email: EMAIL, captchaToken: 'ok' }), 'unavailable', 'email-send-failed');
      assert.equal(keys.length, 3);
      assert.equal(new Set(keys).size, 1, 'as tentativas usam a mesma chave de idempotência');
      assert.equal((await call(fns.completeSignup, signupData(code))).created, true);
      // Uma falha passageira não chega à pessoa.
      users = {};
      failures = 1;
      assert.equal((await call(fns.requestSignupCode, { email: EMAIL, captchaToken: 'ok' })).sent, true);
    } finally {
      globalThis.fetch = realFetch;
      delete process.env.RESEND_API_KEY;
      delete process.env.MAIL_FROM;
    }
  });

  test('com a senha de app preenchida, o código sai pelo Gmail', async () => {
    process.env.GMAIL_USER = 'conta@gmail.com';
    process.env.GMAIL_APP_PASSWORD = 'abcd efgh ijkl mnop';
    const sent = [];
    const attempts = [];
    let failure = Object.assign(new Error('rede'), { code: 'ETIMEDOUT' });
    const mailTransport = (user, pass) => {
      assert.equal(user, 'conta@gmail.com');
      assert.equal(pass, 'abcdefghijklmnop', 'espaços da senha de app são ignorados');
      return {
        async sendMail(mail) {
          attempts.push(mail.messageId);
          if (failure) {
            const err = failure;
            if (err.code !== 'EAUTH') failure = null;
            throw err;
          }
          sent.push(mail);
        },
      };
    };
    try {
      setSignupDepsForTests({ auth: fakeAuth(), verifyCaptcha: async () => true, mailTransport });
      await call(fns.requestSignupCode, { email: EMAIL, captchaToken: 'ok' });
      assert.equal(attempts.length, 2, 'falha de rede é repetida');
      assert.equal(new Set(attempts).size, 1);
      assert.equal(sent[0].to, EMAIL);
      assert.equal(sent[0].from.address, 'conta@gmail.com');
      assert.equal(sent[0].replyTo, undefined, 'a resposta volta para a conta que enviou');
      const code = sent[0].text.match(/(\d{6})/)[1];

      // Senha recusada: não insiste, e o código anterior continua valendo.
      await db.doc(`signupCodes/${sha256(EMAIL)}`).update({ lastSentAt: Timestamp.fromMillis(Date.now() - 61_000) });
      failure = Object.assign(new Error('senha'), { code: 'EAUTH', responseCode: 535 });
      await expectReason(call(fns.requestSignupCode, { email: EMAIL, captchaToken: 'ok' }), 'unavailable', 'email-send-failed');
      assert.equal(attempts.length, 3);
      assert.equal((await call(fns.completeSignup, signupData(code))).created, true);
    } finally {
      delete process.env.GMAIL_USER;
      delete process.env.GMAIL_APP_PASSWORD;
    }
  });

  test('limita reenvio por e-mail (1 por minuto) e por IP (20 por hora)', async () => {
    await call(fns.requestSignupCode, { email: EMAIL, captchaToken: 'ok' });
    await expectReason(call(fns.requestSignupCode, { email: EMAIL, captchaToken: 'ok' }), 'resource-exhausted', 'cooldown');
    for (let i = 0; i < 19; i += 1) {
      await call(fns.requestSignupCode, { email: `p${i}@exemplo.com`, captchaToken: 'ok' }, '198.51.100.9');
    }
    await call(fns.requestSignupCode, { email: 'p19@exemplo.com', captchaToken: 'ok' }, '198.51.100.9');
    await expectReason(call(fns.requestSignupCode, { email: 'p20@exemplo.com', captchaToken: 'ok' }, '198.51.100.9'), 'resource-exhausted', 'too-many-codes');
  });

  test('e-mail que já tem conta recebe aviso, não código, e a resposta não muda', async () => {
    users.g = { uid: 'g', email: EMAIL, emailVerified: true, providerData: [{ providerId: 'google.com' }] };
    const res = await call(fns.requestSignupCode, { email: EMAIL, captchaToken: 'ok' });
    assert.equal(res.sent, true);
    assert.match(mails[0].subject, /já tem uma conta/);
    assert.equal(/\d{6}/.test(mails[0].text), false, 'nenhum código no aviso');
    await expectReason(call(fns.completeSignup, signupData('123456')), 'failed-precondition', 'code-missing');
  });

  test('conta antiga nunca confirmada do mesmo e-mail é reaproveitada (mesmo uid)', async () => {
    users.velha = { uid: 'velha', email: EMAIL, emailVerified: false, providerData: [{ providerId: 'password' }] };
    await call(fns.requestSignupCode, { email: EMAIL, captchaToken: 'ok' });
    assert.match(mails[0].subject, /código/);
    const res = await call(fns.completeSignup, signupData(lastCode()));
    assert.equal(res.created, false);
    assert.equal(users.velha.emailVerified, true);
    assert.equal(users.velha.password, 'fita magnetica azul');
    assert.equal(Object.keys(users).length, 1);
  });

  test('valida senha e nome no servidor', async () => {
    await call(fns.requestSignupCode, { email: EMAIL, captchaToken: 'ok' });
    await expectReason(call(fns.completeSignup, signupData(lastCode(), { password: 'curta' })), 'invalid-argument', 'weak-password');
    await expectReason(call(fns.completeSignup, signupData(lastCode(), { displayName: 'x' })), 'invalid-argument', 'invalid-name');
    await expectReason(call(fns.completeSignup, signupData('12')), 'invalid-argument', 'code-format');
  });
});
