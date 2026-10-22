const {describe, test, expect} = require('@jest/globals');

const {isUnderProviderBase} = require('../../DocService/sources/ai/aiProxyHandler');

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
    [withPath, 'https://api.openai.com/other', false]
  ])('base %s target %s -> %s', (base, target, expected) => {
    expect(isUnderProviderBase(base, norm(target))).toBe(expected);
  });

  test('invalid urls do not match', () => {
    expect(isUnderProviderBase('not a url', 'https://api.openai.com/')).toBe(false);
    expect(isUnderProviderBase(noPath, 'not a url')).toBe(false);
  });
});
