/**
 * Password protection for Dashboard and Reports.
 *
 * Permanent master password: "admin".
 * The owner may configure a primary password at any time.
 * Both the master password and primary password unlock Dashboard and Reports.
 * If the owner forgets their primary password, entering "admin" unlocks the section
 * and provides an option to reset the primary password.
 * The master password remains permanently "admin" and cannot be changed through settings.
 */
const crypto = require('crypto');

const MASTER_PASSWORD = 'admin';
const META_KEY = 'section_lock_password';
const MIN_LENGTH = 4;

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const digest = crypto.scryptSync(String(password), salt, 32).toString('hex');
  return `scrypt:${salt}:${digest}`;
}

function matchesHash(password, stored) {
  const [scheme, salt, digest] = String(stored).split(':');
  if (scheme !== 'scrypt' || !salt || !digest) return false;
  const expected = Buffer.from(digest, 'hex');
  const actual = crypto.scryptSync(String(password), salt, expected.length);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function storedHash(db) {
  const row = db.prepare('SELECT value FROM app_meta WHERE key = ?').get(META_KEY);
  return row ? row.value : null;
}

function isMaster(password) {
  if (typeof password !== 'string') return false;
  const actual = Buffer.from(password);
  const expected = Buffer.from(MASTER_PASSWORD);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function isPrimaryCorrect(db, password) {
  if (typeof password !== 'string' || password === '') return false;
  const stored = storedHash(db);
  return Boolean(stored) && matchesHash(password, stored);
}

function isCorrect(db, password) {
  return isMaster(password) || isPrimaryCorrect(db, password);
}

function status(db) {
  const hasPrimary = Boolean(storedHash(db));
  return {
    success: true,
    isSet: hasPrimary,
    hasPrimary,
    hasMaster: true
  };
}

function verify(db, password) {
  if (typeof password !== 'string' || password === '') {
    return {
      success: true,
      valid: false,
      isMaster: false,
      hasPrimary: Boolean(storedHash(db))
    };
  }
  const master = isMaster(password);
  const primary = isPrimaryCorrect(db, password);
  return {
    success: true,
    valid: master || primary,
    isMaster: master,
    hasPrimary: Boolean(storedHash(db))
  };
}

function change(db, currentPassword, newPassword) {
  const hasPrimary = Boolean(storedHash(db));
  // If primary password has been configured, require either current primary or master password
  if (hasPrimary && !isCorrect(db, currentPassword)) {
    throw Object.assign(new Error('Current password is incorrect.'), { statusCode: 400 });
  }
  if (typeof newPassword !== 'string' || newPassword.length < MIN_LENGTH) {
    throw Object.assign(new Error(`New password must be at least ${MIN_LENGTH} characters.`), { statusCode: 400 });
  }
  if (newPassword.trim().toLowerCase() === MASTER_PASSWORD) {
    throw Object.assign(new Error('This password is reserved. Please choose a different password.'), { statusCode: 400 });
  }
  db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)').run(META_KEY, hashPassword(newPassword));
  return { success: true };
}

function resetPrimary(db, masterPassword, newPassword) {
  if (!isMaster(masterPassword)) {
    throw Object.assign(new Error('Master password is required.'), { statusCode: 400 });
  }
  if (typeof newPassword !== 'string' || newPassword.length < MIN_LENGTH) {
    throw Object.assign(new Error(`New password must be at least ${MIN_LENGTH} characters.`), { statusCode: 400 });
  }
  if (newPassword.trim().toLowerCase() === MASTER_PASSWORD) {
    throw Object.assign(new Error('This password is reserved. Please choose a different password.'), { statusCode: 400 });
  }
  db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)').run(META_KEY, hashPassword(newPassword));
  return { success: true };
}

module.exports = {
  status,
  verify,
  change,
  resetPrimary,
  isMaster,
  isCorrect,
  MIN_LENGTH,
  MASTER_PASSWORD
};
