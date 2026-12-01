/**
 * Servicio Especializado de Borradores en Subcolecciones Independientes de Firestore
 * Arquitectura canónica:
 * - Documento principal: auditorias/{auditId} (metadatos, estructura, officialVersion, draftsSummary)
 * - Subcolección aislada: auditorias/{auditId}/drafts/{userId} (respuestas exclusivas del auditor)
 */
import { collection, doc, setDoc, getDoc, getDocs, updateDoc, onSnapshot } from "firebase/firestore";
import { cleanText, isSameAuditor } from "./auditCollaborativeUtils";

/**
 * Normaliza una respuesta individual garantizando congruencia entre campos
 */
export const normalizeDraftAnswer = (raw) => {
  if (!raw || typeof raw !== 'object') return null;
  const scoreRaw = raw.score !== undefined ? raw.score : raw.evaluacion;
  const score = (scoreRaw !== undefined && scoreRaw !== null && scoreRaw !== '') ? Number(scoreRaw) : null;
  const notes = (raw.notes !== undefined ? raw.notes : (raw.observaciones || '')).toString();
  const evidence = (raw.evidence !== undefined ? raw.evidence : (raw.evidencia || '')).toString();

  return {
    score,
    evaluacion: score,
    notes,
    observaciones: notes,
    evidence,
    evidencia: evidence,
    updatedAt: raw.updatedAt || new Date().toISOString()
  };
};

/**
 * Construye el objeto canónico de un borrador según la especificación
 */
export const buildDraftDoc = (ownerUid, ownerName, ownerEmail, responses = {}, totalQuestions = 0) => {
  const answers = {};
  let answeredCount = 0;

  Object.entries(responses || {}).forEach(([key, val]) => {
    const norm = normalizeDraftAnswer(val);
    if (norm) {
      answers[key] = norm;
      if (norm.score !== null) {
        answeredCount++;
      }
    }
  });

  const total = Number(totalQuestions) > 0 ? Number(totalQuestions) : 0;
  const progress = total > 0 ? Math.min(100, Math.round((answeredCount / total) * 100)) : (answeredCount > 0 ? 100 : 0);
  const now = new Date().toISOString();

  return {
    ownerUid: (ownerUid || 'auditor_main').toString(),
    ownerName: (ownerName || 'Auditor').trim(),
    ownerEmail: (ownerEmail || '').trim(),
    answers,
    answeredCount,
    totalQuestions: total,
    progress,
    updatedAt: now
  };
};

/**
 * Guarda el borrador del auditor en su subcolección aislada audits/{auditId}/drafts/{userId}
 * y actualiza de forma atómica y ligera el resumen en el documento padre sin sobreescrituras.
 */
export const saveUserDraftToFirestore = async (db, auditId, ownerUid, ownerName, ownerEmail, responses, totalQuestions) => {
  if (!db || !auditId || !ownerUid) return null;

  try {
    const draftDoc = buildDraftDoc(ownerUid, ownerName, ownerEmail, responses, totalQuestions);
    const draftRef = doc(db, "auditorias", auditId, "drafts", ownerUid);

    // 1. Guardar en la subcolección independiente (Cero colisiones)
    await setDoc(draftRef, draftDoc, { merge: true });

    // 2. Actualizar metadatos en documento padre (NUNCA responses)
    const parentRef = doc(db, "auditorias", auditId);
    const summary = {
      ownerUid: draftDoc.ownerUid,
      ownerName: draftDoc.ownerName,
      ownerEmail: draftDoc.ownerEmail,
      answeredCount: draftDoc.answeredCount,
      totalQuestions: draftDoc.totalQuestions,
      progress: draftDoc.progress,
      updatedAt: draftDoc.updatedAt
    };

    updateDoc(parentRef, {
      lastModified: draftDoc.updatedAt,
      [`draftsSummary.${ownerUid}`]: summary
    }).catch(err => {
      console.warn("No se pudo actualizar draftsSummary en doc padre:", err);
    });

    return draftDoc;
  } catch (err) {
    console.error("Error guardando borrador en subcolección:", err);
    throw err;
  }
};

