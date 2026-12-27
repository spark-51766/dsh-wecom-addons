import { randomInt } from 'node:crypto';
/**
 * Pending structured questions and tool approvals answered from WeCom.
 *
 * Each wait is bound to one Session and one fresh, unpredictable short code
 * (the nonce). A reply must quote it, so a delayed or duplicated reply can
 * never claim a later request — even one with the same question id or tool.
 * Every wait resolves to `null` on timeout, abort or shutdown, which makes
 * the caller fall back to the DSH page.
 */
const CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
/** Short, unambiguous, unpredictable verification code (≈ 30 bits). */
export function verificationCode(length = 6) {
    let code = '';
    for (let i = 0; i < length; i++)
        code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    return code;
}
export function createInteractionRegistry() {
    const questions = new Map();
    const approvals = new Map();
    const terminal = new Map();
    const armed = new Map();
    const armedKey = (chat, user) => `${chat}\u0000${user}`;
    const normalized = (nonce) => nonce.trim().toLowerCase();
    const prune = () => {
        const cutoff = Date.now() - 15 * 60_000;
        for (const [nonce, time] of terminal)
            if (time < cutoff)
                terminal.delete(nonce);
        while (terminal.size > 1000)
            terminal.delete(terminal.keys().next().value);
    };
    const fresh = () => {
        prune();
        let nonce;
        do {
            nonce = verificationCode();
        } while (terminal.has(nonce)
            || [...questions.values(), ...approvals.values()].some(state => state.nonce === nonce));
        return nonce;
    };
    function open(map, key, nonce, timeoutMs, signal, makeState, delivery) {
        return new Promise(resolve => {
            let done = false;
            let submitting = false;
            const finish = (value) => {
                if (done)
                    return;
                done = true;
                clearTimeout(timer);
                signal?.removeEventListener('abort', abort);
                if (map.get(key) === state)
                    map.delete(key);
                terminal.set(nonce, Date.now());
                // Nobody is still about to type an answer to a question that is over.
                for (const [key, entry] of armed)
                    if (entry.nonce === nonce)
                        armed.delete(key);
                prune();
                resolve(value);
            };
            const active = () => !done && !submitting;
            const submit = async (value) => {
                if (!active())
                    return 'closed';
                submitting = true;
                if (!delivery) {
                    finish(value);
                    return 'accepted';
                }
                const result = await delivery.submit(value);
                if (done)
                    return 'closed';
                finish(result === 'closed' ? null : value);
                return result;
            };
            const abort = () => finish(null);
            const timer = setTimeout(abort, timeoutMs);
            const state = makeState(finish, active, submit);
            map.set(key, state);
            signal?.addEventListener('abort', abort, { once: true });
            if (signal?.aborted)
                abort();
        });
    }
    const findQuestion = (nonce) => [...questions.values()].find(state => state.nonce === normalized(nonce));
    const findApproval = (nonce) => [...approvals.values()].find(state => state.nonce === normalized(nonce));
    return {
        questions, approvals,
        waitQuestion(sessionId, list, timeoutMs, signal, delivery, chats = []) {
            const key = delivery?.id ?? sessionId;
            if (questions.has(key) || signal?.aborted)
                return undefined;
            const nonce = fresh();
            const result = open(questions, key, nonce, timeoutMs, signal, (finish, active, submit) => ({ sessionId, questions: list, nonce, answers: new Map(), chats: new Set(chats), finish, active, submit }), delivery);
            return { nonce, result };
        },
        waitApproval(sessionId, request, timeoutMs, signal, delivery) {
            const key = delivery?.id ?? sessionId;
            if (approvals.has(key) || signal?.aborted)
                return undefined;
            const nonce = fresh();
            const result = open(approvals, key, nonce, timeoutMs, signal, (finish, active, submit) => ({
                sessionId, toolName: request.toolName, nonce, privateChats: new Set(request.privateChats), finish, active, submit,
                ...(request.callId ? { callId: request.callId } : {}),
            }), delivery);
            return { nonce, result };
        },
        arm(chat, user, entry) { armed.set(armedKey(chat, user), entry); },
        takeArmed(chat, user) {
            const key = armedKey(chat, user);
            const entry = armed.get(key);
            armed.delete(key);
            return entry;
        },
        findQuestion, findApproval,
        hasQuestion: sessionId => [...questions.values()].some(state => state.sessionId === sessionId),
        isPending: nonce => Boolean(findQuestion(nonce)?.active() || findApproval(nonce)?.active()),
        wasClosed(nonce) { prune(); return terminal.has(normalized(nonce)); },
        cancelAll() {
            for (const state of [...questions.values()])
                state.finish(null);
            for (const state of [...approvals.values()])
                state.finish(null);
            armed.clear();
        },
    };
}
/** Map `1`, `1,3`, an exact option label, or free text onto one answer item. */
export function parseAnswer(question, raw) {
    const value = raw.trim();
    if (!value)
        return { ok: false, error: '答案不能为空' };
    const options = question.options ?? [];
    const indices = value.split(/[,，、\s]+/).filter(Boolean).map(Number);
    let selected = [];
    if (options.length && indices.length && indices.every(n => Number.isInteger(n) && n >= 1 && n <= options.length)) {
        selected = [...new Set(indices)].map(n => options[n - 1].label);
    }
    else if (options.some(option => option.label === value)) {
        selected = [value];
    }
    if (selected.length > 1 && !question.multiSelect)
        return { ok: false, error: '这道题只能选择一个选项' };
    return { ok: true, item: { id: question.id, selected, ...(selected.length ? {} : { custom: value }) } };
}
//# sourceMappingURL=interactions.js.map