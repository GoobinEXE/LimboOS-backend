/**
 * Proteção de quem joga (App Store, diretriz 1.2): denunciar conteúdo ou pessoa, sair de
 * uma mesa e bloqueá-la. Bloquear um contato do SMS é uma escrita do próprio cliente em
 * users/{uid}/blocks (regras do Firestore).
 *
 * As denúncias ficam em reports/{id}, coleção fechada ao cliente, e vão por e-mail para
 * REPORTS_TO (backend/functions/.env; sem ela, para GMAIL_USER). O trecho denunciado é
 * copiado pelo servidor: o mestre pode apagar a mensagem original depois.
 */
const { HttpsError } = require('firebase-functions/v2/https');
const logger = require('firebase-functions/logger');
const { getFirestore, FieldValue, Timestamp } = require('firebase-admin/firestore');
const { createCodeAttemptLimiter } = require('./codeAttempts');
const signup = require('./signup');

const REASONS = {
  sexual: 'Conteúdo sexual',
  violence: 'Violência ou ameaça real',
  harassment: 'Assédio ou perseguição',
  hate: 'Discriminação ou ódio',
  privacy: 'Dados pessoais expostos',
  copyright: 'Violação de direitos autorais',
  scam: 'Golpe ou pedido de senha',
  other: 'Outro motivo',
};
const KINDS = { table: 'Mesa', contact: 'Contato do SMS', intel: 'Item recebido' };
const MAX_REPORTS_PER_WINDOW = 10;
const MAX_NOTE = 1000;
const MAX_EXCERPTS = 10;
/** Denúncia guardada por 1 ano (Política, seção 6). */
const RETENTION_MS = 365 * 24 * 60 * 60 * 1000;

const escapeHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Documento de bloqueio da mesa em users/{uid}/blocks. */
const tableBlockId = (wsId) => `table_${wsId}`;