/**
 * Resuelve el mejor nombre legible para mostrar una cuenta de auditor (nunca "Auditor" genérico si existe nombre o correo)
 */
export const resolveAccountDisplayName = (name, email, fallbackUid = '') => {
  const cleanName = (name || '').toString().trim();
  const cleanEmail = (email || '').toString().trim();
  const genericNames = ['auditor', 'auditor principal', 'co-auditor', 'colega', 'invitado', 'auditor 2'];

  if (cleanName && !genericNames.includes(cleanName.toLowerCase())) {
    return cleanName;
  }
  if (cleanEmail) {
    return cleanEmail;
  }
  if (cleanName) return cleanName;
  return fallbackUid || 'Otra cuenta';
};

/**
 * Deduplica un mapa de borradores por cuenta (correo electrónico o UID),
 * conservando la entrada más completa cuando existan alias migrados.
 */
export const deduplicateDraftsMap = (draftsMap = {}) => {
  if (!draftsMap || typeof draftsMap !== 'object') return {};

  const byIdentity = new Map();
  Object.entries(draftsMap).forEach(([docId, draft]) => {
    if (!draft || typeof draft !== 'object') return;
    const ownerEmail = cleanText(draft.ownerEmail);
    const ownerUid = (draft.ownerUid || docId || '').toString().trim();
    const identityKey = ownerEmail || ownerUid || docId;

    const existing = byIdentity.get(identityKey);
    const currentAnsCount = Object.keys(draft.answers || {}).length;
    const existingAnsCount = existing ? Object.keys(existing.draft.answers || {}).length : -1;

    // Preferir el documento con más respuestas o cuyo docId no sea el correo (UID real)
    const currentIsEmailId = docId.includes('@');
    const existingIsEmailId = existing ? existing.docId.includes('@') : true;

    if (
      !existing ||
      currentAnsCount > existingAnsCount ||
      (currentAnsCount === existingAnsCount && !currentIsEmailId && existingIsEmailId)
    ) {
      byIdentity.set(identityKey, {
        docId,
        draft: {
          ...draft,
          docId,
          ownerUid: ownerUid || docId,
          ownerName: resolveAccountDisplayName(draft.ownerName, draft.ownerEmail, ownerUid || docId),
          ownerEmail: (draft.ownerEmail || '').trim()
        }
      });
    }
  });

  const cleanMap = {};
  byIdentity.forEach(({ docId, draft }) => {
    cleanMap[docId] = draft;
  });
  return cleanMap;
};

/**
 * Carga todos los borradores de la subcolección auditorias/{auditId}/drafts
 * Si la subcolección está vacía, migra automáticamente datos legacy sin apropiarse del trabajo de otro auditor.
 */
