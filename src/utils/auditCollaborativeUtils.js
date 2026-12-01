/**
 * Utilidades para el Sistema de Trabajo Colaborativo por Versiones (Fork & Merge)
 * Estructura canónica:
 * {
 *   id, companyName, mode: 'single' | 'collaborative', maxAuditors: 1 | 2,
 *   auditors: [{ uid, name, email, role }],
 *   drafts: { [uid]: { answers: {}, progress: 0, updatedAt: '' } },
 *   officialVersion: { isPublished: false, mergedAt: null, mergedBy: null, answers: {} }
 * }
 */

/**
 * Normaliza nombres o cadenas para comparación segura
 */
export const cleanText = (str) => {
  if (!str) return '';
  return str.toString().trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
};

/**
 * Determina si un UID es sintético/legacy en lugar de un UID real de Firebase Auth
 */
const isSyntheticUid = (uid) => {
  if (!uid) return true;
  const u = uid.toString().trim().toLowerCase();
  return (
    u === 'auditor_main' ||
    u === 'auditor_creator' ||
    u === 'auditor_1' ||
    u === 'auditor_2' ||
    u === 'colleague_uid' ||
    u.startsWith('auditor_co_') ||
    u.startsWith('auditor_') ||
    u.includes('@') ||
    u.includes('_')
  );
};

/**
 * Comprueba de forma ESTRICTA si un objeto de auditor representa la cuenta actualmente autenticada.
 * Regla de aislamiento: Dos cuentas con distinto correo o distinto UID real de Firebase
 * SIEMPRE son personas/versiones independientes, sin importar similitud de nombres.
 */
export const isSameAuditor = (auditorObj, currentUid, currentEmail, currentName) => {
  if (!auditorObj) return false;

  const aUid = (auditorObj.uid || auditorObj.ownerUid || '').toString().trim();
  const aEmail = cleanText(auditorObj.email || auditorObj.ownerEmail);
  const aName = cleanText(auditorObj.name || auditorObj.auditorName || auditorObj.ownerName);

  const myUid = (currentUid || '').toString().trim();
  const myEmail = cleanText(currentEmail);
  const myName = cleanText(currentName);

  // 1. Si ambos tienen correo electrónico, el correo decide estrictamente la identidad de la cuenta
  if (aEmail && myEmail) {
    return aEmail === myEmail;
  }

  // 2. Coincidencia exacta por UID
  if (aUid && myUid) {
    if (aUid === myUid) return true;
    // Si ambos son UIDs reales de Firebase distintos, son cuentas distintas
    if (!isSyntheticUid(aUid) && !isSyntheticUid(myUid)) {
      return false;
    }
  }

  // 3. Si uno tiene email y el otro tiene UID igual al email
  if (aUid && myEmail && cleanText(aUid) === myEmail) return true;
  if (aEmail && myUid && aEmail === cleanText(myUid)) return true;

  // 4. Solo para registros legacy sin email ni UID real de Firebase: coincidencia EXACTA de nombre completo
  if (!aEmail && isSyntheticUid(aUid) && aName && myName) {
    if (aName === myName) return true;
  }

  return false;
};

/**
 * Calcula el total de preguntas a partir de las secciones
 */
export const getTotalQuestionsCount = (customSections) => {
  if (!customSections || typeof customSections !== 'object') return 0;
  return Object.values(customSections).reduce((acc, sec) => {
    return acc + (Array.isArray(sec) ? sec.length : 0);
  }, 0);
};

/**
 * Calcula el progreso (%) a partir del mapa de respuestas
 */
export const calculateProgressFromAnswers = (answers = {}, totalQuestions = 0) => {
  if (!answers || typeof answers !== 'object') return 0;
  const answeredCount = Object.values(answers).filter(a => {
    if (!a) return false;
    return a.score !== undefined && a.score !== null && a.score !== '' ||
      a.evaluacion !== undefined && a.evaluacion !== null && a.evaluacion !== '';
  }).length;

  if (totalQuestions <= 0) return answeredCount > 0 ? 100 : 0;
  return Math.min(100, Math.round((answeredCount / totalQuestions) * 100));
};

