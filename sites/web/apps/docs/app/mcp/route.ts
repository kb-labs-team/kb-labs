import { NextRequest, NextResponse } from 'next/server';
import {
  MAX_BODY_BYTES,
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_INFO,
  MCP_TOOL_NAMES,
  handleMcpRequest,
} from '@/lib/docs-mcp';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store',
} as const;

async function readBodyWithinLimit(
  req: NextRequest,
  limitBytes: number,
): Promise<{ ok: true; text: string } | { ok: false }> {
  const contentLength = req.headers.get('content-length');
  if (contentLength !== null) {
    const parsedLength = Number(contentLength);
    if (Number.isFinite(parsedLength) && parsedLength > limitBytes) {
      return { ok: false };
    }
  }

  if (!req.body) {
    return { ok: true, text: '' };
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > limitBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
  return { ok: true, text: merged.toString('utf8') };
}

export async function GET() {
  return NextResponse.json(
    {
      name: MCP_SERVER_INFO.name,
      protocolVersion: MCP_PROTOCOL_VERSION,
      transport: 'streamable-http',
      readOnly: true,
      tools: [...MCP_TOOL_NAMES],
    },
    {
      status: 200,
      headers: NO_STORE_HEADERS,
    },
  );
}

export async function POST(req: NextRequest) {
  const body = await readBodyWithinLimit(req, MAX_BODY_BYTES);
  if (!body.ok) {
    return NextResponse.json(
      {
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32600,
          message: `Request body exceeds maximum size of ${MAX_BODY_BYTES} bytes`,
        },
      },
      {
        status: 413,
        headers: NO_STORE_HEADERS,
      },
    );
  }

  const response = handleMcpRequest(body.text);
  if (response === null) {
    return new NextResponse(null, {
      status: 202,
      headers: NO_STORE_HEADERS,
    });
  }

  return NextResponse.json(response, {
    status: 200,
    headers: NO_STORE_HEADERS,
  });
}
