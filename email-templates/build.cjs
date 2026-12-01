#!/usr/bin/env node
/**
 * Modelos dos e-mails do Firebase Auth (redefinir senha, confirmar e-mail, aviso de troca
 * de e-mail). Gera, para cada um, o HTML para colar no console (<nome>.html, com as
 * variáveis do Firebase) e uma prévia preenchida (preview/, fora do git).
 *
 * O Firebase não deixa gravar o texto dos modelos nem a URL de ação pela API neste projeto
 * (EMAIL_TEMPLATE_UPDATE_NOT_ALLOWED): isso se faz no console, em Authentication →
 * Templates. Pela API só vai o idioma padrão (--apply).
 *
 *   node backend/email-templates/build.cjs           # gera os arquivos
 *   node backend/email-templates/build.cjs --apply   # também grava o idioma padrão pt-BR
 *
 * Usa as credenciais padrão do gcloud (gcloud auth application-default login).
 * Variáveis do Firebase: %LINK%, %EMAIL%, %NEW_EMAIL%, %APP_NAME%, %DISPLAY_NAME%.
 * HTML de e-mail: tabelas e estilo inline, que é o que Gmail, Outlook e Apple Mail entendem.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');

const PROJECT = 'hub-rpg-5f3e2';
const ACTION_URL = 'https://limboos.web.app/conta/acao';
const SENDER = 'LimboOS';
const SUPPORT = 'marcelop.smile@gmail.com';

const C = {
  page: '#0d0e10',
  card: '#17181b',
  sunken: '#101113',
  line: '#26282c',
  text: '#e8e4dc',
  muted: '#a3a09a',
  faint: '#6f6c67',
  accent: '#ff8c00',
  onAccent: '#1a0d00',
};
const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const MONO = "'SFMono-Regular', Menlo, Consolas, 'Liberation Mono', monospace";

function layout({ preheader, title, intro, button, after, footnote }) {
  const btn = button
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:28px 0 8px;">
        <tr><td bgcolor="${C.accent}" style="border-radius:6px;">
          <a href="%LINK%" target="_blank" style="display:inline-block;padding:14px 28px;font-family:${FONT};font-size:14px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:${C.onAccent};text-decoration:none;border-radius:6px;">${button}</a>
        </td></tr>
      </table>
      <p style="margin:20px 0 6px;font-family:${FONT};font-size:12px;line-height:1.55;color:${C.faint};">Se o botão não abrir, copie este endereço no navegador:</p>
      <p style="margin:0;font-family:${MONO};font-size:11px;line-height:1.5;color:${C.muted};word-break:break-all;"><a href="%LINK%" style="color:${C.muted};text-decoration:underline;">%LINK%</a></p>`
    : '';
  return `<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark light"><title>${title}</title></head>
<body style="margin:0;padding:0;background:${C.page};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${preheader}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.page}" style="background:${C.page};">
  <tr><td align="center" style="padding:32px 16px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px;">
      <tr><td style="padding:0 4px 18px;font-family:${FONT};font-size:22px;font-weight:800;letter-spacing:-0.01em;color:${C.text};">Limbo<span style="color:${C.accent};">OS</span></td></tr>
      <tr><td bgcolor="${C.card}" style="background:${C.card};border-radius:10px;padding:32px 28px;">
        <h1 style="margin:0 0 14px;font-family:${FONT};font-size:21px;line-height:1.3;font-weight:700;color:${C.text};">${title}</h1>
        <p style="margin:0;font-family:${FONT};font-size:15px;line-height:1.6;color:${C.muted};">${intro}</p>
        ${btn}
        ${after ? `<p style="margin:24px 0 0;font-family:${FONT};font-size:14px;line-height:1.6;color:${C.muted};">${after}</p>` : ''}
      </td></tr>
      <tr><td style="padding:20px 4px 0;font-family:${FONT};font-size:12px;line-height:1.6;color:${C.faint};">
        ${footnote}<br>
        Dúvidas: <a href="mailto:${SUPPORT}" style="color:${C.faint};">${SUPPORT}</a>. Este e-mail foi enviado automaticamente; respostas não são lidas.
      </td></tr>
    </table>
  </td></tr>
</table>
</body></html>`;
}

const emailChip = `<span style="font-family:${MONO};font-size:13px;color:${C.text};background:${C.sunken};padding:2px 6px;border-radius:4px;">%EMAIL%</span>`;

const TEMPLATES = {
  resetPasswordTemplate: {
    subject: 'Defina sua senha do LimboOS',
    body: layout({
      preheader: 'Use o link para criar uma senha nova. Ele vale por 1 hora.',
      title: 'Defina sua senha',
      intro: `Recebemos um pedido para criar uma senha nova para a conta ${emailChip}. Clique no botão e escolha a senha na página que abrir.`,
      button: 'Definir senha',
      after: 'O link vale por 1 hora e só pode ser usado uma vez. Depois de salvar, você entra com este e-mail e a senha nova.',
      footnote: 'Não pediu? Ignore este e-mail: sua senha atual continua valendo e ninguém entra sem ela.',
    }),
  },
  verifyEmailTemplate: {
    subject: 'Confirme seu e-mail no LimboOS',
    body: layout({
      preheader: 'Clique no link para confirmar que este e-mail é seu.',
      title: 'Confirme seu e-mail',
      intro: `Para usar este endereço (${emailChip}) na sua conta do LimboOS, confirme que ele é seu.`,
      button: 'Confirmar e-mail',
      after: 'É assim que sabemos que o endereço é seu. Depois de confirmar, volte ao app; a tela libera sozinha.',
      footnote: 'Não foi você? Ignore este e-mail: sem a confirmação, nada muda.',
    }),
  },
  changeEmailTemplate: {
    subject: 'O e-mail da sua conta do LimboOS mudou',
    body: layout({
      preheader: 'Se não foi você, desfaça a troca pelo link.',
      title: 'O e-mail de acesso mudou',
      intro: `O login da sua conta passou de ${emailChip} para <span style="font-family:${MONO};font-size:13px;color:${C.text};">%NEW_EMAIL%</span>.`,
      button: 'Não fui eu: desfazer',
      after: 'Se foi você, não precisa fazer nada.',
      footnote: 'Ao desfazer, o e-mail anterior volta e enviamos um link para você trocar a senha.',
    }),
  },
};

function writePreviews() {
  const out = path.join(__dirname, 'preview');
  fs.mkdirSync(out, { recursive: true });
  for (const [name, tpl] of Object.entries(TEMPLATES)) {
    fs.writeFileSync(path.join(__dirname, `${name}.html`), `${tpl.body}\n`);
    const html = tpl.body
      .replaceAll('%LINK%', `${ACTION_URL}?mode=exemplo&oobCode=EXEMPLO`)
      .replaceAll('%EMAIL%', 'voce@exemplo.com')
      .replaceAll('%NEW_EMAIL%', 'novo@exemplo.com')
      .replaceAll('%APP_NAME%', SENDER)
      .replaceAll('%DISPLAY_NAME%', 'Agente');
    fs.writeFileSync(path.join(out, `${name}.html`), html);
  }
  console.log('prévias em', out);
  for (const [name, tpl] of Object.entries(TEMPLATES)) console.log(`${name}: assunto "${tpl.subject}" → ${name}.html`);
}

async function patch(token, body, mask) {
  const res = await fetch(`https://identitytoolkit.googleapis.com/admin/v2/projects/${PROJECT}/config?updateMask=${mask.join(',')}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'x-goog-user-project': PROJECT, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error?.message || res.statusText);
  return data;
}

/** Só o idioma padrão: texto dos modelos e URL de ação são editados no console. */
async function apply() {
  const token = execSync('gcloud auth application-default print-access-token', { encoding: 'utf8' }).trim();
  const data = await patch(token, { notification: { defaultLocale: 'pt-BR' } }, ['notification.defaultLocale']);
  console.log('idioma padrão:', data.notification.defaultLocale);
}

writePreviews();
if (process.argv.includes('--apply')) apply().catch((e) => { console.error('ERRO:', e.message); process.exit(1); });
