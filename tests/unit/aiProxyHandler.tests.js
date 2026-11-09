// SPDX-FileCopyrightText: 2026 Euro-Office contributors
// SPDX-License-Identifier: AGPL-3.0-only

const {describe, test, expect} = require('@jest/globals');

const {isUnderProviderBase, resolveRequestTarget} = require('../../DocService/sources/ai/aiProxyHandler');

const norm = url => new URL(url).href;

describe('ai-proxy provider matching', () => {
  const noPath = 'https://api.openai.com';
  const withPath = 'https://api.openai.com/v1';

  test.each([
    [noPath, 'https://api.openai.com/v1/chat/completions', true],
    [noPath, 'https://api.openai.com.attacker.example/v1/chat/completions', false],
    [noPath, 'https://api.openai.com@attacker.example/v1/chat/completions', false],
    [noPath, 'http://api.openai.com/v1/chat/completions', false],
    [noPath, 'https://api.openai.com:8443/v1/chat/completions', false],
    [withPath, 'https://api.openai.com/v1', true],
    [withPath, 'https://api.openai.com/v1/chat', true],
    [withPath, 'https://api.openai.com/v1beta/models', false],
    [withPath, 'https://api.openai.com/v1/../admin', false],
    [withPath, 'https://api.openai.com/other', false],
    [withPath, 'https://api.openai.com/v1/..%2fadmin', false],
    [withPath, 'https://api.openai.com/v1/..%5Cadmin', false],
    [withPath, 'https://api.openai.com/v1/%2e%2e%2fadmin', false],
    [noPath, 'https://api.openai.com/v1/..%2fadmin', true]
  ])('base %s target %s -> %s', (base, target, expected) => {
    expect(isUnderProviderBase(base, norm(target))).toBe(expected);
  });

  test('invalid urls do not match', () => {
    expect(isUnderProviderBase('not a url', 'https://api.openai.com/')).toBe(false);
    expect(isUnderProviderBase(noPath, 'not a url')).toBe(false);
  });
});

describe('ai-proxy request target', () => {
  test.each([
    ['https://api.openai.com/v1/chat', 'https://api.openai.com/v1/chat'],
    ['https://API.openai.com:443/v1\\chat', 'https://api.openai.com/v1/chat'],
    ['https://api.openai.com/v1/\t../admin', 'https://api.openai.com/admin'],
    ['https://api.openai.com/v1/%2e%2e/admin', 'https://api.openai.com/admin']
  ])('%s resolves to %s', (target, expected) => {
    expect(resolveRequestTarget(target)).toBe(expected);
  });

  test.each([undefined, null, 42, {}, '', 'not a url', '/relative/path'])('%p is not usable', target => {
    expect(resolveRequestTarget(target)).toBeNull();
  });
});
