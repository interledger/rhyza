import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isValidIlpAddress } from '../../src/ilp-address';

test('isValidIlpAddress accepts addresses under every RFC 15 scheme', () => {
  for (const address of [
    'g.us-fed.ach.0.acmebank.swx0a0.acmecorp.sales.199.~ipr.cdfa5e16-e759-4ba3-88f6-8b9dc83c1868.2',
    'private.rhyza.a',
    'example.alice',
    'peer.config',
    'self.rates',
    'test.bob',
    'test1.bob',
    'test3.bob',
    'local.node_1'
  ]) {
    assert.equal(isValidIlpAddress(address), true, address);
  }
});

test('isValidIlpAddress rejects addresses outside the RFC 15 grammar', () => {
  for (const address of [
    '',
    'g',
    'g.',
    'g..bob',
    'g.bob.',
    'h.bob',
    'G.bob',
    'test4.bob',
    'ilp://peerone.com/',
    'g.b o b',
    'g.bob*',
    '.*.token',
    'g.(bob)',
    'g.[bob]',
    'g.bob+'
  ]) {
    assert.equal(isValidIlpAddress(address), false, address);
  }
});

test('isValidIlpAddress rejects a value that is not a string', () => {
  for (const value of [undefined, null, 42, { $ne: null }, ['g.bob']]) {
    assert.equal(isValidIlpAddress(value), false, JSON.stringify(value));
  }
});

test('isValidIlpAddress allows at most 1023 characters', () => {
  const longest = `g.${'a'.repeat(1021)}`;
  assert.equal(isValidIlpAddress(longest), true);
  assert.equal(isValidIlpAddress(`${longest}a`), false);
});
