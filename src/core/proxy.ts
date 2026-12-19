/**
 * Local capture proxy.
 *
 * Claude Code is pointed at http://127.0.0.1:<port> via ANTHROPIC_BASE_URL.
 * Every request is forwarded to the real API, and the response is streamed
 * straight back while a copy is kept. A request goes unchanged unless the
 * engine's `transform` returns a new body for it (processed history and the
 * cache TTL, see processed-history.ts); the exchange then records the body as
 * sent, so what you see is what the model got. When the call finishes we hand
 * a complete ApiExchange (request body, rebuilt response, raw SSE, usage) to
 * the engine. This is the "every token sent and received" layer.
 *
 * It only listens on 127.0.0.1. Your API key passes through it in headers but
 * headers are never logged.
 */
import http from 'node:http';
import https from 'node:https';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { ApiExchange, RewriteNote, TokenUsage } from './types.js';

export interface CaptureProxy {
  url: string;
  close(): Promise<void>;
}

const HOP_BY_HOP = new Set(['host', 'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'accept-encoding']);

/** A new body for a request (and what changed), or null to forward it byte for byte. Must not throw for a request it doesn't recognise. */
export type RequestTransform = (request: unknown, path: string) => { body: unknown; note: RewriteNote } | null;

export async function startCaptureProxy(upstream: string, onExchange: (ex: ApiExchange) => void, transform?: RequestTransform): Promise<CaptureProxy> {
  const target = new URL(upstream);
  const client = target.protocol === 'https:' ? https : http;

  const server = http.createServer((req, res) => {
    const started = Date.now();
    const reqChunks: Buffer[] = [];
    req.on('data', (c: Buffer) => reqChunks.push(c));
    req.on('end', () => {
      let body = Buffer.concat(reqChunks);
      let note: RewriteNote | undefined;
      if (transform && req.method === 'POST' && isMessagesPath(req.url)) {
        try {
          const changed = transform(JSON.parse(body.toString('utf8')), req.url ?? '/');
          if (changed) { body = Buffer.from(JSON.stringify(changed.body)); note = changed.note; }
        } catch {
          /* a request we can't read or rewrite goes as it came */
        }
      }
      const headers: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(req.headers)) if (!HOP_BY_HOP.has(k)) headers[k] = v;
      headers['content-length'] = String(body.length);
      headers['accept-encoding'] = 'identity'; // keep responses readable for capture
      headers['host'] = target.host;
      const basePath = target.pathname.replace(/\/$/, '');

      const up = client.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port || (target.protocol === 'https:' ? 443 : 80),
          method: req.method,
          path: basePath + (req.url ?? '/'),
          headers,
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers);
          // The upstream dropped mid-stream: end the client's request too, so it retries now instead of waiting out its timeout.
          upRes.on('aborted', () => res.destroy());
          upRes.on('error', () => res.destroy());
          const resChunks: Buffer[] = [];
          upRes.on('data', (c: Buffer) => {
            resChunks.push(c);
            res.write(c);
          });
          upRes.on('end', () => {
            res.end();
            if (isClientGone) return;
            try {
              onExchange(
                buildExchange({
                  method: req.method ?? 'GET',
                  path: req.url ?? '/',
                  status: upRes.statusCode ?? 0,
                  contentType: String(upRes.headers['content-type'] ?? ''),
                  reqBody: body,
                  resBody: Buffer.concat(resChunks),
                  started,
                  note,
                }),
              );
            } catch {
              /* capture must never break the request */
            }
          });
        },
      );
      // The client gave up (Stop, a closed chat): stop the upstream too, or the reply is still generated, billed and recorded.
      let isClientGone = false;
      res.on('close', () => { if (!res.writableFinished) { isClientGone = true; up.destroy(); } });
      up.on('error', (err) => {
        if (isClientGone) return;
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'proxy_error', message: err.message } }));
      });
      up.end(body);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

