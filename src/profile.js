'use strict';

// Proof-of-insurance and license checks. Pure functions, so they are easy to test.

const MAX_DOC_BYTES = 6 * 1024 * 1024;
const DOC_KINDS = ['insurance', 'license'];

// Decides the file type from its first bytes, never from the file name or what the browser says.
function sniffType(buf) {
  if (!buf || buf.length < 8) return null;
  if (buf.slice(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  return null;
}

// Each suite decides what it asks for (both by default). A cosmetology license is never asked of a
// professional who only does braiding.
function missingDocs({ braidingOnly }, uploadedKinds, { requireInsurance = true, requireLicense = true } = {}) {
  const have = new Set(uploadedKinds);
  const need = [];
  if (requireInsurance) need.push('insurance');
  if (requireLicense && !braidingOnly) need.push('license');
  return need.filter((kind) => !have.has(kind));
}

// A safe file name to show the owner. The stored bytes never depend on it.
function cleanFilename(raw, contentType) {
  const base = String(raw || '').split(/[\\/]/).pop().replace(/[^\w.\- ]/g, '').trim().slice(0, 80);
  const ext = { 'application/pdf': '.pdf', 'image/jpeg': '.jpg', 'image/png': '.png' }[contentType];
  if (!base) return `upload${ext}`;
  return base.toLowerCase().endsWith(ext) ? base : `${base}${ext}`;
}

module.exports = { MAX_DOC_BYTES, DOC_KINDS, sniffType, missingDocs, cleanFilename };
