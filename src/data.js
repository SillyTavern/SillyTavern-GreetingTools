/**
 * Data layer for Greeting Tools extension.
 * Provides types, metadata CRUD, temp greeting CRUD, and shared utility functions.
 */

import { characters, this_chid, chat_metadata, create_save, getRequestHeaders, name2, saveChatConditional } from '../../../../../script.js';
import { UNSET_VALUE, writeExtensionField } from '../../../../extensions.js';
import { t, translate } from '../../../../i18n.js';
import { EXTENSION_KEY, EXTENSION_NAME } from '../index.js';

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @typedef {Object} GreetingMetadata
 * @property {string} [id] - Unique greeting ID
 * @property {string} [title] - User-defined title for the greeting
 * @property {string} [description] - Optional description
 * @property {number} [contentHash] - Hash of content when metadata was last set
 */

/**
 * @typedef {Object} GreetingToolsData
 * @property {GreetingMetadata} mainGreeting - Main greeting metadata
 * @property {{ [greetingId: string]: GreetingMetadata }} greetings - Greeting metadata keyed by unique ID
 * @property {{ [index: number]: string }} indexMap - Maps greeting index to greeting ID
 */

/**
 * @typedef {Object} CharacterInfo
 * @property {string} name - Character name
 * @property {string} description - Character description
 * @property {string} personality - Character personality
 * @property {string} scenario - Character scenario
 */

/**
 * @typedef {Object} TempGreetingData
 * @property {string} id - Unique greeting ID
 * @property {string} title - Display title
 * @property {string} description - Description
 * @property {string} content - Greeting text content
 * @property {number} swipeIndex - Index in the swipes array
 */

// ─────────────────────────────────────────────────────────────────────────────
// Utility Functions
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Generates a unique greeting ID.
 * @returns {string} A unique identifier
 */
export function generateGreetingId() {
    return `g_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 8)}`;
}

/**
 * Creates a TEMP marker element for temporary greetings.
 * @returns {HTMLElement} The TEMP marker span element
 */
export function createTempMarker() {
    const tempMarker = document.createElement('span');
    tempMarker.classList.add('greeting-tools-temp-marker');
    tempMarker.textContent = translate('TEMP', 'temp_marker_text');
    return tempMarker;
}

// ─────────────────────────────────────────────────────────────────────────────
// Character Metadata CRUD
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Finds matching metadata for a greeting by index or content hash.
 * @param {GreetingToolsData} metadata - The greeting tools metadata
 * @param {number} index - The greeting index in alternate_greetings array
 * @param {number} contentHash - Hash of the greeting content
 * @returns {GreetingMetadata | null} Matching metadata or null
 */
export function findGreetingMetadata(metadata, index, contentHash) {
    // Primary: match by index using indexMap (most reliable, survives content normalization)
    const indexMappedId = metadata.indexMap?.[index];
    if (indexMappedId && metadata.greetings[indexMappedId]) {
        return metadata.greetings[indexMappedId];
    }

    // Fallback: match by contentHash (for backwards compatibility or reordered greetings)
    for (const meta of Object.values(metadata.greetings)) {
        if (meta.contentHash === contentHash) {
            return meta;
        }
    }

    return null;
}

/**
 * Gets the fields of a character that are used in generation prompts and for name replacement.
 * In the character creation window they come from the unsaved form values, because there is no saved character yet.
 * @param {Object} [options={}]
 * @param {string} [options.chid] - Character ID
 * @param {boolean} [options.isCreate=false] - Whether the character is still being created
 * @returns {CharacterInfo | null} The character fields, or null if the character does not exist
 */
export function getCharacterInfo({ chid = null, isCreate = false } = {}) {
    if (isCreate) {
        return {
            name: create_save.name || '',
            description: create_save.description || '',
            personality: create_save.personality || '',
            scenario: create_save.scenario || '',
        };
    }

    const character = characters[chid ?? this_chid];
    if (!character) return null;

    return {
        name: character.name || name2 || '',
        description: character.description || '',
        personality: character.personality || '',
        scenario: character.scenario || '',
    };
}

