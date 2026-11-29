// Pedido de exclusão dos eventos do Google Analytics ligados a um uid (Política, seção 7).
// Usa a API Admin do GA4 (properties.submitUserDeletion). Precisa de:
//   - GA4_PROPERTY_ID em functions/.env (só os números do ID da propriedade);
//   - a conta de serviço das Functions como Editor na propriedade do GA.
// Sem a variável, a etapa é pulada e a exclusão da conta segue normalmente.
const { GoogleAuth } = require('google-auth-library');

const SCOPE = 'https://www.googleapis.com/auth/analytics.edit';

let fetcher = null;

/** Os testes injetam um envio falso; null volta ao cliente real. */
function setAnalyticsDeletionForTests(fn) {
  fetcher = fn || null;
}

async function defaultFetcher(url, body) {
  const auth = new GoogleAuth({ scopes: [SCOPE] });
  const client = await auth.getClient();
  const res = await client.request({ url, method: 'POST', data: body });
  return res.data;
}

/**
 * Pede ao GA4 que apague os dados do uid. Nunca lança: devolve
 * 'requested', 'skipped' (sem propriedade configurada) ou 'failed'.
 */
async function requestAnalyticsUserDeletion(uid) {
  const propertyId = String(process.env.GA4_PROPERTY_ID || '').trim();
  if (!uid || !/^\d+$/.test(propertyId)) return 'skipped';
  const url = `https://analyticsadmin.googleapis.com/v1alpha/properties/${propertyId}:submitUserDeletion`;
  try {
    await (fetcher || defaultFetcher)(url, { userId: uid });
    return 'requested';
  } catch (err) {
    console.error('[deleteMyAccount] exclusão no Google Analytics falhou:', err?.message || err);
    return 'failed';
  }
}

module.exports = { requestAnalyticsUserDeletion, setAnalyticsDeletionForTests };