function createSafetyFunctions({ assertActiveAuth, getGmAccess, requireId, isId, hashToken, detachPlayer, workspaceLog, displayNameOf }) {
  // Aqui toda denúncia conta, não só erros: o limite evita enxurrada de e-mails.
  const limiter = createCodeAttemptLimiter({ hashToken, prefix: 'report', perUid: MAX_REPORTS_PER_WINDOW });

  async function assertParticipant(db, uid, wsId) {
    const [player, access] = await Promise.all([
      db.doc(`workspaces/${wsId}/players/${uid}`).get(),
      getGmAccess(uid, wsId),
    ]);
    if (!player.exists && !access) {
      throw new HttpsError('permission-denied', 'Você não participa desta mesa.');
    }
    return access;
  }

  /** Últimas mensagens do contato que a pessoa denunciante podia ler. */
  async function contactSnapshot(db, { uid, wsId, groupId, targetId, characterId, access }) {
    requireId(groupId, 'groupId');
    const groupRef = db.doc(`workspaces/${wsId}/groups/${groupId}`);
    const group = await groupRef.get();
    const data = group.data() || {};
    if (!group.exists || (!access && !(data.memberUids || []).includes(uid))) {
      throw new HttpsError('permission-denied', 'Você não participa desta conversa.');
    }
    const ownCharacter = isId(characterId)
      && (await db.doc(`users/${uid}/characters/${characterId}`).get()).exists ? characterId : null;
    const messages = await groupRef.collection('messages').orderBy('createdAt', 'desc').limit(200).get();
    const visible = messages.docs
      .map((d) => d.data())
      .filter((m) => m.senderId === targetId && (!m.recipientId || m.recipientId === ownCharacter));
    const slot = (data.characterSlots || []).find((s) => s?.characterId === targetId);
    return {
      // Contato sem vaga no esquadrão é NPC, escrito pelo mestre.
      reportedUid: slot?.uid || wsId,
      targetLabel: visible[0]?.senderName || null,
      excerpts: visible.slice(0, MAX_EXCERPTS).reverse().map((m) => String(m.text || '').slice(0, 500)),
    };
  }

  async function intelSnapshot(db, { wsId, targetId }) {
    const asset = (await db.doc(`workspaces/${wsId}/mediaAssets/${targetId}`).get()).data();
    return {
      reportedUid: wsId,
      targetLabel: asset?.title || null,
      excerpts: asset ? [String(asset.description || asset.content || '').slice(0, 500)].filter(Boolean) : [],
    };
  }

  function reportMail(id, report) {
    const rows = [
      ['Motivo', REASONS[report.reason]],
      ['Alvo', `${KINDS[report.kind]}: ${report.targetLabel || report.targetId}`],
      ['Mesa', `${report.workspaceName || '(sem nome)'} (${report.wsId})`],
      ['Conta denunciada', report.reportedUid],
      ['Quem denunciou', report.reporterUid],
      ['Relato', report.note || '(sem relato)'],
      ...report.excerpts.map((text, i) => [`Trecho ${i + 1}`, text]),
      ['Registro', `reports/${id}`],
    ];
    return {
      subject: `Denúncia no LimboOS: ${REASONS[report.reason]}`,
      text: `${rows.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\nAnalise em até 24 horas. Para suspender a conta: Console, Sistema, Contas da plataforma.`,
      html: signup.mailLayout({
        preheader: `${REASONS[report.reason]}. Analise em até 24 horas.`,
        title: 'Nova denúncia',
        body: rows.map(([k, v]) => signup.para(`<strong style="color:#e8e4dc;">${escapeHtml(k)}:</strong> ${escapeHtml(v)}`)).join(''),
        footnote: 'Analise em até 24 horas. Para suspender a conta: Console, Sistema, Contas da plataforma.',
      }),
    };
  }

  /** Falha no e-mail não derruba a denúncia: a rotina diária tenta de novo. */
  async function emailReport(ref, report) {
    const to = (process.env.REPORTS_TO || process.env.GMAIL_USER || '').trim();
    if (!to) {
      logger.error('[safety] REPORTS_TO e GMAIL_USER vazios: denúncia sem aviso por e-mail', ref.path);
      return;
    }
    try {
      await signup.sendMail({ to, ...reportMail(ref.id, report) });
      await ref.update({ emailed: true });
    } catch (err) {
      logger.error('[safety] a denúncia não saiu por e-mail', ref.path, err?.message);
    }
  }

  async function reportContent(request) {
    await assertActiveAuth(request);
    const uid = request.auth.uid;
    const { wsId, kind, reason, note, groupId, characterId } = request.data || {};
    requireId(wsId, 'wsId');
    if (!Object.hasOwn(KINDS, String(kind))) throw new HttpsError('invalid-argument', 'Tipo de denúncia inválido.');
    if (!Object.hasOwn(REASONS, String(reason))) throw new HttpsError('invalid-argument', 'Motivo inválido.');
    const targetId = kind === 'table' ? wsId : requireId(request.data.targetId, 'targetId');

    const db = getFirestore();
    const access = await assertParticipant(db, uid, wsId);
    await limiter.assertAllowed(db, request);

    const workspaceName = (await db.doc(`workspaces/${wsId}`).get()).data()?.name || null;
    const snapshot = kind === 'contact'
      ? await contactSnapshot(db, { uid, wsId, groupId, targetId, characterId, access })
      : kind === 'intel'
        ? await intelSnapshot(db, { wsId, targetId })
        : { reportedUid: wsId, targetLabel: workspaceName, excerpts: [] };

    const report = {
      kind,
      reason,
      note: typeof note === 'string' ? note.trim().slice(0, MAX_NOTE) : '',
      wsId,
      workspaceName,
      groupId: kind === 'contact' ? groupId : null,
      targetId,
      ...snapshot,
      reporterUid: uid,
    };
    const ref = await db.collection('reports').add({
      ...report,
      status: 'open',
      emailed: false,
      createdAt: FieldValue.serverTimestamp(),
      purgeAfter: Timestamp.fromMillis(Date.now() + RETENTION_MS),
    });
    await limiter.recordFailure(db, request);
    await emailReport(ref, report);
    return { success: true, reportId: ref.id };
  }

  /** Jogador sai da mesa. Com block, deixa também a co-mestria e recusa convites futuros dela. */
  async function leaveTable(request) {
    await assertActiveAuth(request);
    const uid = request.auth.uid;
    const wsId = requireId(request.data?.wsId, 'wsId');
    const block = request.data?.block === true;
    if (block && wsId === uid) {
      throw new HttpsError('invalid-argument', 'Não dá para bloquear a própria mesa.');
    }
    const db = getFirestore();
    const [player, member, workspace] = await Promise.all([
      db.doc(`workspaces/${wsId}/players/${uid}`).get(),
      db.doc(`workspaces/${wsId}/members/${uid}`).get(),
      db.doc(`workspaces/${wsId}`).get(),
    ]);
    if (!player.exists && !(block && member.exists)) {
      throw new HttpsError('failed-precondition', 'Você não joga nesta mesa.', { reason: 'not-in-table' });
    }
    const names = await displayNameOf(uid);
    const characters = await detachPlayer(wsId, uid, (batch) => {
      if (!block) return;
      batch.set(db.doc(`users/${uid}/blocks/${tableBlockId(wsId)}`), {
        kind: 'table',
        wsId,
        targetId: wsId,
        label: String(workspace.data()?.name || '').slice(0, 120),
        createdAt: FieldValue.serverTimestamp(),
      });
      if (member.exists) {
        batch.delete(member.ref);
        batch.set(db.doc(`users/${uid}/memberships/${wsId}`), { cogmCampaignIds: [] }, { merge: true });
      }
    });
    // O mestre vê só a saída; o bloqueio é assunto de quem bloqueou.
    await workspaceLog(wsId, {
      category: 'player_left',
      uid,
      username: names.displayName,
      message: 'Jogador saiu da mesa',
      metadata: { characters },
    });
    return { success: true, blocked: block };
  }

  /** Rotina diária: apaga denúncias vencidas e reenvia avisos que não saíram. */
  async function maintainReports() {
    const db = getFirestore();
    const expired = await db.collection('reports').where('purgeAfter', '<=', Timestamp.now()).limit(400).get();
    const batch = db.batch();
    expired.forEach((d) => batch.delete(d.ref));
    await batch.commit();
    const pending = await db.collection('reports').where('emailed', '==', false).limit(20).get();
    for (const doc of pending.docs) await emailReport(doc.ref, doc.data());
    return { purged: expired.size, retried: pending.size };
  }

  return { reportContent, leaveTable, maintainReports };
}

module.exports = { createSafetyFunctions, tableBlockId };
