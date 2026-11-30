// SPDX-License-Identifier: GPL-2.0-or-later
//
// Assist: sends a sentence to the conversation agent of Home Assistant
// ("turn off the kitchen") and reads its answer.

/** A conversation is continued for 5 minutes after the last answer. */
export const CONVERSATION_TIMEOUT_MS = 5 * 60 * 1000;

export function conversationCommand(text, conversationId = null, language = null, agentId = null) {
    const command = {type: 'conversation/process', text};
    if (conversationId)
        command.conversation_id = conversationId;
    if (language)
        command.language = language;
    if (agentId)
        command.agent_id = agentId;
    return command;
}

/**
 * The agent and language of the preferred Assist pipeline, from the result
 * of assist_pipeline/pipeline/list. Without them conversation/process uses
 * the built-in agent in the language of the server, not the agent chosen in
 * Home Assistant (for example an LLM, or another language): sentences that
 * the user's assistant understands get "Sorry, I couldn't understand that".
 *
 * @returns {{agentId: string|null, language: string|null}}
 */
export function preferredAgent(result) {
    const pipelines = result?.pipelines ?? [];
    const pipeline = pipelines.find(p => p.id === result?.preferred_pipeline) ?? null;
    const language = pipeline?.conversation_language;
    return {
        agentId: pipeline?.conversation_engine || null,
        // "*" means any language (LLM agents): let the agent decide.
        language: language && language !== '*' ? language : null,
    };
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
        this._agent = null;
    }

    async _loadAgent() {
        try {
            return preferredAgent(await this._send({type: 'assist_pipeline/pipeline/list'}));
        } catch {
            // Assist pipelines not available: the default agent.
            return {agentId: null, language: null};
        }
    }

    /**
     * @param {string} text
     * @param {number} [now]
     * @returns {Promise<{speech: string, error: boolean}>}
     */
    async ask(text, now = Date.now()) {
        const recent = now - this._time < CONVERSATION_TIMEOUT_MS;
        const id = recent ? this._id : null;
        // Read again for each new conversation: the preferred assistant may
        // have changed in Home Assistant.
        if (!recent || !this._agent)
            this._agent = await this._loadAgent();
        const {agentId, language} = this._agent;
        const answer = parseConversation(
            await this._send(conversationCommand(text, id, language, agentId)));
        this._id = answer.conversationId;
        this._time = now;
        return answer;
    }
}
