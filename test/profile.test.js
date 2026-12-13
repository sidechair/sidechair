'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { sniffType, missingDocs, cleanFilename, MAX_DOC_BYTES } = require('../src/profile');

test('file type comes from the file itself, not its name', () => {
  assert.equal(sniffType(Buffer.from('%PDF-1.7\n...')), 'application/pdf');
  assert.equal(sniffType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46])), 'image/jpeg');
  assert.equal(sniffType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])), 'image/png');
  assert.equal(sniffType(Buffer.from('<html><script>alert(1)</script>')), null);
  assert.equal(sniffType(Buffer.from('MZ\x90\x00\x03\x00\x00\x00')), null);
  assert.equal(sniffType(Buffer.alloc(0)), null);
  assert.equal(sniffType(null), null);
});

test('insurance is always needed, the license unless braiding only', () => {
  assert.deepEqual(missingDocs({ braidingOnly: false }, []), ['insurance', 'license']);
  assert.deepEqual(missingDocs({ braidingOnly: false }, ['insurance']), ['license']);
  assert.deepEqual(missingDocs({ braidingOnly: false }, ['insurance', 'license']), []);
  assert.deepEqual(missingDocs({ braidingOnly: true }, []), ['insurance']);
  assert.deepEqual(missingDocs({ braidingOnly: true }, ['insurance']), []);
  assert.deepEqual(missingDocs({ braidingOnly: true }, ['license']), ['insurance']);
});

test('file names shown to the owner are cleaned', () => {
  assert.equal(cleanFilename('C:\\Users\\me\\My Insurance.PDF', 'application/pdf'), 'My Insurance.PDF');
  assert.equal(cleanFilename('../../etc/passwd', 'image/png'), 'passwd.png');
  assert.equal(cleanFilename('<script>.jpg', 'image/jpeg'), 'script.jpg');
  assert.equal(cleanFilename('', 'application/pdf'), 'upload.pdf');
  assert.ok(MAX_DOC_BYTES >= 5 * 1024 * 1024);
});

test('each suite decides which documents it asks for', () => {
  assert.deepEqual(missingDocs({ braidingOnly: false }, [], { requireInsurance: true, requireLicense: false }), ['insurance']);
  assert.deepEqual(missingDocs({ braidingOnly: false }, ['insurance'], { requireInsurance: true, requireLicense: true }), ['license']);
  assert.deepEqual(missingDocs({ braidingOnly: false }, [], { requireInsurance: false, requireLicense: false }), []);
  assert.deepEqual(missingDocs({ braidingOnly: true }, [], { requireInsurance: true, requireLicense: true }), ['insurance']);
});