function buildExchange(a: {
  method: string; path: string; status: number; contentType: string;
  reqBody: Buffer; resBody: Buffer; started: number; note?: RewriteNote;
}): ApiExchange {
  const request = tryJson(a.reqBody.toString('utf8'));
  const text = a.resBody.toString('utf8');
  const isStream = a.contentType.includes('text/event-stream');
  const response = isStream ? rebuildFromSse(text) : tryJson(text);
  const usage = usageFrom((response as { usage?: unknown } | null)?.usage);
  return {
    id: randomUUID(),
    startedAt: new Date(a.started).toISOString(),
    durationMs: Date.now() - a.started,
    method: a.method,
    path: a.path,
    status: a.status,
    request,
    response,
    rawStream: isStream ? text : undefined,
    usage: usage ?? undefined,
    model: (response as { model?: string } | null)?.model ?? (request as { model?: string } | null)?.model,
    ...(a.note ? { rewrite: a.note } : {}),
  };
}

/** Message creation, not token counting. */
const isMessagesPath = (url?: string) => !!url && /^\/v1\/messages(\?|$)/.test(url);

function tryJson(s: string): unknown {
  if (!s) return null;
  try { return JSON.parse(s); } catch { return s; }
}

export function usageFrom(u: unknown): TokenUsage | null {
  if (!u || typeof u !== 'object') return null;
  const x = u as Record<string, number | undefined>;
  // The API splits cache writes by TTL here: 1 hour costs 2x the input price, 5 minutes 1.25x.
  const split = (u as { cache_creation?: Record<string, number | undefined> | null }).cache_creation;
  const isSplit = !!split && typeof split === 'object';
  return {
    input: x.input_tokens ?? 0,
    output: x.output_tokens ?? 0,
    cacheRead: x.cache_read_input_tokens ?? 0,
    cacheWrite: x.cache_creation_input_tokens ?? 0,
    ...(isSplit ? { cacheWrite1h: split.ephemeral_1h_input_tokens ?? 0, cacheWrite5m: split.ephemeral_5m_input_tokens ?? 0 } : {}),
  };
}

/** Rebuild a full Messages API message from its SSE stream. */
export function rebuildFromSse(sse: string): unknown {
  let msg: Record<string, any> | null = null;
  const partialJson: Record<number, string> = {};
  for (const frame of sse.split(/\r?\n\r?\n/)) {
    const data = frame.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
    if (!data) continue;
    let ev: any;
    try { ev = JSON.parse(data); } catch { continue; }
    switch (ev.type) {
      case 'message_start':
        msg = { ...ev.message, content: [...(ev.message?.content ?? [])] };
        break;
      case 'content_block_start':
        if (msg) msg.content[ev.index] = { ...ev.content_block };
        break;
      case 'content_block_delta': {
        const b = msg?.content[ev.index];
        if (!b) break;
        const d = ev.delta;
        if (d.type === 'text_delta') b.text = (b.text ?? '') + d.text;
        else if (d.type === 'thinking_delta') b.thinking = (b.thinking ?? '') + d.thinking;
        else if (d.type === 'signature_delta') b.signature = (b.signature ?? '') + d.signature;
        else if (d.type === 'input_json_delta') partialJson[ev.index] = (partialJson[ev.index] ?? '') + d.partial_json;
        break;
      }
      case 'content_block_stop':
        if (msg && partialJson[ev.index] !== undefined) {
          try { msg.content[ev.index].input = JSON.parse(partialJson[ev.index] || '{}'); } catch { msg.content[ev.index].input = partialJson[ev.index]; }
        }
        break;
      case 'message_delta':
        if (msg) {
          Object.assign(msg, ev.delta ?? {});
          msg.usage = { ...(msg.usage ?? {}), ...(ev.usage ?? {}) };
        }
        break;
      case 'error':
        msg = { ...(msg ?? {}), error: ev.error };
        break;
    }
  }
  return msg;
}
