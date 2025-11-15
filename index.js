// server.js
const express = require('express');
const axios = require('axios');
const cheerio = require('cheerio');
const NodeCache = require('node-cache');
const cors = require('cors');

const app = express();
app.use(express.json());
app.use(cors());

const PORT = process.env.PORT || 3000;
const SOURCE_URL = 'https://results.eci.gov.in/ResultAcGenNov2025/index.htm';
const cache = new NodeCache({ stdTTL: 30 }); // default 30 seconds TTL, configurable

// Utility: fetch source HTML (with caching)
async function fetchSource(force = false) {
  const cacheKey = 'source_html';
  if (!force) {
    const cached = cache.get(cacheKey);
    if (cached) return cached;
  }
  const resp = await axios.get(SOURCE_URL, { timeout: 15000 });
  const html = resp.data;
  cache.set(cacheKey, html);
  return html;
}

// Parse last updated timestamp from page text
function parseLastUpdated(html) {
  const m = html.match(/Last Updated at\s*([\d:apmAPM\s]+)\s*On\s*([\d\/-]+)/);
  if (m) return { time: m[1].trim(), date: m[2].trim(), raw: m[0] };
  // fallback: search for "Last Updated"
  const idx = html.indexOf('Last Updated');
  if (idx !== -1) {
    const snippet = html.slice(idx, idx + 120);
    return { raw: snippet };
  }
  return null;
}

// Parse party-wise results section
function parseParties(html) {
  // Try to extract the block between "Party Wise Results" and "Constituency Wise Results"
  const startIdx = html.indexOf('Party Wise Results');
  const endIdx = html.indexOf('Constituency Wise Results', startIdx);
  const block = (startIdx !== -1 && endIdx !== -1) ? html.slice(startIdx, endIdx) : html;

  // load to cheerio for an easier anchor -> text mapping
  const $ = cheerio.load(block);

  // Strategy:
  // - Look for table-like lines or anchor groups listing party names and numbers
  // - As fallback, remove tags and use regex for lines that end with three numbers (won, leading, total)
  let didFind = false;
  let parties = [];

  // attempt: find lines that look like "Party Name - ABBR <a>won</a> <a>leading</a> total"
  $('div').each((i, el) => {
    const text = $(el).text().trim().replace(/\s+/g, ' ').split("Party Won Leading Total")[1];
    
    if (text && !didFind) {
      // Regex: capture party name (non-greedy up to " - "), short form (no spaces), then three numbers
      const re = /(.+?)\s*-\s*([^\s]+)\s+(\d+)\s+(\d+)\s+(\d+)/g;

      parties = Array.from(text.matchAll(re)).map(m => ({
        party: m[1].trim(),
        short: m[2].trim(),
        won:   Number(m[3]),
        leading: Number(m[4]),
        total: Number(m[5])
      }));
    }
    
    didFind = true; // found at least one valid party line
  });

  // fallback parse by stripping tags and scanning lines
  if (parties.length === 0) {
    const textBlock = cheerio.load(block).text().replace(/\r/g, '').split('\n').map(l => l.trim()).filter(Boolean);
    for (const line of textBlock) {
      const m2 = line.match(/(.+?)\s+(\d{1,3})\s+(\d{1,3})\s+(\d{1,4})$/);
      if (m2) {
        parties.push({
          name: m2[1].trim(),
          won: parseInt(m2[2], 10),
          leading: parseInt(m2[3], 10),
          total: parseInt(m2[4], 10),
          raw: line
        });
      }
    }
  }

  // final normalization: if still empty, try to extract the small "Party Won Leading Total" header region
  return parties;
}

