import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { callToolDirect } from '../mcp.js';

/** In-process tool caller: same registry, no HTTP. Used by tests and the eval harness. */
export function directTools(user) {
  return {
    mode: 'direct',
    async call(name, args = {}) {
      try {
        return await callToolDirect(user, name, args);
      } catch (err) {
        const e = new Error(err.message || 'tool failed');
        e.code = err.code || 'tool_error';
        e.details = err.details;
        throw e;
      }
    },
  };
}

function toolErrorFrom(text, fallback) {
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
  const message = parsed?.message || parsed?.error || text || fallback || 'tool failed';
  const e = new Error(String(message).slice(0, 400));
  e.code = parsed?.error || 'tool_error';
  e.details = parsed || { raw: text };
  return e;
}

function unwrap(result) {
  const structured = result?.structuredContent;
  if (structured && typeof structured === 'object') {
    if (structured.ok === false) {
      const e = new Error(structured.message || structured.error || 'tool failed');
      e.code = structured.error || 'tool_error';
      e.details = structured;
      throw e;
    }
    return structured;
  }

  const text = result?.content?.find?.((c) => c.type === 'text')?.text;

  // The client SDK surfaces JSON-RPC errors (e.g. input validation) as a text result,
  // which is not JSON. Never let that become a parse crash.
  if (result?.isError) throw toolErrorFrom(text, 'tool returned an error');

  if (text) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw toolErrorFrom(null, text);
    }
    if (parsed?.ok === false) {
      const e = new Error(parsed.message || parsed.error || 'tool failed');
      e.code = parsed.error || 'tool_error';
      e.details = parsed;
      throw e;
    }
    return parsed;
  }
  return {};
}

/**
 * Real MCP tool caller: connects to the Twiggy MCP server over Streamable HTTP with the
 * user's bearer token. This is what Genie uses in production, so the web agent and any
 * external assistant (Claude, Cursor, Inspector) go through exactly the same path.
 */
export async function mcpTools({ baseUrl, token, clientName = 'twiggy-genie' }) {
  const url = new URL('/mcp', baseUrl);
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: clientName, version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);

  return {
    mode: 'mcp',
    client,
    async call(name, args = {}) {
      const result = await client.callTool({ name, arguments: args });
      return unwrap(result);
    },
    async close() {
      try { await client.close(); } catch { /* already closed */ }
    },
  };
}
