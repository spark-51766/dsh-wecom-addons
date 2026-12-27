/** Match a quoted WeCom message back to the Session that produced it.
 *
 * WeCom echoes only the quoted text (no message id). Newer bot messages carry a
 * `定位码` parsed by `extractSessionPointer`, but older or truncated messages do
 * not. As a conservative fallback, match the normalized quoted text against
 * recent assistant answers / outbound notices recorded in the journal logs.
 */
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { localDate, resolveDshHome } from '../journal.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const KEEP_DAYS = 3;
const MIN_TEXT = 12;
const PREFIX_CHARS = 64;
const cache = new Map();
const MAX_CACHE_FILES = 12;

/** WeCom strips Markdown formatting in `quote.text.content`; normalize both sides. */
export function normalizeQuoteText(text) {
    return String(text ?? '')
        .replace(/^>\s?/gm, '')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/[`*_~#]/g, '')
        .replace(/\\/g, '')
        .replace(/^\s*[-–—•·]\s*/gm, '')
        .replace(/[\u200b-\u200d\ufeff]/g, '')
        .replace(/[…]+$/g, '')
        .replace(/\s+/g, '');
}

function candidateText(event) {
    if (!event || typeof event !== 'object')
        return '';
    if (event.event === 'dsh.turn.end' && typeof event.assistant === 'string')
        return event.assistant;
    return '';
}

async function entriesFor(file) {
    let info;
    try {
        info = await stat(file);
    }
    catch {
        cache.delete(file);
        return [];
    }
    const cached = cache.get(file);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size)
        return cached.entries;
    let raw;
    try {
        raw = await readFile(file, 'utf8');
    }
    catch {
        return [];
    }
    const entries = [];
    for (const line of raw.split(/\r?\n/)) {
        if (!line)
            continue;
        let event;
        try {
            event = JSON.parse(line);
        }
        catch {
            continue;
        }
        const sid = event?.sessionId;
        if (typeof sid !== 'string' || !sid)
            continue;
        const text = candidateText(event);
        if (!text)
            continue;
        const norm = normalizeQuoteText(text);
        if (norm.length < MIN_TEXT)
            continue;
        entries.push({ sid, norm });
    }
    cache.set(file, { mtimeMs: info.mtimeMs, size: info.size, entries });
    if (cache.size > MAX_CACHE_FILES) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined)
            cache.delete(oldest);
    }
    return entries;
}

/**
 * Returns the Session id for a quoted bot message that carries no locator, or
 * undefined when no recent log entry matches (local, recent, text-only).
 */
export async function findQuotedSession(quotedText, options = {}) {
    const quoted = normalizeQuoteText(quotedText);
    if (quoted.length < MIN_TEXT)
        return undefined;
    const now = options.now instanceof Date ? options.now : new Date();
    const logDir = options.logDir ?? join(resolveDshHome(options.env), 'wecom-bot', 'logs');
    const days = Math.max(1, Math.min(31, Number(options.days) || KEEP_DAYS));
    const prefix = quoted.slice(0, PREFIX_CHARS);
    let exact;
    let prefixed;
    for (let offset = 0; offset < days; offset++) {
        const file = join(logDir, `${localDate(new Date(now.getTime() - offset * DAY_MS))}.jsonl`);
        const entries = await entriesFor(file);
        for (let index = entries.length - 1; index >= 0; index--) {
            const entry = entries[index];
            if (entry.norm === quoted) {
                exact = entry;
                break;
            }
            if (!prefixed && quoted.length >= 24 && entry.norm.startsWith(prefix))
                prefixed = entry;
        }
        if (exact)
            break;
    }
    const hit = exact ?? prefixed;
    return hit?.sid;
}