/**
 * Gets the greeting tools data for the current character.
 * @param {Object} [options={}]
 * @param {string} [options.chid] - Character ID
 * @param {boolean} [options.isCreate=false] - Read the data of the character that is being created
 * @returns {GreetingToolsData}
 */
export function getGreetingToolsData({ chid = null, isCreate = false } = {}) {
    const data = isCreate
        ? create_save.extensions?.[EXTENSION_KEY]
        : characters[chid ?? this_chid]?.data?.extensions?.[EXTENSION_KEY];

    return {
        greetings: data?.greetings ?? {},
        indexMap: data?.indexMap ?? {},
        mainGreeting: data?.mainGreeting ?? {},
    };
}

/** Keeps concurrent saves in order, so the removal of old entries cannot overtake a later write. */
let saveQueue = Promise.resolve();

/**
 * Saves the greeting tools data for a character.
 * @param {GreetingToolsData} data - The data to save
 * @param {{ chid?: string, isCreate?: boolean }} [options]
 * @returns {Promise<void>}
 */
export async function saveGreetingToolsData(data, { chid = null, isCreate = false } = {}) {
    if (isCreate) {
        // The character does not exist yet. SillyTavern sends this along when the character is created.
        create_save.extensions ??= {};
        create_save.extensions[EXTENSION_KEY] = structuredClone(data);
        return;
    }

    const id = chid ?? this_chid;
    if (id === undefined) {
        console.warn('[GreetingTools] No character selected');
        return;
    }

    saveQueue = saveQueue.catch(() => { }).then(async () => {
        await removeStaleEntries(id, data);
        await writeExtensionField(id, EXTENSION_KEY, data);
    });
    await saveQueue;
}

/**
 * Removes entries that are stored on the character but not part of `data` anymore.
 * The server merges extension data into the card, so writing `data` alone would keep them forever.
 * @param {string} chid - Character ID
 * @param {GreetingToolsData} data - The data that is about to be saved
 */
async function removeStaleEntries(chid, data) {
    const stored = getGreetingToolsData({ chid });
    const toUnset = (/** @type {object} */ storedEntries, /** @type {object} */ keptEntries) => Object.fromEntries(
        Object.keys(storedEntries).filter(key => !(key in keptEntries)).map(key => [key, UNSET_VALUE]),
    );

    const stale = {
        greetings: toUnset(stored.greetings, data.greetings),
        indexMap: toUnset(stored.indexMap, data.indexMap),
    };
    if (Object.keys(stale.greetings).length === 0 && Object.keys(stale.indexMap).length === 0) return;

    const response = await fetch('/api/characters/merge-attributes', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({ avatar: characters[chid].avatar, data: { extensions: { [EXTENSION_KEY]: stale } } }),
    });
    if (!response.ok) {
        console.error('[GreetingTools] Failed to remove outdated greeting data', response.statusText);
    }
}

/**
 * Replaces the alternate greetings of a saved character and saves them to the character card.
 * @param {string} chid - Character ID
 * @param {string[]} greetings - The new alternate greetings
 * @returns {Promise<boolean>} Whether the greetings were saved
 */
export async function saveAlternateGreetings(chid, greetings) {
    const character = characters[chid];
    if (!character) return false;

    const response = await fetch('/api/characters/merge-attributes', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({ avatar: character.avatar, data: { alternate_greetings: greetings } }),
    });
    if (!response.ok) {
        console.error('[GreetingTools] Failed to save alternate greetings', response.statusText);
        return false;
    }

    character.data.alternate_greetings = greetings;
    if (character.json_data) {
        const jsonData = JSON.parse(character.json_data);
        jsonData.data.alternate_greetings = greetings;
        character.json_data = JSON.stringify(jsonData);
        if (Number(chid) === Number(this_chid)) {
            $('#character_json_data').val(character.json_data);
        }
    }
    return true;
}

