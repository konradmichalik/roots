import express from 'express';
import cors from 'cors';

const app = express();
const PORT = process.env.PORT || 3002;
// Local development tool: listen on loopback only, never on the network.
const HOST = '127.0.0.1';

// Origins that may use the proxy: the Vite dev and preview servers, plus an optional
// comma-separated ALLOWED_ORIGIN for other setups.
const ALLOWED_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
  ...(process.env.ALLOWED_ORIGIN ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean)
];

// Domain whitelist — only these hosts may be proxied
const ALLOWED_DOMAINS = [
  'mocoapp.com',
  'atlassian.net',
  'atlassian.com',
  'jira.com',
  'move-elevator.de',
  'api.personio.de'
];

const BODY_METHODS = ['POST', 'PUT', 'PATCH'];
const SKIPPED_RESPONSE_HEADERS = ['content-encoding', 'transfer-encoding', 'connection'];

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

app.use(cors({
  origin: ALLOWED_ORIGINS,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Accept', 'X-Service-Base-Url', 'X-Atlassian-Token'],
  // Pagination headers the browser client needs to read (MOCO)
  exposedHeaders: ['X-Total', 'X-Per-Page', 'X-Page', 'Link']
}));

function isAllowedUrl(urlString) {
  try {
    const { protocol, hostname } = new URL(urlString);
    return (
      protocol === 'https:' &&
      ALLOWED_DOMAINS.some((d) => hostname === d || hostname.endsWith(`.${d}`))
    );
  } catch {
    return false;
  }
}

/** Path and query string of the request without the route prefix (e.g. "/moco"). */
function upstreamPath(req, prefix) {
  return req.originalUrl.slice(prefix.length);
}

function serializeBody(req, contentType) {
  if (!BODY_METHODS.includes(req.method) || !req.body) return undefined;
  return contentType.includes('x-www-form-urlencoded')
    ? new URLSearchParams(req.body).toString()
    : JSON.stringify(req.body);
}

/** Forward the request to targetUrl and relay the upstream response. */
async function forward(req, res, targetUrl, extraHeaders = {}) {
  if (!isAllowedUrl(targetUrl)) {
    console.warn(`[Proxy] Blocked request to disallowed target: ${targetUrl}`);
    return res.status(403).json({ error: 'Target host not allowed' });
  }

  console.log(`[Proxy] ${req.method} ${req.path} -> ${targetUrl}`);

  const contentType = req.headers['content-type'] || 'application/json';
  const headers = {
    'Content-Type': contentType,
    'Accept': 'application/json',
    ...extraHeaders
  };

  if (req.headers.authorization) {
    headers['Authorization'] = req.headers.authorization;
  }

  try {
    const response = await fetch(targetUrl, {
      method: req.method,
      headers,
      body: serializeBody(req, contentType)
    });
    const responseText = await response.text();

    console.log(`[Proxy] Response: ${response.status}`);

    res.status(response.status);
    response.headers.forEach((value, key) => {
      if (!SKIPPED_RESPONSE_HEADERS.includes(key.toLowerCase())) {
        res.setHeader(key, value);
      }
    });
    res.send(responseText);
  } catch (error) {
    console.error('[Proxy] Error:', error.message);
    res.status(500).json({ error: 'Proxy error', message: error.message });
  }
}

app.get('/health', (req, res) => {
  res.json({ status: 'ok', services: ['moco', 'jira', 'personio', 'outlook'] });
});

app.all('/moco/*', (req, res) => {
  const domain = process.env.MOCO_DOMAIN;
  if (!domain) {
    return res.status(500).json({ error: 'MOCO_DOMAIN not configured' });
  }
  return forward(req, res, `https://${domain}.mocoapp.com/api/v1${upstreamPath(req, '/moco')}`);
});

app.all('/jira/*', (req, res) => {
  const baseUrl = req.headers['x-service-base-url'] || process.env.JIRA_BASE_URL;
  if (!baseUrl) {
    return res.status(500).json({ error: 'Jira base URL not configured' });
  }
  return forward(req, res, `${baseUrl}${upstreamPath(req, '/jira')}`, {
    'X-Atlassian-Token': 'no-check'
  });
});

app.all('/personio/*', (req, res) =>
  forward(req, res, `https://api.personio.de${upstreamPath(req, '/personio')}`)
);

app.listen(PORT, HOST, () => {
  console.log(`
  Roots CORS Proxy
  Listening: http://localhost:${PORT} (loopback only)
  Routes:    /moco/*  /jira/*  /personio/*
  `);
});
