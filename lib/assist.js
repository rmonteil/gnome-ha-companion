// SPDX-License-Identifier: GPL-2.0-or-later
//
// Assist: sends a sentence to the conversation agent of Home Assistant
// ("turn off the kitchen") and reads its answer.

/** A conversation is continued for 5 minutes after the last answer. */
export const CONVERSATION_TIMEOUT_MS = 5 * 60 * 1000;

export function conversationCommand(text, conversationId = null, language = null) {
    const command = {type: 'conversation/process', text};
    if (conversationId)
        command.conversation_id = conversationId;
    if (language)
        command.language = language;
    return command;
}

/**
 * The spoken answer of a conversation/process result.
 *
 * @returns {{speech: string, error: boolean, conversationId: string|null}}
 */
export function parseConversation(result) {
    const response = result?.response ?? {};
    const speech = response.speech?.plain?.speech ?? response.speech?.ssml?.speech ?? '';
    return {
        speech: String(speech),
        error: response.response_type === 'error',
        conversationId: result?.conversation_id ?? null,
    };
}

/** Conversations of the menu, continued while they are recent. */
export class Conversation {
    constructor(send) {
        this._send = send;
        this._id = null;
        this._time = 0;
    }

    /**
     * @param {string} text
     * @param {number} [now]
     * @returns {Promise<{speech: string, error: boolean}>}
     */
    async ask(text, now = Date.now()) {
        const id = now - this._time < CONVERSATION_TIMEOUT_MS ? this._id : null;
        const answer = parseConversation(await this._send(conversationCommand(text, id)));
        this._id = answer.conversationId;
        this._time = now;
        return answer;
    }
}