export const fetchAuditDraftsFromFirestore = async (db, auditId, rawAuditData = null, _defaultUid = null) => {
  if (!db || !auditId) return {};

  try {
    const draftsCol = collection(db, "auditorias", auditId, "drafts");
    const snap = await getDocs(draftsCol);
    const rawDrafts = {};

    snap.forEach(d => {
      rawDrafts[d.id] = {
        ...d.data(),
        docId: d.id
      };
    });

    // Si ya existen borradores en la subcolección, retornarlos deduplicados limpiamente
    if (Object.keys(rawDrafts).length > 0) {
      return deduplicateDraftsMap(rawDrafts);
    }

    // MIGRACIÓN RETROCOMPATIBLE AUTOMÁTICA (solo cuando la subcolección está completamente vacía):
    if (rawAuditData) {
      const data = rawAuditData.data || rawAuditData;
      const evals = data.evaluations || rawAuditData.evaluations || {};

      if (Object.keys(evals).length > 0) {
        for (const [uid, ev] of Object.entries(evals)) {
          const answers = ev.answers || {};
          if (Object.keys(answers).length === 0) continue;
          const ownerName = resolveAccountDisplayName(ev.auditorName || ev.name, ev.email, uid);
          const ownerEmail = (ev.email || '').trim();
          const totalQ = Object.keys(answers).length;
          const draftDoc = buildDraftDoc(uid, ownerName, ownerEmail, answers, totalQ);
          try {
            await setDoc(doc(db, "auditorias", auditId, "drafts", uid), draftDoc, { merge: true });
            rawDrafts[uid] = { ...draftDoc, docId: uid };
          } catch (e) { }
        }
      } else if (data.responses && Object.keys(data.responses).length > 0) {
        // Nunca asignar respuestas legacy del creador al UID de un usuario distinto que solo está abriendo la auditoría
        const creatorUid = rawAuditData.createdByUid || data.actor?.uid || 'auditor_creator';
        const creatorEmail = (rawAuditData.createdByEmail || data.actor?.email || '').trim();
        const ownerName = resolveAccountDisplayName(data.actor?.nombreAuditor, creatorEmail, 'Creador');
        const totalQ = Object.keys(data.responses).length;
        const draftDoc = buildDraftDoc(creatorUid, ownerName, creatorEmail, data.responses, totalQ);
        try {
          await setDoc(doc(db, "auditorias", auditId, "drafts", creatorUid), draftDoc, { merge: true });
          rawDrafts[creatorUid] = { ...draftDoc, docId: creatorUid };
        } catch (e) { }
      }
    }

    return deduplicateDraftsMap(rawDrafts);
  } catch (err) {
    console.error("Error consultando subcolección de borradores:", err);
    return {};
  }
};

/**
 * Encuentra el borrador EXCLUSIVO del usuario actual (nunca retorna el borrador de otra cuenta)
 */
export const findUserDraft = (draftsMap = {}, currentUid = '', currentEmail = '', currentName = '') => {
  if (!draftsMap || typeof draftsMap !== 'object') return null;

  // 1. Coincidencia directa por currentUid
  if (currentUid && draftsMap[currentUid]) {
    const candidate = draftsMap[currentUid];
    // Verificar que el correo no pertenezca a otra cuenta
    if (!candidate.ownerEmail || !currentEmail || cleanText(candidate.ownerEmail) === cleanText(currentEmail)) {
      return candidate;
    }
  }

  // 2. Coincidencia estricta por email exacto
  if (currentEmail) {
    const cleanMail = cleanText(currentEmail);
    for (const d of Object.values(draftsMap)) {
      if (d && d.ownerEmail && cleanText(d.ownerEmail) === cleanMail) {
        return d;
      }
    }
  }

  // 3. Coincidencia estricta vía isSameAuditor (respetando aislamiento por email/UID)
  for (const [docId, d] of Object.entries(draftsMap)) {
    if (d && isSameAuditor({ uid: d.ownerUid || docId, email: d.ownerEmail, name: d.ownerName }, currentUid, currentEmail, currentName)) {
      return d;
    }
  }

  return null;
};

/**
 * Devuelve TODOS los borradores/cuentas de otros auditores (excluyendo al usuario actual),
 * siempre con su nombre real o cuenta de correo, nunca "Auditor" genérico.
 */
