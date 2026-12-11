const { normalizePhoneNumber, isUKLandline, canReceiveSMS } = require('./phoneNormalizer');

/**
 * Safely parses a JSON array (even if double-encoded as a string).
 */
const parseJsonArray = (raw) => {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    let curr = raw.trim();
    for (let i = 0; i < 3; i++) {
      if (!curr) return [];
      try {
        const parsed = JSON.parse(curr);
        if (Array.isArray(parsed)) return parsed;
        if (typeof parsed === 'string') {
          curr = parsed;
          continue;
        }
        return [];
      } catch {
        return [];
      }
    }
  }
  return [];
};

/**
 * Normalizes work order checklist tasks into:
 *   [{ id, text, completed, completedAt, completedBy }]
 */
const normalizeJobTasks = (rawTasks) => {
  const arr = parseJsonArray(rawTasks);
  const result = [];
  arr.forEach((item, idx) => {
    if (typeof item === 'string') {
      const text = item.trim();
      if (text) {
        result.push({
          id: `task_${idx + 1}`,
          text,
          completed: false,
          completedAt: null,
          completedBy: null,
        });
      }
      return;
    }
    if (item && typeof item === 'object') {
      const text = String(item.text || item.title || item.label || item.description || '').trim();
      if (!text) return;
      result.push({
        id: item.id ? String(item.id) : `task_${idx + 1}`,
        text,
        completed: Boolean(item.completed),
        completedAt: item.completed ? (item.completedAt || null) : null,
        completedBy: item.completed ? (item.completedBy || null) : null,
      });
    }
  });
  return result;
};

/**
 * Builds a plain-text summary from normalized task items.
 */
const tasksToDescription = (tasks) => {
  if (!Array.isArray(tasks) || tasks.length === 0) return '';
  return tasks.map((t) => t.text).filter(Boolean).join('\n');
};

/**
 * Normalizes a list of tenant/contact phone entries into:
 *   { primaryPhone: string, contactPhones: [{ name, phone }] }
 * Deduplicates by normalized phone number while keeping primaryPhone first.
 */
const normalizeContactPhones = (rawPhones, primaryPhone = '') => {
  const seen = new Map();
  const entries = [];

  const pushEntry = (phoneVal, nameVal = '') => {
    const trimmed = String(phoneVal || '').trim();
    if (!trimmed) return;
    const normalized = normalizePhoneNumber(trimmed) || trimmed;
    const dedupKey = normalized.replace(/\s+/g, '').toLowerCase();
    if (!dedupKey) return;
    const rawName = String(nameVal || '').trim();
    const nameLooksLikePhone = /^\+?[\d\s\-()]{7,}$/.test(rawName);
    const cleanName = nameLooksLikePhone ? '' : rawName;
    if (seen.has(dedupKey)) {
      const existing = seen.get(dedupKey);
      if (!existing.name && cleanName) {
        existing.name = cleanName;
      }
    } else {
      const entry = {
        name: cleanName,
        phone: normalized,
      };
      seen.set(dedupKey, entry);
      entries.push(entry);
    }
    if (nameLooksLikePhone) {
      pushEntry(rawName, '');
    }
  };

  if (primaryPhone) {
    pushEntry(primaryPhone, '');
  }

  let parsed = rawPhones;
  if (typeof rawPhones === 'string') {
    const trimmed = rawPhones.trim();
    if (trimmed.startsWith('[')) {
      parsed = parseJsonArray(trimmed);
    } else if (trimmed) {
      parsed = trimmed.split(/[,;\n]+/);
    } else {
      parsed = [];
    }
  }

  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (typeof item === 'string') {
        pushEntry(item, '');
      } else if (item && typeof item === 'object') {
        pushEntry(item.phone || item.number || item.contactPhone, item.name || item.label || '');
      }
    }
  }

  return {
    primaryPhone: entries[0]?.phone || '',
    contactPhones: entries,
  };
};

/**
 * Collects all unique SMS-capable mobile numbers from a work_order (+ optional resident) row.
 */
const collectSmsRecipients = (row = {}) => {
  const candidates = [];
  const addFrom = (raw) => {
    for (const entry of parseJsonArray(raw)) {
      if (typeof entry === 'string') candidates.push(entry);
      else if (entry && entry.phone) candidates.push(entry.phone);
    }
  };

  if (row.contact_phone) candidates.push(row.contact_phone);
  addFrom(row.contact_phones);
  if (row.live_contact_phone) candidates.push(row.live_contact_phone);
  addFrom(row.live_additional_phones);
  if (row.additional_phones) addFrom(row.additional_phones);

  const seen = new Set();
  const valid = [];
  for (const raw of candidates) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) continue;
    const norm = normalizePhoneNumber(trimmed) || trimmed;
    const key = norm.replace(/\s+/g, '').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (!isUKLandline(norm) && canReceiveSMS(norm)) {
      valid.push(norm);
    }
  }
  return valid;
};

/**
 * Parses work_orders.staff_notes into an immutable, append-only history array:
 *   [{ id, text, authorId, authorName, authorRole, createdAt, legacy }]
 * Backward-compatible with legacy plain-text staff_notes stored before JSON history.
 */
const parseStaffNotesHistory = (raw) => {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw
      .filter((item) => item && typeof item === 'object' && String(item.text || '').trim())
      .map((item, idx) => ({
        id: item.id ? String(item.id) : `note-${idx + 1}`,
        text: String(item.text).trim(),
        authorId: item.authorId ?? null,
        authorName: String(item.authorName || 'Staff').trim(),
        authorRole: item.authorRole || null,
        createdAt: item.createdAt || null,
        legacy: Boolean(item.legacy),
      }));
  }
  const str = String(raw).trim();
  if (!str) return [];
  if (str.startsWith('[')) {
    try {
      const parsed = JSON.parse(str);
      if (Array.isArray(parsed)) {
        return parseStaffNotesHistory(parsed);
      }
    } catch {
      // Fall through to legacy plain-text preservation
    }
  }
  return [
    {
      id: 'legacy-note',
      text: str,
      authorId: null,
      authorName: 'Previous Note',
      authorRole: null,
      createdAt: null,
      legacy: true,
    },
  ];
};

/**
 * Appends a new staff note entry with author identity and ISO timestamp
 * without overwriting or deleting any previous notes.
 */
const appendStaffNoteEntry = (existingRaw, newText, author = {}) => {
  const cleanText = String(newText || '').trim();
  const history = parseStaffNotesHistory(existingRaw);
  if (!cleanText) {
    return {
      history,
      serialized: history.length > 0 ? JSON.stringify(history) : '',
    };
  }
  const entry = {
    id: `note-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    text: cleanText,
    authorId: author.id ?? null,
    authorName: String(author.full_name || author.name || author.email || 'Staff').trim(),
    authorRole: author.role || null,
    createdAt: new Date().toISOString(),
    legacy: false,
  };
  const updated = [...history, entry];
  return {
    entry,
    history: updated,
    serialized: JSON.stringify(updated),
  };
};

/**
 * Formats staff notes history into a readable plain-text string for legacy consumers.
 */
const staffNotesHistoryToPlainText = (history) => {
  if (!Array.isArray(history) || history.length === 0) return '';
  return history.map((n) => n.text).filter(Boolean).join('\n');
};

module.exports = {
  parseJsonArray,
  normalizeJobTasks,
  tasksToDescription,
  normalizeContactPhones,
  collectSmsRecipients,
  parseStaffNotesHistory,
  appendStaffNoteEntry,
  staffNotesHistoryToPlainText,
};