/**
 * Normaliza cualquier auditoría (antigua o nueva) a la estructura canónica
 */
export const normalizeAudit = (rawAudit, _currentUser = null) => {
  if (!rawAudit) return null;

  const data = rawAudit.data || rawAudit;
  const auditId = rawAudit.id || 'temp_audit_id';
  const companyName = rawAudit.companyName || rawAudit.nombreEmpresa || data.introData?.nombreEmpresa || 'Empresa';

  // 1. Obtener o inferir lista de auditores
  let auditors = Array.isArray(rawAudit.auditors)
    ? [...rawAudit.auditors]
    : (Array.isArray(data.auditors) ? [...data.auditors] : []);

  if (auditors.length === 0) {
    const evals = data.evaluations || rawAudit.evaluations || {};
    const evalEntries = Object.entries(evals);
    if (evalEntries.length > 0) {
      auditors = evalEntries.map(([uid, ev]) => ({
        uid,
        name: ev.auditorName || 'Auditor',
        email: ev.email || '',
        role: ev.role || 'Auditor'
      }));
    } else {
      const ownerName = (data.actor?.nombreAuditor || rawAudit.actor?.nombreAuditor || '').trim();
      if (ownerName.toLowerCase().includes(' y ') || ownerName.toLowerCase().includes(' & ')) {
        const parts = ownerName.split(/\s+[yY&]\s+/);
        auditors = [
          { uid: 'auditor_1', name: parts[0].trim(), email: '', role: data.actor?.rol || 'Auditor Líder' },
          { uid: 'auditor_2', name: parts[1].trim(), email: '', role: 'Co-Auditor' }
        ];
      } else if (ownerName) {
        auditors = [{ uid: 'auditor_main', name: ownerName, email: '', role: data.actor?.rol || 'Auditor' }];
      }
    }
  }

  // 2. Modo y Límite de Auditores
  const rawMode = rawAudit.mode || data.mode;
  const mode = rawMode || (auditors.length > 1 ? 'collaborative' : 'single');
  const maxAuditors = rawAudit.maxAuditors || (mode === 'single' ? 1 : 2);

  // Asegurar que si es single, el array de auditors no exceda 1
  if (mode === 'single' && auditors.length > 1) {
    auditors = [auditors[0]];
  } else if (auditors.length > 2) {
    auditors = auditors.slice(0, 2);
  }

  // 3. Borradores y resumen por UID
  let drafts = rawAudit.drafts || data.drafts || {};
  const draftsSummary = rawAudit.draftsSummary || data.draftsSummary || {};

  // Si existen entradas en draftsSummary, incorporarlas
  Object.entries(draftsSummary).forEach(([uid, summ]) => {
    if (!drafts[uid]) {
      drafts[uid] = {
        answers: {},
        progress: summ.progress || 0,
        answeredCount: summ.answeredCount || 0,
        totalQuestions: summ.totalQuestions || 0,
        updatedAt: summ.updatedAt || rawAudit.lastModified || new Date().toISOString()
      };
    }
  });

  if (Object.keys(drafts).length === 0) {
    drafts = {};
    const evals = data.evaluations || rawAudit.evaluations || {};
    if (Object.keys(evals).length > 0) {
      Object.entries(evals).forEach(([uid, ev]) => {
        const ans = ev.answers || {};
        drafts[uid] = {
          answers: ans,
          progress: ev.progress !== undefined ? ev.progress : calculateProgressFromAnswers(ans),
          updatedAt: ev.updatedAt || rawAudit.lastModified || new Date().toISOString()
        };
      });
    } else if (data.responses && Object.keys(data.responses).length > 0) {
      const firstUid = auditors[0]?.uid || 'auditor_main';
      drafts[firstUid] = {
        answers: { ...data.responses },
        progress: calculateProgressFromAnswers(data.responses),
        updatedAt: rawAudit.lastModified || new Date().toISOString()
      };
    }
  }

  // Asegurar que cada auditor tenga al menos una entrada de borrador
  auditors.forEach(aud => {
    if (!drafts[aud.uid]) {
      drafts[aud.uid] = {
        answers: {},
        progress: 0,
        updatedAt: rawAudit.lastModified || new Date().toISOString()
      };
    }
  });

  // 4. Versión oficial consolidada
  let officialVersion = rawAudit.officialVersion || data.officialVersion || null;
  if (!officialVersion) {
    const finalA = data.finalAudit || rawAudit.finalAudit || {};
    const isPub = finalA.status === 'consolidated' && finalA.answers && Object.keys(finalA.answers).length > 0;
    officialVersion = {
      isPublished: !!isPub,
      mergedAt: finalA.consolidatedAt || null,
      mergedBy: finalA.consolidatedBy || null,
      answers: finalA.answers || {}
    };
  }

  return {
    ...rawAudit,
    id: auditId,
    companyName,
    nombreEmpresa: companyName,
    mode,
    maxAuditors,
    auditors,
    drafts,
    officialVersion,
    data: {
      ...data,
      companyName,
      mode,
      maxAuditors,
      auditors,
      drafts,
      officialVersion
    }
  };
};

