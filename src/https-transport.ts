import { request as httpsRequest } from 'node:https';
import type { Transport } from './api-client';

export const httpsTransport: Transport = ({ url, method, headers, body, timeoutMs }) =>
  new Promise((resolve, reject) => {
    const request = httpsRequest(url, { method, headers }, response => {
      response.setEncoding('utf8');
      let body = '';
      response.on('data', chunk => { body += chunk; });
      response.on('error', reject);
      response.on('end', () => {
        resolve({
          status: response.statusCode ?? 0,
          retryAfter: response.headers['retry-after'],
          body,
        });
      });
    });
    // An inactivity timeout can miss a response that arrives slowly in small chunks.
    const timer = setTimeout(() => request.destroy(new Error('Request timed out')), timeoutMs);
    request.on('close', () => clearTimeout(timer));
    request.on('error', reject);
    request.end(body);
  });