// Parse constituency list and collect anchors (name -> href if present)
function parseConstituencies(html) {
  // find area between "Constituency Wise Results" and "Not to Scale" (observed on page)
  const start = html.indexOf('Constituency Wise Results');
  const end = html.indexOf('Not to Scale', start);
  const block = (start !== -1 && end !== -1) ? html.slice(start, end) : html;

  const $ = cheerio.load(block);

  // build mapping using anchor tags if available
  const entries = [];
  $('a').each((i, a) => {
    const text = $(a).text().trim();
    const href = $(a).attr('href') || $(a).attr('onclick') || null;
    if (text) {
      // Some anchors might be numbers or links, filter out non constituency text
      if (/[A-Za-z].*\-\s*\d+/.test(text) || /[A-Za-z]/.test(text)) {
        entries.push({ name: text, href });
      }
    }
  });

  // If anchors did not yield constituency names, fallback to regex extraction from raw block
  if (entries.length === 0) {
    // look for sequences like "NAME - 195" repeated
    const regex = /([A-Z0-9 &'().-]+?)\s*-\s*(\d{1,3})/g;
    let m;
    const seen = new Set();
    while ((m = regex.exec(block)) !== null) {
      const name = m[1].trim();
      const id = m[2].trim();
      if (!seen.has(id)) {
        entries.push({ id, name, href: null });
        seen.add(id);
      } else {
        // sometimes names repeat, still push unique name
        entries.push({ id, name, href: null });
      }
    }
  } else {
    // normalize entries: some anchor text may include hyphen id; split if possible
    const norm = [];
    entries.forEach(e => {
      const m = e.name.match(/(.+?)\s*-\s*(\d{1,3})$/);
      if (m) norm.push({ id: m[2], name: m[1].trim(), href: e.href });
      else norm.push({ id: null, name: e.name, href: e.href });
    });
    return norm;
  }

  return entries;
}

// Build mapping of constituency name -> detail href (if link exists on page)
function buildConstituencyMap(html) {
  const $ = cheerio.load(html);
  const map = {};
  // find area that contains constituency anchors and hrefs
  $('a').each((i, a) => {
    const name = $(a).text().trim();
    const href = $(a).attr('href');
    if (!name) return;
    // Some anchor texts are numeric or duplicated; we only store human-friendly text
    if (/[A-Za-z]/.test(name) && href) {
      // many hrefs on the site are relative; resolve them if needed
      let full = href;
      if (href && href.startsWith('javascript:')) {
        // sometimes the site uses javascript links. store the original.
        full = href;
      } else if (href && href.startsWith('/')) {
        full = new URL(href, SOURCE_URL).href;
      } else if (href && !href.startsWith('http')) {
        full = new URL(href, SOURCE_URL).href;
      }
      map[name] = full;
    }
  });
  return map;
}

// Endpoint: status
app.get('/api/status', async (req, res) => {
  try {
    const html = await fetchSource();
    const lastUpdated = parseLastUpdated(html);
    return res.json({ ok: true, source: SOURCE_URL, lastUpdated });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Endpoint: parties
app.get('/api/parties', async (req, res) => {
  try {
    const html = await fetchSource();
    const parties = parseParties(html);
    const lastUpdated = parseLastUpdated(html);
    return res.json({ ok: true, lastUpdated, count: parties.length, parties });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Endpoint: constituencies list
app.get('/api/constituencies', async (req, res) => {
  try {
    const html = await fetchSource();
    const list = parseConstituencies(html);
    const map = buildConstituencyMap(html);
    // attach hrefs when possible by matching on name keys (approx)
    const mapped = list.map(item => {
      const nameKey = item.name || item.id || '';
      // exact match
      if (map[nameKey]) return { ...item, href: map[nameKey] };
      // try case-insensitive match
      const found = Object.keys(map).find(k => k.toLowerCase().includes((item.name || '').toLowerCase().slice(0,10)));
      if (found) return { ...item, href: map[found], matchedName: found };
      return item;
    });
    return res.json({ ok: true, count: mapped.length, constituencies: mapped });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Endpoint: constituency detail by id or name
// Example: /api/constituency/195  or /api/constituency/AGIAON
app.get('/api/constituency/:qid', async (req, res) => {
  const q = req.params.qid;
  try {
    const html = await fetchSource();
    const constituencies = parseConstituencies(html);
    const map = buildConstituencyMap(html);

    // Try to find by id, name, or substring
    let found = null;
    // by id numeric
    if (/^\d+$/.test(q)) {
      found = constituencies.find(c => String(c.id) === q || (c.name && c.name.endsWith(`- ${q}`)));
    }
    // by exact name (case-insensitive)
    if (!found) {
      found = constituencies.find(c => c.name && c.name.toLowerCase() === q.toLowerCase());
    }
    // by substring
    if (!found) {
      found = constituencies.find(c => c.name && c.name.toLowerCase().includes(q.toLowerCase()));
    }

    const response = { query: q, found: !!found };

    if (found) {
      response.constituency = found;
      // try to get link from map
      const linkKey = Object.keys(map).find(k => k.toLowerCase().includes((found.name || '').toLowerCase().slice(0,10)));
      if (linkKey) {
        response.constituency.href = map[linkKey];
      }
      // if href is a javascript call or page with further details, return it so client can fetch separately
      return res.json({ ok: true, ...response });
    }

    // as fallback, try to look up by keys in map
    const mapKey = Object.keys(map).find(k => k.toLowerCase().includes(q.toLowerCase()));
    if (mapKey) {
      return res.json({ ok: true, query: q, match: mapKey, href: map[mapKey] });
    }

    return res.status(404).json({ ok: false, error: 'constituency not found', query: q });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Optional: raw proxy to a detail href (be mindful of CORS and remote site rules)
// This allows clients to request /api/proxy?url=<encodedURL> and the server will fetch and return HTML (cached)
app.get('/api/proxy', async (req, res) => {
  const url = req.query.url;
  if (!url) return res.status(400).json({ ok: false, error: 'missing url' });
  try {
    const cacheKey = 'proxy_' + url;
    const cached = cache.get(cacheKey);
    if (cached) return res.send(cached);
    const resp = await axios.get(url, { timeout: 15000 });
    cache.set(cacheKey, resp.data, 10); // short cache
    res.set('content-type', 'text/html; charset=utf-8').send(resp.data);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

let server;
if (require.main === module) {
  server = app.listen(PORT, () => {
    console.log(`ECI-scraper API running on port ${PORT}`);
  });
}

module.exports = { app, server };