/**
 * Obtiene el colega real de una auditoría para el usuario actual, evitando toda auto-referencia
 */
export const getColleagueFromAudit = (audit, currentUid, currentEmail, currentName) => {
  if (!audit) return null;
  const norm = normalizeAudit(audit);
  if (!norm) return null;

  const auditors = norm.auditors || [];
  // 1. Buscar en lista de auditores normalizada
  let colleague = auditors.find(aud => !isSameAuditor(aud, currentUid, currentEmail, currentName));

  // 2. Si no se encontró, buscar en draftsSummary
  if (!colleague && audit.draftsSummary) {
    const summaryEntries = Object.entries(audit.draftsSummary);
    for (const [sUid, summ] of summaryEntries) {
      if (!isSameAuditor({ uid: sUid, email: summ.ownerEmail, name: summ.ownerName }, currentUid, currentEmail, currentName)) {
        colleague = {
          uid: sUid,
          name: summ.ownerName || 'Co-Auditor',
          email: summ.ownerEmail || '',
          role: 'Co-Auditor'
        };
        break;
      }
    }
  }

  // 3. Si sigue sin encontrarse, buscar en drafts
  if (!colleague && norm.drafts) {
    const draftKeys = Object.keys(norm.drafts);
    for (const dUid of draftKeys) {
      if (!isSameAuditor({ uid: dUid }, currentUid, currentEmail, currentName)) {
        colleague = { uid: dUid, name: 'Co-Auditor', email: '', role: 'Co-Auditor' };
        break;
      }
    }
  }

  if (!colleague) return null;

  const colleagueDraft = norm.drafts?.[colleague.uid] || {};
  const summ = audit.draftsSummary?.[colleague.uid];

  return {
    uid: colleague.uid,
    auditorName: colleague.name || 'Co-Auditor',
    name: colleague.name || 'Co-Auditor',
    email: colleague.email || summ?.ownerEmail || '',
    role: colleague.role || 'Co-Auditor',
    answers: colleagueDraft.answers || {},
    answeredCount: summ?.answeredCount || colleagueDraft.answeredCount || 0,
    totalQuestions: summ?.totalQuestions || colleagueDraft.totalQuestions || 0,
    progress: summ?.progress !== undefined ? summ.progress : (colleagueDraft.progress || 0),
    updatedAt: summ?.updatedAt || colleagueDraft.updatedAt || null
  };
};

/**
 * Obtiene el borrador propio del usuario actual en la auditoría.
 * NUNCA retorna el borrador de otro auditor si la cuenta actual aún no tiene uno.
 */
