import { describe, expect, it, vi } from 'vitest';
import { createGatewayOriginRewriter } from './rspack-proxy-origin.mjs';

describe('Rspack Gateway dev proxy Origin', () => {
  it('rewrites an exact same-origin HTTP request to the configured Gateway origin', () => {
    const proxyRequest = { setHeader: vi.fn() };
    const request = {
      headers: { origin: 'http://localhost:25000', host: 'localhost:25000' },
      socket: { encrypted: false },
    };

    createGatewayOriginRewriter('http://localhost:26000/api/v1')(proxyRequest, request);

    expect(proxyRequest.setHeader).toHaveBeenCalledOnce();
    expect(proxyRequest.setHeader).toHaveBeenCalledWith('origin', 'http://localhost:26000');
  });

  it('does not add Origin when the browser request has none', () => {
    const proxyRequest = { setHeader: vi.fn() };
    const request = { headers: {} };

    createGatewayOriginRewriter('http://localhost:26000')(proxyRequest, request);

    expect(proxyRequest.setHeader).not.toHaveBeenCalled();
  });

  it.each([
    ['foreign origin', 'https://attacker.example', 'localhost:25000', false],
    ['null origin', 'null', 'localhost:25000', false],
    ['scheme mismatch', 'https://localhost:25000', 'localhost:25000', false],
    ['authority mismatch', 'http://localhost:25001', 'localhost:25000', false],
    ['IPv6 same origin', 'http://[::1]:25000', '[::1]:25000', true],
  ])('handles %s safely', (_label, origin, host, shouldRewrite) => {
    const proxyRequest = { setHeader: vi.fn() };
    const request = {
      headers: { origin, host, 'x-forwarded-proto': 'https' },
      socket: { encrypted: false },
    };

    createGatewayOriginRewriter('http://localhost:26000')(proxyRequest, request);

    if (shouldRewrite) {
      expect(proxyRequest.setHeader).toHaveBeenCalledWith('origin', 'http://localhost:26000');
    } else {
      expect(proxyRequest.setHeader).not.toHaveBeenCalled();
    }
  });

  it('uses the TLS socket instead of forwarded proto headers', () => {
    const proxyRequest = { setHeader: vi.fn() };
    const request = {
      headers: { origin: 'https://localhost:25000', host: 'localhost:25000', 'x-forwarded-proto': 'http' },
      socket: { encrypted: true },
    };

    createGatewayOriginRewriter('http://localhost:26000')(proxyRequest, request);

    expect(proxyRequest.setHeader).toHaveBeenCalledWith('origin', 'http://localhost:26000');
  });
});