// ─────────────────────────────────────────────────────────────────────────────
// Temp Greeting CRUD (chat metadata)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Gets temp greetings from chat metadata.
 * @returns {Map<number, TempGreetingData>} Map of swipe index to temp greeting data
 */
export function getTempGreetings() {
    const stored = chat_metadata[EXTENSION_NAME]?.tempGreetings;
    if (!stored || typeof stored !== 'object') {
        return new Map();
    }
    // Convert object to Map (JSON doesn't preserve Map)
    return new Map(Object.entries(stored).map(([k, v]) => [Number(k), v]));
}

/**
 * Saves temp greetings to chat metadata.
 * @param {Map<number, TempGreetingData>} tempGreetings - Map of temp greetings
 * @param {object} [options] - Options
 * @param {boolean} [options.saveChat=true] - Whether to save the chat
 */
export async function saveTempGreetings(tempGreetings, { saveChat = true } = {}) {
    if (!chat_metadata[EXTENSION_NAME]) {
        chat_metadata[EXTENSION_NAME] = {};
    }
    // Convert Map to object for JSON serialization
    chat_metadata[EXTENSION_NAME].tempGreetings = Object.fromEntries(tempGreetings);
    if (saveChat) {
        await saveChatConditional();
    }
}

/**
 * Adds a temp greeting to chat metadata.
 * @param {number} swipeIndex - Swipe index
 * @param {TempGreetingData} data - Temp greeting data
 */
export async function addTempGreeting(swipeIndex, data) {
    const tempGreetings = getTempGreetings();
    tempGreetings.set(swipeIndex, { ...data, swipeIndex });
    await saveTempGreetings(tempGreetings);
}

/**
 * Removes a temp greeting from chat metadata.
 * @param {number} swipeIndex - Swipe index to remove
 */
export async function removeTempGreeting(swipeIndex) {
    const tempGreetings = getTempGreetings();
    tempGreetings.delete(swipeIndex);
    await saveTempGreetings(tempGreetings);
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared UI Utilities
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Gets the total greeting count for a character (main + alternates).
 * @param {string|null} [chid=null] - Character ID (defaults to current character)
 * @param {boolean} [isCreate=false] - Count the greetings of the character that is being created
 * @returns {number} Total number of greetings
 */
function getGreetingCount(chid = null, isCreate = false) {
    if (isCreate) {
        return 1 + (create_save.alternate_greetings?.length ?? 0);
    }

    const id = chid ?? this_chid;
    const character = characters[id];
    if (!character) return 0;

    const altGreetings = character.data?.alternate_greetings ?? [];
    // Main greeting counts as 1, plus all alternate greetings
    return 1 + altGreetings.length;
}

/**
 * Updates the button text and tooltip to reflect the extension's functionality.
 * Without `isCreate`, the editor button itself tells whether the character is still being created.
 * @param {string} [chid] - Character ID to get count for
 * @param {Object} [options={}]
 * @param {boolean} [options.isCreate] - Whether the greetings belong to the character that is being created
 */
export function updateButtonAppearance(chid, { isCreate } = {}) {
    const buttons = document.querySelectorAll('.open_alternate_greetings');
    const creating = isCreate ?? (buttons.length > 0 && $(buttons[0]).data('chid') === -1);
    const count = getGreetingCount(chid, creating);
    const tempCount = creating ? 0 : getTempGreetings().size;

    buttons.forEach(button => {
        // Update tooltip with count info
        const tooltip = count > 1
            ? t`Manage ${count}${tempCount > 0 ? `+${tempCount}` : ''} greetings - edit titles, descriptions, and reorder`
            : t`Manage greetings - edit titles, descriptions, and reorder`;
        button.setAttribute('title', tooltip);

        const textSpan = button.querySelector('span');
        if (textSpan instanceof HTMLElement) {
            // Show count in parentheses only if more than 1 greeting
            const displayText = count > 1 ? t`Greeting Tools` + ` (${count}${tempCount > 0 ? `+${tempCount}` : ''})` : t`Greeting Tools`;
            textSpan.textContent = displayText;
        }
    });
}
