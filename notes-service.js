const { HttpError } = require('./fields');

const defaultBaseUrl = 'http://ldnotes.lavanyadeepak.local';

function endpoint(path) {
  let base;
  try {
    base = new URL(process.env.NOTES_BASE_URL || defaultBaseUrl);
  } catch {
    throw new HttpError(503, 'Notes service URL is invalid');
  }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) {
    throw new HttpError(503, 'Notes service URL must use HTTP or HTTPS and cannot include credentials');
  }
  return new URL(`/api/${path}`, base);
}

async function request(method, path, body) {
  const url = endpoint(path);
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new HttpError(503, 'Notes service is unavailable');
  }

  if (response.status === 404) {
    if (path.startsWith('notes/')) {
      throw new HttpError(404, 'The linked note was not found in the notes service');
    }
    throw new HttpError(503, `Notes API endpoint /api/${path} was not found; check the notes service deployment`);
  }
  if (!response.ok) throw new HttpError(503, `Notes service request failed (${response.status})`);
  try {
    return await response.json();
  } catch {
    throw new HttpError(503, 'Notes service returned an invalid response');
  }
}

function validateNote(note) {
  if (!note || typeof note !== 'object' || typeof note.id !== 'string'
      || typeof note.title !== 'string' || typeof note.body !== 'string'
      || !Array.isArray(note.tags)
      || note.tags.some((tag) => !tag || typeof tag.name !== 'string')) {
    throw new HttpError(503, 'Notes service returned an invalid note');
  }
  return note;
}

const getNote = (id) => request('GET', `notes/${encodeURIComponent(id)}`);
const createNote = (body) => request('POST', 'notes', body);
const updateNote = (id, body) => request('PUT', `notes/${encodeURIComponent(id)}`, body);

async function checkHealth() {
  const health = await request('GET', 'health');
  if (health?.status !== 'ok') throw new HttpError(503, 'Notes service health check failed');
}

module.exports = { getNote, createNote, updateNote, validateNote, checkHealth };