export const getMyDraftFromAudit = (audit, currentUid, currentEmail, currentName) => {
  if (!audit) return { uid: currentUid, answers: {}, progress: 0, exists: false };
  const norm = normalizeAudit(audit);
  if (!norm) return { uid: currentUid, answers: {}, progress: 0, exists: false };

  const auditors = norm.auditors || [];
  const myAuditor = auditors.find(aud => isSameAuditor(aud, currentUid, currentEmail, currentName));

  if (!myAuditor && !norm.drafts?.[currentUid]) {
    return {
      uid: currentUid,
      answers: {},
      progress: 0,
      updatedAt: null,
      exists: false
    };
  }

  const uid = myAuditor?.uid || currentUid;
  const myDraft = norm.drafts?.[currentUid] || norm.drafts?.[uid] || {};

  return {
    uid,
    answers: myDraft.answers || {},
    progress: myDraft.progress || 0,
    updatedAt: myDraft.updatedAt || null,
    exists: Object.keys(myDraft.answers || {}).length > 0
  };
};

/**
 * Fusión automática de dos borradores
 * Si coinciden scores, toma el score y combina observaciones/evidencias.
 * Si hay discrepancia, predefine el promedio o marca para resolución en modal.
 */
export const autoMergeDraftAnswers = (answersA = {}, answersB = {}) => {
  const allKeys = Array.from(new Set([...Object.keys(answersA), ...Object.keys(answersB)]));
  const merged = {};
  let totalMatches = 0;
  let totalDiscrepancies = 0;

  allKeys.forEach(key => {
    const a = answersA[key];
    const b = answersB[key];

    const scoreA = a?.score !== undefined ? Number(a.score) : (a?.evaluacion !== undefined ? Number(a.evaluacion) : null);
    const scoreB = b?.score !== undefined ? Number(b.score) : (b?.evaluacion !== undefined ? Number(b.evaluacion) : null);

    const commentA = a?.comment || a?.observaciones || '';
    const commentB = b?.comment || b?.observaciones || '';

    const evidenceA = a?.evidence || a?.evidencia || '';
    const evidenceB = b?.evidence || b?.evidencia || '';

    if (scoreA !== null && scoreB !== null) {
      if (scoreA === scoreB) {
        totalMatches++;
        merged[key] = {
          score: scoreA,
          evaluacion: scoreA,
          comment: commentA || commentB,
          observaciones: commentA || commentB,
          evidence: evidenceA || evidenceB,
          evidencia: evidenceA || evidenceB,
          status: 'match'
        };
      } else {
        totalDiscrepancies++;
        // Pre-consenso inicial: promedio redondeado o prioridad
        const avg = Math.round((scoreA + scoreB) / 2);
        merged[key] = {
          score: avg,
          evaluacion: avg,
          comment: commentA ? (commentB ? `${commentA} | ${commentB}` : commentA) : commentB,
          observaciones: commentA ? (commentB ? `${commentA} | ${commentB}` : commentA) : commentB,
          evidence: evidenceA || evidenceB,
          evidencia: evidenceA || evidenceB,
          status: 'discrepancy',
          scoreA,
          scoreB
        };
      }
    } else if (scoreA !== null) {
      merged[key] = {
        score: scoreA,
        evaluacion: scoreA,
        comment: commentA,
        observaciones: commentA,
        evidence: evidenceA,
        evidencia: evidenceA,
        status: 'single_a'
      };
    } else if (scoreB !== null) {
      merged[key] = {
        score: scoreB,
        evaluacion: scoreB,
        comment: commentB,
        observaciones: commentB,
        evidence: evidenceB,
        evidencia: evidenceB,
        status: 'single_b'
      };
    }
  });

  return {
    answers: merged,
    totalMatches,
    totalDiscrepancies,
    totalEvaluated: allKeys.length
  };
};

