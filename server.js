const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const root = __dirname;
const dataFile = process.env.DATA_FILE || path.join(root, 'data', 'events.json');
const port = Number(process.env.PORT) || 3000;
const eventLifetimeMs = 30 * 24 * 60 * 60 * 1000;
const maxActiveEvents = 500;
const eventCreationAttempts = new Map();

function readEvents() {
  try {
    const events = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    const cutoff = Date.now() - eventLifetimeMs;
    let removedExpiredEvent = false;
    for (const [code, event] of Object.entries(events)) {
      if (!event.createdAt || event.createdAt < cutoff) {
        delete events[code];
        removedExpiredEvent = true;
      }
    }
    if (removedExpiredEvent) saveEvents(events);
    return events;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

function saveEvents(events) {
  fs.mkdirSync(path.dirname(dataFile), { recursive: true, mode: 0o700 });
  const tempFile = `${dataFile}.${process.pid}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify(events), { mode: 0o600 });
  fs.renameSync(tempFile, dataFile);
}

function send(response, status, body, contentType = 'application/json; charset=utf-8') {
  response.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
  });
  response.end(contentType.startsWith('application/json') ? JSON.stringify(body) : body);
}

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16_384) throw Object.assign(new Error('Request body is too large.'), { status: 413 });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw Object.assign(new Error('Invalid JSON.'), { status: 400 });
  }
}

function randomToken(bytes = 24) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function requireAdmin(request, event) {
  const token = request.headers.authorization?.replace(/^Bearer\s+/i, '');
  const supplied = Buffer.from(token || '');
  const expected = Buffer.from(event.adminToken);
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
    throw Object.assign(new Error('Organizer access required.'), { status: 403 });
  }
}

function publicEvent(event) {
  return {
    participantCount: event.participants.length,
    drawStarted: Boolean(event.assignments),
    drawComplete: event.participants.every(person => person.drawn),
    pickupCount: event.participants.filter(person => person.collected).length,
    participants: event.participants.map(person => ({
      id: person.id,
      name: person.name,
      drawn: person.drawn,
      collected: person.collected,
      clue: person.drawn ? event.participants.find(giver => giver.id === event.assignments?.[person.id])?.clue : undefined
    })),
    activePickup: event.activePickup === null ? null : (() => {
      const person = event.participants.find(item => item.id === event.activePickup);
      const giver = event.participants.find(item => item.id === event.assignments?.[person.id]);
      return { id: person.id, name: person.name, clue: giver.clue };
    })()
  };
}

function shuffle(values) {
  for (let index = values.length - 1; index > 0; index--) {
    const other = crypto.randomInt(index + 1);
    [values[index], values[other]] = [values[other], values[index]];
  }
  return values;
}

const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://localhost');
    const parts = url.pathname.split('/').filter(Boolean);

    if (request.method === 'GET' && url.pathname === '/') {
      const html = fs.readFileSync(path.join(root, 'index.html'));
      return send(response, 200, html, 'text/html; charset=utf-8');
    }

    if (request.method === 'GET' && url.pathname === '/api/health') {
      return send(response, 200, { ok: true });
    }

    if (request.method === 'POST' && url.pathname === '/api/events') {
      const body = await readBody(request);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return send(response, 400, { error: 'Expected a JSON object.' });
      }
      const address = request.socket.remoteAddress || 'unknown';
      const lastAttempt = eventCreationAttempts.get(address) || 0;
      if (Date.now() - lastAttempt < 60_000) {
        return send(response, 429, { error: 'Please wait before creating another event.' });
      }
      const now = Date.now();
      for (const [ip, timestamp] of eventCreationAttempts) {
        if (now - timestamp >= 60_000) eventCreationAttempts.delete(ip);
      }
      const adminToken = randomToken(32);
      const events = readEvents();
      if (Object.keys(events).length >= maxActiveEvents) {
        return send(response, 503, { error: 'The server has reached its active event limit.' });
      }
      let code;
      do {
        code = crypto.randomBytes(6).toString('hex').toUpperCase();
      } while (events[code]);
      eventCreationAttempts.set(address, now);
      events[code] = { createdAt: now, participants: [], assignments: null, activePickup: null, adminToken };
      saveEvents(events);
      return send(response, 201, { code, adminToken });
    }

    const code = parts[2];
    const action = parts.slice(3).join('/');
    if (parts[0] !== 'api' || parts[1] !== 'events' || !code) {
      return send(response, 404, { error: 'Not found.' });
    }
    let events = readEvents();
    let event = events[code.toUpperCase()];
    if (!event) return send(response, 404, { error: 'Event not found.' });

    if (request.method === 'GET' && !action) {
      return send(response, 200, publicEvent(event));
    }

    if (request.method !== 'POST') return send(response, 405, { error: 'Method not allowed.' });
    const body = await readBody(request);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return send(response, 400, { error: 'Expected a JSON object.' });
    }
    events = readEvents();
    event = events[code.toUpperCase()];
    if (!event) return send(response, 404, { error: 'Event not found.' });

    if (action === 'participants') {
      if (event.assignments) return send(response, 409, { error: 'Submissions are closed.' });
      if (event.participants.length >= 16) return send(response, 409, { error: 'This event already has 16 participants.' });
      const name = String(body.name || '').trim();
      const wanted = String(body.wanted || '').trim();
      const gift = String(body.gift || '').trim();
      const clue = String(body.clue || '').trim();
      const price = Number(body.price);
      if (!name || name.length > 80 || !wanted || wanted.length > 80 || !gift || gift.length > 80 ||
          !clue || clue.length > 50 || clue.includes('？') || !Number.isInteger(price) || price < 0 || price > 799) {
        return send(response, 400, { error: 'Please enter a name, both gift names, a valid Zhuyin clue, and a price from NT$0 to NT$799.' });
      }
      if (event.participants.some(person => person.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
        return send(response, 409, { error: 'That participant name has already been submitted.' });
      }
      event.participants.push({
        id: randomToken(8), name, wanted, gift, clue, price, drawn: false, collected: false, guess: '', actual: ''
      });
      saveEvents(events);
      return send(response, 201, publicEvent(event));
    }

    requireAdmin(request, event);

    if (action === 'draw/start') {
      if (event.assignments) return send(response, 409, { error: 'The draw has already started.' });
      if (event.participants.length !== 16) return send(response, 409, { error: 'All 16 participants must submit before the draw.' });
      const order = shuffle(event.participants.map(person => person.id));
      event.assignments = Object.fromEntries(order.map((recipientId, index) => [
        recipientId, order[(index + 1) % order.length]
      ]));
      saveEvents(events);
      return send(response, 200, publicEvent(event));
    }

    if (action === 'draw/next') {
      if (!event.assignments) return send(response, 409, { error: 'The draw has not started.' });
      const remaining = event.participants.filter(person => !person.drawn);
      if (!remaining.length) return send(response, 409, { error: 'Everyone has already been drawn.' });
      const recipient = remaining[crypto.randomInt(remaining.length)];
      recipient.drawn = true;
      const giver = event.participants.find(person => person.id === event.assignments[recipient.id]);
      saveEvents(events);
      return send(response, 200, { id: recipient.id, name: recipient.name, clue: giver.clue, state: publicEvent(event) });
    }

    if (action === 'pickup/next') {
      if (!event.assignments || !event.participants.every(person => person.drawn)) {
        return send(response, 409, { error: 'Complete all gift draws before starting pickup.' });
      }
      if (event.activePickup !== null) return send(response, 409, { error: 'Finish the current pickup first.' });
      const remaining = event.participants.filter(person => !person.collected);
      if (!remaining.length) return send(response, 409, { error: 'Everyone has collected a gift.' });
      const recipient = remaining[crypto.randomInt(remaining.length)];
      event.activePickup = recipient.id;
      const giver = event.participants.find(person => person.id === event.assignments[recipient.id]);
      saveEvents(events);
      return send(response, 200, { id: recipient.id, name: recipient.name, clue: giver.clue });
    }

    if (action === 'pickup/reveal') {
      if (event.activePickup === null) return send(response, 409, { error: 'Draw a recipient first.' });
      const guess = String(body.guess || '').trim();
      const actual = String(body.actual || '').trim();
      if (!guess || !actual || guess.length > 80 || actual.length > 80) {
        return send(response, 400, { error: 'Enter both your guess and the actual gift name.' });
      }
      const recipient = event.participants.find(person => person.id === event.activePickup);
      const giver = event.participants.find(person => person.id === event.assignments[recipient.id]);
      recipient.guess = guess;
      recipient.actual = actual;
      recipient.collected = true;
      event.activePickup = null;
      saveEvents(events);
      return send(response, 200, {
        guess: recipient.guess,
        actual: recipient.actual,
        giver: giver.name,
        state: publicEvent(event)
      });
    }

    return send(response, 404, { error: 'Not found.' });
  } catch (error) {
    if (!response.headersSent) send(response, error.status || 500, { error: error.status ? error.message : 'Internal server error.' });
    if (!error.status) console.error(error);
  }
});

readEvents();
const retentionCleanup = setInterval(() => {
  try {
    readEvents();
  } catch (error) {
    console.error(error);
  }
}, 60 * 60 * 1000);
retentionCleanup.unref();

server.listen(port, '0.0.0.0', () => {
  console.log(`Gift exchange server listening on port ${port}`);
});
