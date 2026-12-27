/**
 * A fake of Meta's WhatsApp Cloud API send endpoint (M050, ruling W22), on 127.0.0.1 only.
 *
 * POST /<version>/<phone id>/messages records the request (path, bearer, JSON body) and answers
 * `{ messages: [{ id: 'wamid.fake.<n>' }] }`, or the error the test queued with `failNext`. It
 * also signs webhook bodies the way Meta does (X-Hub-Signature-256: sha256=<hex HMAC of the raw
 * bytes>). All data in tests is invented.
 */
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeMetaRequest {
  path: string;
  authorization: string | undefined;
  body: Record<string, unknown>;
}

export interface FakeMetaServer {
  baseUrl: string;
  requests: FakeMetaRequest[];
  /** The ids handed out, in order. */
  ids: string[];
  failNext(status: number, code: number | null): void;
  close(): Promise<void>;
}

export async function startFakeMetaServer(): Promise<FakeMetaServer> {
  const requests: FakeMetaRequest[] = [];
  const ids: string[] = [];
  const failures: { status: number; code: number | null }[] = [];
  const server = http.createServer((req, res) => {
    // A new connection per send. A long database step can keep this process busy past the 5 s after which an idle
    // connection is dropped; the next send would then fail with ECONNRESET and be stored as `unknown`.
    res.setHeader('connection', 'close');
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      } catch {
        body = {};
      }
      requests.push({ path: req.url ?? '', authorization: req.headers.authorization, body });
      res.setHeader('content-type', 'application/json');
      const fail = failures.shift();
      if (fail) {
        res.statusCode = fail.status;
        res.end(JSON.stringify({ error: fail.code === null ? { message: 'x' } : { code: fail.code, message: 'x' } }));
        return;
      }
      const id = `wamid.fake.${ids.length + 1}`;
      ids.push(id);
      res.statusCode = 200;
      res.end(JSON.stringify({ messaging_product: 'whatsapp', contacts: [{ wa_id: String(body.to ?? '') }], messages: [{ id }] }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    ids,
    failNext(status, code) {
      failures.push({ status, code });
    },
    async close() {
      server.close();
      await once(server, 'close');
    },
  };
}

export function signMetaWebhook(raw: string, appSecret: string): string {
  return `sha256=${createHmac('sha256', appSecret).update(raw).digest('hex')}`;
}

/** A webhook body with one inbound message, Meta's shape. */
export function metaInboundBody(
  phoneNumberId: string,
  from: string,
  message: Record<string, unknown>,
): Record<string, unknown> {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'waba-fake',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '910000000000', phone_number_id: phoneNumberId },
              contacts: [{ profile: { name: 'Invented Person' }, wa_id: from }],
              messages: [{ from, ...message }],
            },
          },
        ],
      },
    ],
  };
}

/** A webhook body with delivery statuses. */
export function metaStatusBody(phoneNumberId: string, statuses: Record<string, unknown>[]): Record<string, unknown> {
  return {
    object: 'whatsapp_business_account',
    entry: [{ id: 'waba-fake', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: phoneNumberId }, statuses } }] }],
  };
}