export const findAllColleagueDrafts = (audit, draftsMap = {}, currentUid = '', currentEmail = '', currentName = '') => {
  if (!audit) return [];

  const results = [];
  const seenKeys = new Set();

  const registerColleague = (entry) => {
    const isMe = isSameAuditor(
      { uid: entry.uid, email: entry.email, name: entry.name },
      currentUid,
      currentEmail,
      currentName
    );
    if (isMe) return;

    const dedupeKey = cleanText(entry.email) || (entry.uid || '').toString().trim();
    if (!dedupeKey || seenKeys.has(dedupeKey)) return;
    seenKeys.add(dedupeKey);

    const displayName = resolveAccountDisplayName(entry.name, entry.email, entry.uid);
    results.push({
      ...entry,
      name: displayName,
      auditorName: displayName,
      email: (entry.email || '').trim()
    });
  };

  // 1. Prioridad máxima: documentos reales en la subcolección drafts
  const cleanDrafts = deduplicateDraftsMap(draftsMap);
  Object.entries(cleanDrafts).forEach(([docId, draft]) => {
    const ansCount = draft.answeredCount !== undefined ? draft.answeredCount : Object.keys(draft.answers || {}).length;
    registerColleague({
      uid: docId,
      ownerUid: draft.ownerUid || docId,
      name: draft.ownerName || '',
      email: draft.ownerEmail || '',
      role: 'Auditor',
      answers: draft.answers || {},
      answeredCount: ansCount,
      totalQuestions: draft.totalQuestions || 0,
      progress: draft.progress || 0,
      updatedAt: draft.updatedAt || null,
      hasDraft: true
    });
  });

  // 2. Respaldo rápido (antes de terminar de leer subcolección): draftsSummary del documento padre
  Object.entries(audit.draftsSummary || {}).forEach(([uid, summary]) => {
    if (!summary) return;
    registerColleague({
      uid,
      ownerUid: summary.ownerUid || uid,
      name: summary.ownerName || '',
      email: summary.ownerEmail || '',
      role: 'Auditor',
      answers: {},
      answeredCount: summary.answeredCount || 0,
      totalQuestions: summary.totalQuestions || 0,
      progress: summary.progress || 0,
      updatedAt: summary.updatedAt || null,
      hasDraft: true
    });
  });

  // 3. Participantes predefinidos en audit.auditors (si aún no han empezado su borrador)
  const auditors = Array.isArray(audit.auditors) ? audit.auditors : (audit.data?.auditors || []);
  auditors.forEach(aud => {
    if (!aud) return;
    registerColleague({
      uid: aud.uid || aud.email || aud.name,
      ownerUid: aud.uid || '',
      name: aud.name || '',
      email: aud.email || '',
      role: aud.role || 'Co-Auditor',
      answers: {},
      answeredCount: 0,
      totalQuestions: 0,
      progress: 0,
      updatedAt: null,
      hasDraft: false
    });
  });

  // 4. Si aún no hay nada pero la auditoría legacy tenía data.actor de otra persona
  if (results.length === 0) {
    const actorName = (audit.data?.actor?.nombreAuditor || audit.actor?.nombreAuditor || '').trim();
    const actorEmail = (audit.createdByEmail || audit.data?.actor?.email || '').trim();
    if (actorName || actorEmail) {
      if (actorName.toLowerCase().includes(' y ') || actorName.toLowerCase().includes(' & ')) {
        const parts = actorName.split(/\s+[yY&]\s+/);
        parts.forEach((p, i) => {
          registerColleague({
            uid: `auditor_${i + 1}`,
            name: p.trim(),
            email: '',
            role: 'Co-Auditor',
            answers: {},
            answeredCount: 0,
            totalQuestions: 0,
            progress: 0,
            updatedAt: null,
            hasDraft: false
          });
        });
      } else {
        const hasLegacyResp = Object.keys(audit.data?.responses || audit.responses || {}).length > 0;
        registerColleague({
          uid: audit.createdByUid || 'auditor_creator',
          name: actorName,
          email: actorEmail,
          role: 'Creador',
          answers: audit.data?.responses || audit.responses || {},
          answeredCount: Object.keys(audit.data?.responses || audit.responses || {}).length,
          totalQuestions: 0,
          progress: hasLegacyResp ? 100 : 0,
          updatedAt: audit.lastModified || null,
          hasDraft: hasLegacyResp
        });
      }
    }
  }

  return results;
};

/**
 * Identifica al colega principal en una auditoría (compatibilidad retroactiva)
 */
export const findColleagueInAudit = (audit, draftsMap = {}, currentUid = '', currentEmail = '', currentName = '') => {
  const all = findAllColleagueDrafts(audit, draftsMap, currentUid, currentEmail, currentName);
  return all.length > 0 ? all[0] : null;
};
