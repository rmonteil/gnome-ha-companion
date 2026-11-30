// SPDX-License-Identifier: GPL-2.0-or-later
//
// Assist: sends a sentence to the conversation agent of Home Assistant
// ("turn off the kitchen") and reads its answer.
//
// The sentence goes through an Assist pipeline (assist_pipeline/run, text
// in, intent out), like the Assist dialog of Home Assistant and the mobile
// apps: the agent, the language and "prefer handling commands locally" of
// the pipeline apply, and the device that speaks gives the area of
// sentences without one ("turn on the light" turns on the light of the room
// of the computer).

/** A conversation is continued for 5 minutes after the last answer. */
export const CONVERSATION_TIMEOUT_MS = 5 * 60 * 1000;

/** Error codes of an Assist answer (response.data.code). */
export const AssistErrorCode = Object.freeze({
    // The sentence was understood but no exposed entity matches it (or it
    // has no area and the device has none).
    NO_VALID_TARGETS: 'no_valid_targets',
    // The sentence was not understood.
    NO_INTENT_MATCH: 'no_intent_match',
    FAILED_TO_HANDLE: 'failed_to_handle',
});

/**
 * The command running the intent stage of an Assist pipeline.
 *
 * @param {string} text
 * @param {object} [options]
 * @param {string|null} [options.pipelineId] null: the preferred pipeline
 * @param {string|null} [options.conversationId]
 * @param {string|null} [options.deviceId] device registry id of the computer
 * @returns {object}
 */
export function pipelineRunCommand(text, {pipelineId = null, conversationId = null, deviceId = null} = {}) {
    const command = {
        type: 'assist_pipeline/run',
        start_stage: 'intent',
        end_stage: 'intent',
        input: {text},
    };
    if (pipelineId)
        command.pipeline = pipelineId;
    if (conversationId)
        command.conversation_id = conversationId;
    if (deviceId)
        command.device_id = deviceId;
    return command;
}

/**
 * Reads an event of a pipeline run: the conversation result on
 * "intent-end", undefined while the run goes on.
 *
 * @param {object} event
 * @returns {object|undefined}
 * @throws {Error} on "error", or a run ending without an answer
 */
export function pipelineEventResult(event) {
    switch (event?.type) {
    case 'intent-end':
        return event.data?.intent_output ?? {};
    case 'error': {
        const error = new Error(event.data?.message || event.data?.code || 'pipeline-error');
        error.code = event.data?.code;
        throw error;
    }
    case 'run-end':
        throw new Error('no-answer');
    default:
        return undefined;
    }
}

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
 * The agent and language of a pipeline (the preferred one by default),
 * from the result of assist_pipeline/pipeline/list. Only used when
 * pipelines cannot run.
 *
 * @returns {{agentId: string|null, language: string|null}}
 */
export function preferredAgent(result, pipelineId = null) {
    const pipelines = result?.pipelines ?? [];
    const pipeline = pipelines.find(p => p.id === (pipelineId || result?.preferred_pipeline)) ??
        pipelines.find(p => p.id === result?.preferred_pipeline) ?? null;
    const language = pipeline?.conversation_language;
    return {
        agentId: pipeline?.conversation_engine || null,
        // "*" means any language (LLM agents): let the agent decide.
        language: language && language !== '*' ? language : null,
    };
}

/**
 * The device registry id of the computer registered as a mobile app.
 *
 * @param {object[]} devices result of config/device_registry/list
 * @param {string} appDeviceId the device_id sent at registration
 * @returns {string|null}
 */
export function findRegisteredDevice(devices, appDeviceId) {
    if (!appDeviceId || !Array.isArray(devices))
        return null;
    const device = devices.find(d => (d.identifiers ?? []).some(
        ([domain, id]) => domain === 'mobile_app' && id === appDeviceId));
    return device?.id ?? null;
}

/**
 * The spoken answer of a conversation result.
 *
 * @returns {{speech: string, error: boolean, code: string|null, conversationId: string|null}}
 */
export function parseConversation(result) {
    const response = result?.response ?? {};
    const speech = response.speech?.plain?.speech ?? response.speech?.ssml?.speech ?? '';
    const error = response.response_type === 'error';
    return {
        speech: String(speech),
        error,
        code: error ? response.data?.code ?? null : null,
        conversationId: result?.conversation_id ?? null,
    };
}

/** Conversations of the menu, continued while they are recent. */
export class Conversation {
    /**
     * @param {object} params
     * @param {function(object): Promise<any>} params.send sends a command
     * @param {function(object, Function): Promise<any>} params.stream sends a
     *   command answered by events (HAClient.streamCommand)
     * @param {function(): string} [params.pipelineId] the chosen pipeline, '' for the preferred one
     * @param {function(): string|null} [params.appDeviceId] the device_id of the mobile app registration
     */
    constructor({send, stream, pipelineId = () => '', appDeviceId = () => null}) {
        this._send = send;
        this._stream = stream;
        this._pipelineId = pipelineId;
        this._appDeviceId = appDeviceId;
        this._id = null;
        this._time = 0;
        this._deviceId = undefined;
        this._legacy = false;
    }

    async _loadDeviceId() {
        const appDeviceId = this._appDeviceId();
        if (!appDeviceId)
            return null;
        try {
            return findRegisteredDevice(
                await this._send({type: 'config/device_registry/list'}), appDeviceId);
        } catch {
            // Not an administrator: no area from the device.
            return null;
        }
    }

    async _runPipeline(text, conversationId) {
        const options = {
            pipelineId: this._pipelineId() || null,
            conversationId,
            deviceId: this._deviceId,
        };
        try {
            return await this._stream(pipelineRunCommand(text, options), pipelineEventResult);
        } catch (e) {
            // The chosen pipeline was deleted: the preferred one.
            if (e.code === 'pipeline-not-found' && options.pipelineId) {
                return this._stream(pipelineRunCommand(text, {...options, pipelineId: null}),
                    pipelineEventResult);
            }
            throw e;
        }
    }

    async _process(text, conversationId) {
        let agent = {agentId: null, language: null};
        try {
            agent = preferredAgent(await this._send({type: 'assist_pipeline/pipeline/list'}),
                this._pipelineId());
        } catch {
            // No pipelines: the default agent.
        }
        return this._send(conversationCommand(text, conversationId, agent.language, agent.agentId));
    }

    /**
     * @param {string} text
     * @param {number} [now]
     * @returns {Promise<{speech: string, error: boolean, code: string|null}>}
     */
    async ask(text, now = Date.now()) {
        const recent = now - this._time < CONVERSATION_TIMEOUT_MS;
        const id = recent ? this._id : null;
        // Read again for each new conversation: the device may have been
        // registered or moved to another area meanwhile.
        if (!recent || this._deviceId === undefined)
            this._deviceId = await this._loadDeviceId();

        let result;
        if (!this._legacy) {
            try {
                result = await this._runPipeline(text, id);
            } catch (e) {
                // Without the assist_pipeline integration (no default_config).
                if (e.code !== 'unknown_command')
                    throw e;
                this._legacy = true;
            }
        }
        if (this._legacy)
            result = await this._process(text, id);

        const answer = parseConversation(result);
        this._id = answer.conversationId;
        this._time = now;
        return answer;
    }
}
